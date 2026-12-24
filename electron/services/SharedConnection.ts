import { Client } from 'ssh2';
import { Duplex } from 'stream';
import { abortable, ChannelCallback, closeClient, isRefusedChannel, withRefusal } from './SshConnection';
import { ForwardedAgent } from './sshAgent';

/** One user's share of a connection. */
export interface SshLink {
  readonly client: Client;
  /** Some login on the way needed the user, so the connection does not come back by itself. */
  readonly neededUser: boolean;
  /** Others use the connection at the moment, so a transfer has to leave room for them. */
  isShared: () => boolean;
  /** Runs `callback` once if the connection is lost before the link is closed; at once if that has already happened. */
  onLost: (callback: () => void) => void;
  /** One more user of the same connection. */
  another: () => SshLink;
  /** Lets the server use the agent until the returned function is called or the link is closed. */
  forwardAgent: () => () => void;
  /** Gives the connection back, which ends when nobody needs it any more. Idempotent. */
  close: () => void;
}

interface ConnectionOptions {
  identity: string;
  client: Client;
  sock: Duplex;
  agent?: ForwardedAgent;
  /** Connection to the jump host that `sock` goes through. */
  jump: SshLink | null;
  /** Everybody with this identity uses it, because another login would need the user. */
  isShareable: boolean;
  neededUser: boolean;
  lingerMs: number;
  onEnd: () => void;
  /** A moment later, when the jump host is free as well. */
  onClosed: () => void;
}

/** What can be opened on a connection: a terminal, a file transfer, a stream to another host. */
export type Channel = { destroy(): unknown } | null;

/** An open connection and everybody who uses it. */
export class SharedConnection {
  readonly identity: string;
  readonly isShareable: boolean;
  isTaken = false;
  /** The server gives no further session at the moment. Forwards still work. */
  refusesSessions = false;

  /** One entry per user: what to do if the connection is lost. */
  private readonly users = new Set<(() => void)[]>();
  private hasEnded = false;
  private lingerTimer: NodeJS.Timeout | undefined;
  /** Counts what arrives from the server, so that its silence can be noticed. */
  private heard = 0;
  /** `heard` at the time of a request without any reaction. The connection may recover, and terminals are running on it. */
  private silentSince: number | null = null;

  constructor(private readonly options: ConnectionOptions) {
    const { identity, isShareable, client, sock } = options;
    this.identity = identity;
    this.isShareable = isShareable;
    // Every forward on the server (-R) adds one of its own.
    client.setMaxListeners(0);
    client.on('error', () => this.end());
    client.once('close', () => this.end());
    sock.on('data', () => {
      this.heard++;
    });
  }

  get isUsed(): boolean {
    return this.users.size > 0;
  }

  get isAlive(): boolean {
    return !this.hasEnded && this.silentSince !== this.heard;
  }

  link(): SshLink {
    const { client, neededUser, agent } = this.options;
    const lostCallbacks: (() => void)[] = [];
    let isClosed = false;
    let detachAgent: (() => void) | undefined;
    const stopForwarding = (): void => {
      detachAgent?.();
      detachAgent = undefined;
    };
    clearTimeout(this.lingerTimer);
    this.isTaken = true;
    if (!this.hasEnded) this.users.add(lostCallbacks);
    return {
      client,
      neededUser,
      isShared: () => this.users.size > 1,
      onLost: (callback) => {
        if (isClosed) return;
        if (this.hasEnded) callback();
        else lostCallbacks.push(callback);
      },
      another: () => this.link(),
      forwardAgent: () => {
        if (!isClosed) detachAgent ??= agent?.attach();
        return stopForwarding;
      },
      close: () => {
        if (isClosed) return;
        isClosed = true;
        stopForwarding();
        // Perhaps the others are just being told about the loss.
        lostCallbacks.length = 0;
        this.users.delete(lostCallbacks);
        this.refusesSessions = false;
        this.endIfUnused();
      },
    };
  }

  /**
   * Opens a channel with `start`. With `silenceMs` it fails if the server does not react at all within that time;
   * `isAlive` tells whether the connection is to blame for an error.
   */
  openChannel<T extends Channel>(start: (client: Client, done: ChannelCallback<T>) => void, { signal, silenceMs }: { signal?: AbortSignal; silenceMs?: number }): Promise<T> {
    const { client, sock } = this.options;
    return abortable<T>(signal, (resolve, reject) => {
      let isAbandoned = false;
      let timer: NodeJS.Timeout | undefined;
      const abandon = (): void => {
        isAbandoned = true;
        clearTimeout(timer);
      };
      const fail = (error: Error & { reason?: unknown }): void => {
        if (!sock.writable) this.end();
        if (this.hasEnded) reject(new Error('Die Verbindung wurde getrennt.'));
        else if (isRefusedChannel(error)) reject(Object.assign(new Error(withRefusal('Der Server erlaubt das nicht.', error)), { reason: error.reason }));
        else reject(error);
      };
      if (silenceMs !== undefined) {
        const { heard } = this;
        timer = setTimeout(() => {
          if (this.heard !== heard) return;
          this.silentSince = heard;
          abandon();
          reject(new Error('Der Server antwortet nicht.'));
        }, silenceMs);
      }
      try {
        if (silenceMs !== undefined) this.ping();
        start(client, (error, channel) => {
          clearTimeout(timer);
          // Nobody is left who would close it.
          if (isAbandoned) channel?.destroy();
          else if (error) fail(error);
          else resolve(channel as T);
        });
      } catch (error) {
        abandon();
        fail(error as Error);
      }
      return abandon;
    });
  }

  endIfUnused(): void {
    if (this.isUsed || this.hasEnded) return;
    clearTimeout(this.lingerTimer);
    if (this.isShareable) this.lingerTimer = setTimeout(() => this.end(), this.options.lingerMs);
    else this.end();
  }

  /** Whoever still uses it is told that it is lost. */
  end(): void {
    if (this.hasEnded) return;
    this.hasEnded = true;
    clearTimeout(this.lingerTimer);
    const { client, sock, jump, onEnd, onClosed } = this.options;
    const users = [...this.users];
    this.users.clear();
    closeClient(client, sock, () => {
      jump?.close();
      onClosed();
    });
    onEnd();
    for (const lostCallbacks of users) {
      for (const callback of [...lostCallbacks]) {
        try {
          callback();
        } catch (error) {
          // The others have to know as well.
          console.error('[SSH] Error after a lost connection:', error);
        }
      }
    }
  }

  /** The answer shows that the server is there, even if it takes its time for a channel. ssh2 has this only for its keepalive. */
  private ping(): void {
    const { _callbacks, _protocol } = this.options.client as unknown as { _callbacks: (() => void)[]; _protocol: { ping: () => void } };
    _callbacks.push(() => {});
    _protocol.ping();
  }
}
