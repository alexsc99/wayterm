import crypto from 'crypto';
import { Client, ClientChannel } from 'ssh2';
import type { SSHHost } from '../../src/types';
import type { HostCommandResult } from '../../src/types/hostCommand';
import { isLoginRequired } from '../../src/utils/credentials';
import { SshLink, SshLinks } from './SshLinks';
import { abortable, abortError, ChannelCallback, isRefusedChannel } from './SshConnection';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BYTES = 1024 * 1024;
/** Whoever asks a server regularly should not have to log in every time. */
const IDLE_MS = 60_000;

export const NO_COMMANDS = 'Der Server führt keine Befehle aus.';
const CONNECTION_LOST = 'Die Verbindung wurde getrennt.';

export interface RemoteCommandOptions {
  /** Not asked for by the user: fails instead of asking them (`isLoginRequired`). */
  automatic?: boolean;
  /** Known from an earlier run of the app: some login on the way needed the user. */
  neededUserBefore?: boolean;
  /** Started together with the same on other servers, see `ConnectOptions`. */
  isOneOfMany?: boolean;
  signal?: AbortSignal;
  /** Cancels only the login. What has begun on the server goes on. */
  loginSignal?: AbortSignal;
  /** Counts from the start of the command, not of the login. */
  timeoutMs?: number;
  /** Per stream; what comes after that is dropped. */
  maxBytes?: number;
  /** For the standard input of the command, which ends afterwards. */
  input?: string;
}

interface HeldLink {
  hostId: string;
  link: SshLink;
  running: number;
  /** What to do if the connection is lost, one entry per command. */
  lost: Set<() => void>;
  idleTimer?: NodeJS.Timeout;
}

type LoginOptions = Pick<RemoteCommandOptions, 'automatic' | 'neededUserBefore' | 'isOneOfMany' | 'signal'>;

/** A login for the first of the commands that need it. */
interface PendingLogin extends Pick<RemoteCommandOptions, 'automatic' | 'signal'> {
  link: Promise<SshLink>;
}

/** Quotes a value for a POSIX shell. */
export const quoteSh = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

/** `signal()` of ssh2 does nothing once the input of the command has ended, which it always has here. */
function terminate(client: Client, channel: ClientChannel): void {
  const { _protocol } = client as unknown as { _protocol: { signal: (channelId: number, name: string) => void } };
  const { id, state } = (channel as unknown as { outgoing: { id: number; state: string } }).outgoing;
  if (state !== 'closing' && state !== 'closed') _protocol.signal(id, 'TERM');
}

/**
 * Commands on servers without a terminal: for the overview, for keys and for commands on several servers. They have a
 * connection of their own per host, which stays open for a moment.
 */
export class RemoteCommands {
  private readonly held = new Map<string, HeldLink>();
  private readonly connecting = new Map<string, PendingLogin>();
  private readonly salt = crypto.randomBytes(32);

  constructor(private readonly links: SshLinks, private readonly idleMs = IDLE_MS) {}

  /** Runs `command` in the login shell of the user, like `ssh host command`. */
  async run(host: SSHHost, command: string, options: RemoteCommandOptions = {}): Promise<HostCommandResult> {
    const { automatic, neededUserBefore, isOneOfMany, loginSignal } = options;
    const signals = [options.signal, loginSignal].filter((signal) => signal !== undefined);
    const login: LoginOptions = { automatic, neededUserBefore, isOneOfMany, signal: signals.length > 0 ? AbortSignal.any(signals) : undefined };
    const held = await this.hold(host, login);
    held.running++;
    clearTimeout(held.idleTimer);
    try {
      const result = await this.execute(held, (client, done) => client.exec(command, done), options).catch(async (error: Error) => {
        if (!isRefusedChannel(error) || login.signal?.aborted) throw error;
        // The terminals and transfers on the connection are as many as the server allows.
        let mayHaveStarted = false;
        const { link, session } = await this.links.openSession<ClientChannel>(host, login, (client, done) => {
          // A connection that is lost gets replaced by another one, but the command must not run twice.
          if (mayHaveStarted) return done(new Error(CONNECTION_LOST));
          mayHaveStarted = true;
          client.exec(command, (refusal, channel) => {
            if (refusal && isRefusedChannel(refusal)) mayHaveStarted = false;
            done(refusal, channel);
          });
        });
        const own: HeldLink = { hostId: host.id, link, running: 1, lost: new Set() };
        link.onLost(() => own.lost.forEach((callback) => callback()));
        try {
          return await this.execute(own, (_client, done) => done(undefined, session), options);
        } finally {
          link.close();
        }
      });
      // Perhaps the connection is dead without anybody having noticed, e.g. because the Mac was asleep.
      if (result.isTimedOut) this.release(held);
      return held.link.neededUser ? { ...result, neededUser: true } : result;
    } finally {
      held.running--;
      this.releaseLater(held);
    }
  }

  /** Runs a script in `sh`, no matter which login shell the user has. The script must not read from its standard input. */
  runScript(host: SSHHost, script: string, options: Omit<RemoteCommandOptions, 'input'> = {}): Promise<HostCommandResult> {
    return this.run(host, 'sh -s', { ...options, input: `${script}\n` });
  }

  /** Fails like every other login if the host does not let the user in. Leaves nothing open. */
  async testLogin(host: SSHHost, options: Pick<RemoteCommandOptions, 'automatic' | 'signal'> = {}): Promise<void> {
    (await this.links.connect(host, options)).close();
  }

  /** Ends the connections that nobody uses at the moment, or only those to one host. */
  closeIdle(hostId?: string): void {
    for (const held of this.held.values()) {
      if (held.running === 0 && (hostId === undefined || held.hostId === hostId)) this.release(held);
    }
  }

  closeAll(): void {
    for (const held of this.held.values()) {
      this.release(held);
      held.link.close();
    }
  }

  /** Whether a connection is kept that was made with just the passwords and passphrases of `host`: the next command does not log in. */
  isConnected(host: SSHHost): boolean {
    return this.held.has(this.keyOf(host));
  }

  private keyOf(host: SSHHost): string {
    const { password, passphrase, jumpSecrets } = host;
    const secrets = crypto.createHmac('sha256', this.salt).update(JSON.stringify([password, passphrase, jumpSecrets]));
    return `${this.links.identity(host)}:${secrets.digest('hex')}`;
  }

  private async hold(host: SSHHost, { automatic, neededUserBefore, isOneOfMany, signal }: LoginOptions): Promise<HeldLink> {
    const key = this.keyOf(host);
    for (;;) {
      if (signal?.aborted) throw abortError(signal);
      const held = this.held.get(key);
      if (held) return held;
      const pending = this.connecting.get(key);
      if (!pending) break;
      if (!automatic && !isOneOfMany) this.links.hurry(host);
      // Whoever comes second uses that connection. The same login again would only be one more failed attempt or one
      // more dialog, unless it has failed because nobody wanted it any more or because it was not to ask the user.
      await abortable<void>(signal, (resolve, reject) => {
        pending.link.then(() => resolve(), (error: Error) => {
          const isTheirs = pending.signal?.aborted || (pending.automatic && !automatic && isLoginRequired(error.message));
          if (isTheirs) resolve();
          else reject(error);
        });
        return () => {};
      });
    }
    const link = this.links.connect(host, { automatic, neededUserBefore, isOneOfMany, signal });
    this.connecting.set(key, { link, automatic, signal });
    try {
      const held: HeldLink = { hostId: host.id, link: await link, running: 0, lost: new Set() };
      this.held.set(key, held);
      held.link.onLost(() => {
        this.release(held);
        held.lost.forEach((callback) => callback());
      });
      this.releaseLater(held);
      return held;
    } finally {
      this.connecting.delete(key);
    }
  }

  private releaseLater(held: HeldLink): void {
    clearTimeout(held.idleTimer);
    if (held.running > 0) return;
    if ([...this.held.values()].includes(held)) held.idleTimer = setTimeout(() => this.release(held), this.idleMs);
    else held.link.close();
  }

  /** No further command gets the connection. It ends with the last one that is still running on it. */
  private release(held: HeldLink): void {
    clearTimeout(held.idleTimer);
    for (const [key, other] of this.held) if (other === held) this.held.delete(key);
    if (held.running === 0) held.link.close();
  }

  private execute(
    { link, lost }: HeldLink, open: (client: Client, done: ChannelCallback<ClientChannel>) => void, options: RemoteCommandOptions,
  ): Promise<HostCommandResult> {
    const { signal, timeoutMs = DEFAULT_TIMEOUT_MS, maxBytes = DEFAULT_MAX_BYTES, input } = options;
    return abortable<HostCommandResult>(signal, (resolve, reject) => {
      const begun = Date.now();
      const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
      const kept = { stdout: 0, stderr: 0 };
      let channel: ClientChannel | undefined;
      let isOver = false;
      let isTruncated = false;
      let code: number | null = null;
      let endSignal: string | undefined;

      const settle = (action: () => void): void => {
        if (isOver) return;
        isOver = true;
        clearTimeout(timer);
        lost.delete(onLost);
        action();
      };
      const stop = (): void => {
        if (!channel) return;
        try {
          // Without a terminal most servers let the command go on when only the channel is closed.
          terminate(link.client, channel);
          channel.close();
        } catch {
          // It has ended in the meantime.
        }
      };
      const finish = (isTimedOut: boolean): void => settle(() => {
        if (isTimedOut) stop();
        resolve({
          stdout: Buffer.concat(output.stdout).toString('utf8'),
          stderr: Buffer.concat(output.stderr).toString('utf8'),
          code,
          signal: endSignal,
          isTimedOut,
          isTruncated,
          durationMs: Date.now() - begun,
        });
      });
      const onLost = (): void => settle(() => reject(new Error(CONNECTION_LOST)));
      const timer = setTimeout(() => finish(true), timeoutMs);
      const collect = (stream: 'stdout' | 'stderr') => (chunk: Buffer): void => {
        const rest = maxBytes - kept[stream];
        if (chunk.length > rest) isTruncated = true;
        if (rest <= 0) return;
        const part = chunk.subarray(0, rest);
        kept[stream] += part.length;
        output[stream].push(part);
      };

      lost.add(onLost);
      open(link.client, (error, opened) => {
        channel = opened;
        if (isOver) {
          stop();
          return;
        }
        if (error || !opened) {
          const isExecRefused = error?.message === 'Unable to exec';
          settle(() => reject(error && !isExecRefused ? error : new Error(NO_COMMANDS)));
          return;
        }
        opened.on('data', collect('stdout'));
        opened.stderr.on('data', collect('stderr'));
        opened.on('error', () => {});
        const setStatus = (status?: number | null, name?: string): void => {
          code = status ?? null;
          endSignal = name?.replace(/^SIG/, '');
        };
        opened.on('exit', setStatus);
        opened.on('close', (...status: Parameters<typeof setStatus>) => {
          // A quick command may have ended before anybody has listened for its exit.
          setStatus(...status);
          finish(false);
        });
        opened.end(input);
      });
      return () => settle(stop);
    });
  }
}
