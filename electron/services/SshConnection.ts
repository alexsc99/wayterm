import { Client, ServerHostKeyAlgorithm } from 'ssh2';
import net from 'net';
import { Duplex } from 'stream';
import { SSHHost } from '../../src/types';
import { describeHost, LOGIN_REQUIRED, MAX_JUMP_HOPS, withServerText } from '../../src/utils/credentials';
import { HostKeyVerifier } from './HostKeyVerifier';
import { LoginKeys } from './keyLogin';
import { loginEnvironment } from './loginEnvironment';
import { startProxyCommand } from './proxyCommand';
import { plain } from './serverText';
import { ForwardedAgent } from './sshAgent';
import type { ReportVerdict } from './SharedPasswords';
import { LOGIN_TIMING, LoginOutcome, LoginUser, SshLogin } from './SshLogin';

/** TCP connect (direct or through a jump host) must succeed within this time. */
const TCP_CONNECT_TIMEOUT_MS = 20000;
/** Banner and key exchange; paused while the host-key dialog is open. */
const HANDSHAKE_TIMEOUT_MS = 30000;
/** A closed connection has this long to say goodbye. */
const CLOSE_GRACE_MS = 1000;

export const CONNECTION_TIMING = {
  ...LOGIN_TIMING,
  /** Time for a proxy command to reach the server. Long, because some of them wait for a login in the browser. */
  proxyMs: 180_000,
  /** The same if nobody has asked for the connection. */
  automaticProxyMs: 20_000,
};

export const ABORT_MESSAGE = 'SSH-Verbindung wurde abgebrochen.';

/** Gets either an error or the opened channel, whatever it consists of. */
export type ChannelCallback<T> = (error: Error | undefined, channel?: T) => void;
export const PROXY_HINT = 'Der Proxy-Befehl arbeitet noch. Vielleicht wartet er auf eine Anmeldung im Browser.';

/** Returns the hop list, outermost jump host first and the target last. */
export function resolveJumpChain(host: SSHHost, hosts: SSHHost[]): SSHHost[] {
  const chain = [host];
  const visited = new Set([host.id]);
  let current = host;
  while (current.jumpHostId) {
    const jumpId = current.jumpHostId;
    const jump = hosts.find((candidate) => candidate.id === jumpId);
    if (!jump) throw new Error(`Jump-Host nicht gefunden: ${describeHost(current)} verweist auf einen Host, der nicht mehr gespeichert ist.`);
    if (visited.has(jump.id)) {
      const names = [...chain].reverse().map((hop) => hop.label || hop.hostname);
      throw new Error(`Jump-Host-Schleife erkannt: ${[...names, jump.label || jump.hostname].join(' → ')}.`);
    }
    if (chain.length > MAX_JUMP_HOPS) throw new Error(`Zu viele verschachtelte Jump-Hosts (maximal ${MAX_JUMP_HOPS}).`);
    visited.add(jump.id);
    chain.unshift(jump);
    current = jump;
  }
  return chain;
}

/** Without ssh-dss: Electron cannot check such a signature, and ssh2 would report it as a wrong one. */
const HOST_KEY_ALGORITHMS: ServerHostKeyAlgorithm[] = [
  'ssh-ed25519',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'rsa-sha2-512',
  'rsa-sha2-256',
  'ssh-rsa',
];

/**
 * Puts the stored key type first, like OpenSSH. Otherwise a server that gets an additional key
 * would present that one, which looks like a changed host key.
 */
function orderHostKeyAlgorithms(knownKeyType: string | undefined): ServerHostKeyAlgorithm[] {
  // One RSA key serves three signature algorithms.
  const isKnown = (algorithm: string): boolean =>
    algorithm === knownKeyType || (knownKeyType === 'ssh-rsa' && algorithm.startsWith('rsa-sha2-'));
  return [
    ...HOST_KEY_ALGORITHMS.filter(isKnown),
    ...HOST_KEY_ALGORITHMS.filter((algorithm) => !isKnown(algorithm)),
  ];
}

/** The reason of an abort, if it was given one. */
export const abortError = ({ reason }: AbortSignal): Error => (reason instanceof DOMException ? new Error(ABORT_MESSAGE) : reason);

/**
 * Runs `start` with abort handling; `start` gets settle callbacks and returns a cleanup for the abort case.
 * Rejects with the reason of the abort, if it was given one.
 */
export function abortable<T>(signal: AbortSignal | undefined, start: (resolve: (value: T) => void, reject: (error: Error) => void) => () => void): Promise<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  if (signal?.aborted) {
    reject(abortError(signal));
    return promise;
  }
  let settled = false;
  const settle = (action: () => void): void => {
    if (settled) return;
    settled = true;
    signal?.removeEventListener('abort', onAbort);
    action();
  };
  const onAbort = (): void => settle(() => {
    dispose();
    reject(abortError(signal!));
  });
  const dispose = start((value) => settle(() => resolve(value)), (error) => settle(() => reject(error)));
  // `start` itself may already have settled or aborted it.
  if (signal?.aborted) onAbort();
  else if (!settled) signal?.addEventListener('abort', onAbort, { once: true });
  return promise;
}

function openTcpSocket(hostname: string, port: number, signal?: AbortSignal): Promise<net.Socket> {
  return abortable<net.Socket>(signal, (resolve, reject) => {
    const socket = net.connect({ host: hostname, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`Zeitüberschreitung: ${hostname}:${port} war nach ${TCP_CONNECT_TIMEOUT_MS / 1000} s nicht erreichbar.`));
    }, TCP_CONNECT_TIMEOUT_MS);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.removeAllListeners('error');
      resolve(socket);
    });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      socket.destroy();
      const messages: Record<string, string> = {
        ENOTFOUND: `Host ${hostname} wurde nicht gefunden (DNS).`,
        EAI_AGAIN: `Host ${hostname} konnte nicht aufgelöst werden (DNS).`,
        ECONNREFUSED: `Verbindung zu ${hostname}:${port} wurde abgelehnt.`,
        EHOSTUNREACH: `${hostname}:${port} ist nicht erreichbar.`,
        ENETUNREACH: `Netzwerk für ${hostname}:${port} ist nicht erreichbar.`,
        ETIMEDOUT: `Zeitüberschreitung bei der Verbindung zu ${hostname}:${port}.`,
      };
      const wrapped = new Error(messages[error.code || ''] || error.message) as NodeJS.ErrnoException;
      wrapped.code = error.code;
      reject(wrapped);
    });
    return () => {
      clearTimeout(timer);
      socket.destroy();
    };
  });
}

/** Stream to a server that is reached without a jump host. */
export async function openTransport(host: SSHHost, proxyTimeoutMs: number, signal: AbortSignal): Promise<Duplex> {
  if (!host.proxyCommand) return openTcpSocket(host.hostname, host.port || 22, signal);
  const env = await loginEnvironment();
  signal.throwIfAborted();
  return startProxyCommand(host, env, proxyTimeoutMs);
}

/** The server names a reason if it refuses a channel. */
export const isRefusedChannel = (error: Error & { reason?: unknown }): boolean => typeof error.reason === 'number';

/** `message` with the words of the server for a refused channel. ssh2 mixes them with its own. */
export const withRefusal = (message: string, error: Error): string =>
  withServerText(message, plain(error.message.replace(/^\(SSH\) Channel open failure: /, '')));

/** Stream to `host` through the connection to a jump host. */
export function forwardThroughJump(jump: Client, jumpHost: SSHHost, { hostname, port = 22 }: SSHHost, done: ChannelCallback<Duplex>): void {
  const route = `Jump-Host ${describeHost(jumpHost)} konnte ${hostname}:${port}`;
  let isLate = false;
  const timer = setTimeout(() => {
    isLate = true;
    done(new Error(`${route} nicht innerhalb von ${TCP_CONNECT_TIMEOUT_MS / 1000} s erreichen.`));
  }, TCP_CONNECT_TIMEOUT_MS);
  jump.forwardOut('127.0.0.1', 0, hostname, port, (error, channel) => {
    clearTimeout(timer);
    if (isLate) channel?.destroy();
    else if (!error) done(undefined, channel);
    else done(new Error(isRefusedChannel(error) ? withRefusal(`${route} nicht erreichen.`, error) : `${route} nicht erreichen: ${error.message}`));
  });
}

/** Ends a connection. ssh2's own destroy() has no effect after end(). */
export function closeClient(client: Client, sock: Duplex, onClosed = (): void => {}): void {
  const finish = (): void => {
    clearTimeout(timer);
    sock.removeListener('close', finish);
    sock.destroy();
    onClosed();
  };
  const timer = setTimeout(finish, CLOSE_GRACE_MS);
  sock.once('close', finish);
  client.end();
}

interface AuthenticateOptions<T> {
  hostKeyVerifier: HostKeyVerifier;
  keys: LoginKeys;
  user: LoginUser;
  /** How the last login went. */
  formerOutcome?: LoginOutcome;
  automatic: boolean;
  /** Before the stored password is sent, see `SshLogin`. */
  waitForTurn?: () => Promise<ReportVerdict | undefined>;
  veto?: () => Error | undefined;
  /** For the terminals that will forward it. */
  agent?: ForwardedAgent;
  timing: typeof CONNECTION_TIMING;
  signal: AbortSignal;
  /** Gets the client at once, because the server may hang up right after the login. */
  onSuccess: (client: Client, outcome: LoginOutcome) => T;
}

/** Errors of ssh2 for a server that does not prove to own its host key. The wrong type is a text of the server. */
const HOST_KEY_UNPROVEN = new RegExp(`^(?:${[
  'Wrong signature type: (.*), expected: .*',
  'Handshake failed: signature verification failed',
  'Malformed signature',
  'Malformed packet while reading signature',
  'Host key does not match negotiated type',
].join('|')})$`, 's');

/** Handshake and login over `sock`, which is closed on failure. */
export function authenticate<T>(host: SSHHost, sock: Duplex, options: AuthenticateOptions<T>): Promise<T> {
  const port = host.port || 22;
  const address = `${host.hostname}:${port}`;
  const { hostKeyVerifier, automatic, timing, signal, onSuccess } = options;
  // Then nothing below runs, and nobody else would close it.
  if (signal.aborted) sock.destroy();
  return abortable(signal, (resolve, reject) => {
    const client = new Client();
    let isDone = false;
    let hasEnded = false;
    let isLoggingIn = false;
    let hostKeyError: string | null = null;
    /** The proxy command keeps us waiting, probably for a login of its own. */
    let isProxyWaiting = false;
    let hasProxyWaited = false;
    let timer: NodeJS.Timeout | undefined;
    const startTimer = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => fail(new Error(`Zeitüberschreitung beim SSH-Handshake mit ${address}.`)), HANDSHAKE_TIMEOUT_MS);
    };
    const fail = (error: Error): void => {
      if (isDone) return;
      isDone = hasEnded = true;
      clearTimeout(timer);
      login.end(error);
      closeClient(client, sock);
      reject(error);
    };
    const login = new SshLogin({ ...options, host, fail });

    /** Why there is no connection. `error` comes from ssh2 or the stream; without one the server has just hung up. */
    const describeEnd = (error?: Error & { code?: string | number }): Error => {
      // Before the host key, because ssh2 checks the signature without waiting for the answer about it.
      const unproven = HOST_KEY_UNPROVEN.exec(error?.message ?? '');
      if (unproven) {
        const reason = 'Die Gegenstelle konnte nicht beweisen, dass ihr der Host-Schlüssel gehört. Die Verbindung wurde aus Sicherheitsgründen abgelehnt.';
        return new Error(withServerText(reason, plain(unproven[1] ?? '')));
      }
      if (hostKeyError) return new Error(hostKeyError);
      // Every further attempt would open another window in the browser.
      if (isProxyWaiting && automatic) return new Error(LOGIN_REQUIRED);
      const [, missingMethod] = /^Handshake failed: no matching (.*)$/.exec(error?.message ?? '') ?? [];
      if (missingMethod) return new Error(`Der Server und Wayterm finden kein gemeinsames Verfahren für die Verschlüsselung (${missingMethod}).`);
      // Problems of the network have a name as code, everything else explains itself.
      if (error && !error.code && error.message !== 'Connection lost before handshake') return new Error(error.message);
      // A number is the reason of a server that says goodbye. If it gives no text, ssh2 puts in the name of the reason.
      const lastWords = typeof error?.code === 'number' && !/^[A-Z_]+$/.test(error.message) ? plain(error.message) : undefined;
      return isLoggingIn
        ? login.describeEnd(lastWords)
        : new Error(withServerText('SSH-Verbindung wurde vor dem Abschluss des Handshakes geschlossen.', lastWords ?? ''));
    };
    // Never removed: unhandled 'error' events would crash the main process.
    client.on('error', (error: Error & { level?: string }) => {
      // The agent does not answer or refuses to sign; ssh2 goes on with the next attempt.
      if (error.level !== 'agent') fail(describeEnd(error));
    });
    client.once('close', () => {
      hasEnded = true;
      fail(describeEnd());
    });
    client.once('change password', () => fail(new Error('Der Server verlangt ein neues Passwort. Wayterm kann es nicht ändern.')));
    client.once('ready', () => {
      if (isDone) return;
      isDone = true;
      login.end();
      resolve(onSuccess(client, hasProxyWaited && login.outcome === 'plain' ? 'slow' : login.outcome));
    });

    try {
      client.connect({
        sock,
        username: host.username,
        // The timers here leave out the time a user needs.
        readyTimeout: 0,
        keepaliveInterval: 15000,
        keepaliveCountMax: 3,
        algorithms: { serverHostKey: orderHostKeyAlgorithms(hostKeyVerifier.knownKeyType(host.hostname, port)) },
        agent: options.agent,
        authHandler: (_methods, _partial, next) => {
          isLoggingIn = true;
          clearTimeout(timer);
          login.next(next);
        },
        hostVerifier: (key: Buffer, verify: (valid: boolean) => void) => {
          clearTimeout(timer);
          // In case the server hangs up while the user compares fingerprints. Has to be recognised by
          // isHostKeyError, or a tunnel would keep connecting behind the open dialog.
          hostKeyError = `Die Verbindung wurde getrennt, bevor der Host-Schlüssel von ${address} bestätigt war.`;
          void hostKeyVerifier.verify(host.hostname, port, key, () => !isDone, automatic).then((error) => {
            hostKeyError = error;
            // ssh2 throws if it gets the answer for a connection that has ended.
            if (hasEnded) return;
            // Servers present their key again when they renew the session keys.
            if (!isLoggingIn) startTimer();
            verify(error === null);
          });
        },
      });
      login.watch(client);
    } catch (error) {
      fail(error as Error);
    }
    if (host.proxyCommand) {
      // The command has a limit of its own until the server answers.
      timer = setTimeout(() => {
        isProxyWaiting = hasProxyWaited = true;
        options.user.hint(PROXY_HINT);
      }, timing.personMs);
      sock.once('data', () => {
        isProxyWaiting = false;
        startTimer();
      });
    } else if (!isDone) {
      startTimer();
    }
    return () => fail(new Error(ABORT_MESSAGE));
  });
}
