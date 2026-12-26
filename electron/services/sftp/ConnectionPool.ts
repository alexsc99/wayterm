import { SFTPWrapper } from 'ssh2';
import crypto from 'crypto';
import { setMaxListeners } from 'events';
import { SSHHost } from '../../../src/types';
import { splitServerText, withServerText } from '../../../src/utils/credentials';
import { plain } from '../serverText';
import { abortable, isRefusedChannel, withRefusal } from '../SshConnection';
import { SshLinks } from '../SshLinks';
import { ActiveTransferControl, PoolEntry } from './types';
import {
  getErrorMessage,
  isConnectionError,
  isSocketDestroyed,
  isSubsystemUnavailableError,
} from './connectionErrors';
import { TRANSFER_CANCELLED } from '../../../src/utils/transferNotice';

/** The disk has this long to finish what a cancelled download has received. */
const DOWNLOAD_END_MS = 1000;

const NOT_ALLOWED = 'Der Server erlaubt keine Dateiübertragung.';

/** ssh2 and servers explain themselves in English, and words of a server must not pass for ours. */
function explain(error: Error & { code?: unknown }): Error {
  if (error.message === 'Unable to exec') return new Error(NOT_ALLOWED);
  if (isRefusedChannel(error)) return new Error(withRefusal('Der Server lässt im Moment keine weitere Sitzung zu.', error));
  // A number is the status of SFTP.
  return typeof error.code === 'number' ? new Error(withServerText('Der Server hat das abgelehnt.', plain(error.message))) : error;
}

/** A connection that is being made, and how many requests need it. */
interface Attempt {
  entry: Promise<PoolEntry>;
  waiting: number;
  controller: AbortController;
}

/** Settles with `promise`, or as soon as the user cancels. */
function untilCancelled<T>(control: ActiveTransferControl | undefined, promise: Promise<T>): Promise<T> {
  if (!control) return promise;
  const { abortCallbacks } = control;
  return new Promise<T>((resolve, reject) => {
    const onCancel = (): void => reject(new Error(TRANSFER_CANCELLED));
    abortCallbacks.push(onCancel);
    promise.then(resolve, reject).finally(() => abortCallbacks.splice(abortCallbacks.indexOf(onCancel), 1));
  });
}

/**
 * Pooled SSH connections keyed by login + secrets, with idle eviction,
 * SFTP-subsystem detection (falls back to 'scp' mode) and one reconnect retry.
 */
export class ConnectionPool {
  constructor(private readonly links: SshLinks) {}

  private static readonly IDLE_TIMEOUT_MS = 60000;
  private pool = new Map<string, PoolEntry>();
  private connecting = new Map<string, Attempt>();
  private hostProtocolModes = new Map<string, 'sftp' | 'scp'>();
  private readonly salt = crypto.randomBytes(32);

  /** Other secrets need a connection of their own. With the salt their hash reveals nothing. */
  private getPoolKey(host: SSHHost): string {
    const { password, passphrase, jumpSecrets } = host;
    const secrets = crypto.createHmac('sha256', this.salt).update(JSON.stringify([password, passphrase, jumpSecrets]));
    return `${this.links.identity(host)}:${secrets.digest('hex')}`;
  }

  public setHostProtocolMode(host: SSHHost, mode: 'sftp' | 'scp'): void {
    this.hostProtocolModes.set(this.links.identity(host), mode);
  }

  public getHostProtocolMode(host: SSHHost): 'sftp' | 'scp' {
    return this.hostProtocolModes.get(this.links.identity(host)) ?? 'sftp';
  }

  /** Ends everything that runs on the entry. Others on the same connection, like a terminal, go on. */
  public evict(entry: PoolEntry): void {
    if (entry.closed.signal.aborted) {
      return;
    }

    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }

    if (this.pool.get(entry.key) === entry) {
      this.pool.delete(entry.key);
    }

    entry.sftp?.end();
    entry.link.close();
    entry.closed.abort(new Error('Die Verbindung wurde getrennt.'));
  }

  private resetIdleTimer(entry: PoolEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }

    if (entry.closed.signal.aborted || entry.activeOperations > 0) {
      return;
    }

    entry.idleTimer = setTimeout(() => {
      this.evict(entry);
    }, ConnectionPool.IDLE_TIMEOUT_MS);

    if (entry.idleTimer.unref) {
      entry.idleTimer.unref();
    }
  }

  private async createConnection(key: string, host: SSHHost, automatic: boolean, signal: AbortSignal): Promise<PoolEntry> {
    const { link, session: sftp } = await this.links.openSession<SFTPWrapper | null>(
      host,
      { automatic, signal },
      (client, done) => {
        // The channel of a refused request stays open, and servers limit those.
        if (this.getHostProtocolMode(host) === 'scp') return done(undefined, null);
        client.sftp((err, channel) => {
          if (!isSubsystemUnavailableError(err)) return done(err, channel);
          console.warn(
            `[SFTP] SFTP subsystem unavailable for ${host.hostname}, falling back to SCP/SSH-Exec mode.`
          );
          this.setHostProtocolMode(host, 'scp');
          done(undefined, null);
        });
      }
    ).catch((error: Error) => {
      if (!isRefusedChannel(error)) throw error;
      throw new Error(withServerText(NOT_ALLOWED, splitServerText(error.message).serverText ?? ''));
    });

    const entry: PoolEntry = {
      key,
      hostId: host.id,
      link,
      client: link.client,
      sftp,
      mode: sftp ? 'sftp' : 'scp',
      idleTimer: null,
      activeOperations: 0,
      closed: new AbortController(),
    };
    // Every operation that is under way listens to it.
    setMaxListeners(0, entry.closed.signal);
    this.pool.set(key, entry);

    if (sftp) {
      sftp.on('error', (err: unknown) => {
        console.warn(`[SFTP] SFTP session error for ${host.hostname}:`, getErrorMessage(err));
        this.evict(entry);
      });
      sftp.on('end', () => this.evict(entry));
      sftp.on('close', () => {
        this.evict(entry);
        // A download that was just writing to the disk asks for more afterwards. ssh2 answers that only
        // if it is told about the end once more; otherwise the local file would stay open.
        setTimeout(() => (sftp as unknown as { push: (data: null) => void }).push(null), DOWNLOAD_END_MS);
      });
    }
    link.onLost(() => this.evict(entry));
    return entry;
  }

  private async acquireConnection(host: SSHHost, automatic: boolean, control?: ActiveTransferControl): Promise<PoolEntry> {
    const key = this.getPoolKey(host);

    const existing = this.pool.get(key);
    if (existing) {
      if (isSocketDestroyed(existing.client)) {
        this.evict(existing);
      } else {
        if (existing.idleTimer) {
          clearTimeout(existing.idleTimer);
          existing.idleTimer = null;
        }
        existing.activeOperations++;
        return existing;
      }
    }

    // The user must not wait for an attempt that may not ask them.
    const attemptKey = `${key}:${automatic}`;
    let attempt = this.connecting.get(attemptKey);
    if (!attempt) {
      const controller = new AbortController();
      attempt = { entry: this.createConnection(key, host, automatic, controller.signal), waiting: 0, controller };
      this.connecting.set(attemptKey, attempt);
    }

    attempt.waiting++;
    let entry: PoolEntry;
    try {
      entry = await untilCancelled(control, attempt.entry);
    } finally {
      attempt.waiting--;
      if (attempt.waiting === 0) {
        // A login that nobody needs any more must not ask the user.
        attempt.controller.abort();
        this.connecting.delete(attemptKey);
      }
    }
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    entry.activeOperations++;
    return entry;
  }

  private releaseConnection(entry: PoolEntry): void {
    entry.activeOperations = Math.max(0, entry.activeOperations - 1);
    if (entry.activeOperations === 0 && !entry.closed.signal.aborted) {
      this.resetIdleTimer(entry);
    }
  }

  /**
   * Runs `operation` on a pooled connection. Retries once on a fresh connection
   * after a connection error or a late SFTP-subsystem failure (switching to 'scp').
   */
  public async withConnection<T>(
    host: SSHHost,
    operation: (entry: PoolEntry) => Promise<T>,
    { control, automatic = false }: { control?: ActiveTransferControl; automatic?: boolean } = {}
  ): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (control?.cancelled) throw new Error(TRANSFER_CANCELLED);
      // The second attempt may come long after the click that has started the operation.
      const entry = await this.acquireConnection(host, automatic || attempt > 0, control);
      if (control?.cancelled) {
        this.releaseConnection(entry);
        throw new Error(TRANSFER_CANCELLED);
      }

      try {
        // ssh2 never answers a request on a closed SFTP channel, so the operation cannot notice the end itself.
        // Nor does it notice that the user has cancelled while it waits for an answer of a dead network.
        const result = await untilCancelled(control, abortable<T>(entry.closed.signal, (resolve, reject) => {
          operation(entry).then(resolve, reject);
          return () => {};
        }));
        if (control?.cancelled) throw new Error(TRANSFER_CANCELLED);
        return result;
      } catch (err: unknown) {
        if (control?.cancelled) throw new Error(TRANSFER_CANCELLED);
        if (isSubsystemUnavailableError(err) && !isSocketDestroyed(entry.client)) {
          entry.mode = 'scp';
          entry.sftp = null;
          this.setHostProtocolMode(host, 'scp');
          if (attempt === 0) {
            continue;
          }
        }
        if (isConnectionError(err, entry)) {
          this.evict(entry);
          if (attempt === 0) {
            continue;
          }
        }
        throw explain(err as Error);
      } finally {
        this.releaseConnection(entry);
      }
    }
    throw new Error('SSH-Verbindungsoperation fehlgeschlagen.');
  }

  /** Ends the connections that nobody uses at the moment, or only those to one host: others may need a new code. */
  public closeIdle(hostId?: string): void {
    for (const entry of this.pool.values()) {
      if (entry.activeOperations === 0 && (hostId === undefined || entry.hostId === hostId)) this.evict(entry);
    }
  }

  /** For the end of the app: nothing connects any more. */
  public closeAll(): void {
    for (const { controller } of this.connecting.values()) controller.abort();
    for (const entry of this.pool.values()) this.evict(entry);
  }
}
