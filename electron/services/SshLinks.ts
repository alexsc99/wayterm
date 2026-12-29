import { Client } from 'ssh2';
import { Duplex } from 'stream';
import { SSHHost } from '../../src/types';
import {
  isAuthError, isHostKeyError, isLoginCancelled, isLoginHeldBack, isLoginRejected, isLoginRequired, jumpHostErrorPrefix, LOGIN_CANCELLED,
  LOGIN_REQUIRED, PASSWORD_MISSING, serverAddress, withJumpSecrets,
} from '../../src/utils/credentials';
import { HostKeyVerifier } from './HostKeyVerifier';
import { LoginKeys } from './keyLogin';
import { LoginDialogs } from './LoginDialogs';
import { Channel, SharedConnection, SshLink } from './SharedConnection';
import { SHARED_PASSWORD_TIMING, SharedPasswords } from './SharedPasswords';
import { agentSocket } from './agentSocket';
import { ForwardedAgent } from './sshAgent';
import {
  abortable, abortError, authenticate, ChannelCallback, CONNECTION_TIMING, forwardThroughJump, isRefusedChannel, openTransport, resolveJumpChain,
} from './SshConnection';
import { LoginOutcome, LoginUser, NoAnswer } from './SshLogin';

export type { SshLink } from './SharedConnection';

const TIMING = {
  ...CONNECTION_TIMING,
  ...SHARED_PASSWORD_TIMING,
  /** A login that is shared outlives its last user by this time. */
  lingerMs: 10 * 60_000,
  /** A server that sends nothing at all for this time after a request is out of reach, e.g. because the Mac was asleep. */
  silenceMs: 10_000,
};

export interface ConnectOptions {
  /** The user has not asked for this connection, so they are not asked either (`isLoginRequired`). */
  automatic?: boolean;
  /** Known from an earlier run of the app: some login on the way needed the user. */
  neededUserBefore?: boolean;
  /** Started together with others: a password that they share has to be right on one server before all of them get it. */
  isOneOfMany?: boolean;
  /** Aborted as soon as the user wants exactly this connection. From then on it does not wait for others with the same password. */
  hurry?: AbortSignal;
  signal?: AbortSignal;
  /** Something to show while connecting takes long. */
  onHint?: (text: string) => void;
}

interface SshLinksOptions {
  hostKeyVerifier: HostKeyVerifier;
  resolveHosts: () => SSHHost[];
  dialogs: LoginDialogs;
  /**
   * The user has logged in somewhere, so whoever waits for them can try again. `isReleased`: a password that was held back
   * has turned out to be right.
   */
  onLogin: (isReleased: boolean) => void;
}

/** What is known about the logins with one identity. */
interface Account {
  /** How the last login went. Unknown if there has been none yet, or if the server has not answered to one since. */
  outcome?: LoginOutcome;
  /** Counts the logins that have worked. What an older attempt finds out is not true any more. */
  successes: number;
  /** Passwords and passphrases of the last one, with those of the way. */
  workingSecrets?: string;
  /** Repeating them on our own could lock the account. */
  refusedPasswords: Set<string>;
  /** Even a fresh connection gets no session, so another login would be in vain. */
  givesNoSessions: boolean;
  /** The login that all others wait for. */
  awaited?: Login;
}

/** A login that is under way. It goes on as long as somebody waits for it, no matter who has started it. */
interface Login {
  account: Account;
  isAutomatic: boolean;
  isOneOfMany: boolean;
  /** Hosts that it logs in to, the last one at the end. */
  hops: SSHHost[];
  hurry: AbortController;
  secrets: string;
  result: PromiseWithResolvers<SharedConnection>;
  waiting: number;
  /** Those of them that the user has asked for. */
  usersWaiting: number;
  hints: Set<(text: string) => void>;
  lastHint?: string;
  controller: AbortController;
}

/** Another login with the same identity got ahead: there is its connection or at least its dialog to wait for. */
class Superseded extends Error {}

/** Account, server and the way there, but no secrets. Hosts that agree in all of it share a login. */
const identityOf = (hops: SSHHost[]): string => JSON.stringify(hops.map((hop) =>
  [serverAddress(hop), hop.authType, hop.keyPath || '', hop.proxyCommand || '', hop.onlyOwnKey === true]));

const secretsOf = (hops: SSHHost[]): string => JSON.stringify(hops.map(({ password, passphrase }) => [password, passphrase]));

/** Whether the user wants exactly this connection. */
const isUrgent = ({ automatic, isOneOfMany, hurry }: ConnectOptions): boolean => hurry?.aborted ?? !(automatic || isOneOfMany);

/** `hurry` begins at the latest when that of `options` does. */
function follow(hurry: AbortController, options: ConnectOptions): void {
  if (isUrgent(options)) hurry.abort();
  else options.hurry?.addEventListener('abort', () => hurry.abort(), { once: true });
}

const whenAborted = (signal: AbortSignal): Promise<void> => new Promise((resolve) => {
  if (signal.aborted) resolve();
  else signal.addEventListener('abort', () => resolve(), { once: true });
});

const lacksPassword = (host: SSHHost): boolean => host.authType === 'password' && !host.password;

/**
 * All SSH connections of the app. Everybody gets a connection of their own, as long as the login works without the
 * user. One that needed them is shared: by terminals, file transfers, tunnels and the hosts behind it.
 */
export class SshLinks {
  private readonly connections = new Set<SharedConnection>();
  /** Those that say goodbye at the moment; each still uses the connection to its jump host. */
  private readonly closing = new Set<SharedConnection>();
  private isEndingUnused = false;
  private readonly accounts = new Map<string, Account>();
  private readonly running = new Set<Login>();
  private readonly sharedPasswords: SharedPasswords;
  private isShutDown = false;
  /** What `onLogin` will be told in a moment. */
  private report?: { isReleased: boolean };
  private readonly timing: typeof TIMING;

  constructor(private readonly options: SshLinksOptions, timing: Partial<typeof TIMING> = {}) {
    this.timing = { ...TIMING, ...timing };
    this.sharedPasswords = new SharedPasswords(() => this.reportLogin(true), this.timing);
  }

  /** The same for all hosts that log in to the same account, on the same server and way. */
  identity(host: SSHHost): string {
    return identityOf(this.route(host));
  }

  /** Connection to `host` through its jump hosts. */
  async connect(host: SSHHost, options: ConnectOptions = {}): Promise<SshLink> {
    return this.reportFor(options, async () => (await this.open(this.route(host), host, options)).link);
  }

  /** The same with a session channel, which `start` opens. A shared connection that gives none is replaced by a new login. */
  async openSession<T extends Channel>(host: SSHHost, options: ConnectOptions, start: (client: Client, done: ChannelCallback<T>) => void): Promise<{ link: SshLink; session: T }> {
    return this.reportFor(options, async () => {
      const { link, channel } = await this.openChannel(this.route(host), host, options, start, true);
      return { link, session: channel };
    });
  }

  /** The user waits for a login to `host` that others have started. */
  hurry(host: SSHHost): void {
    const hops = this.route(host);
    const account = this.accountOf(hops);
    for (const login of this.running) if (login.account === account && login.secrets === secretsOf(hops)) login.hurry.abort();
  }

  /** See `LoginProof`. */
  countLogins(host: SSHHost): number {
    const hops = this.route(host);
    const { workingSecrets, successes } = this.accountOf(hops);
    return workingSecrets === secretsOf(hops) ? successes : 0;
  }

  /** Whether several servers have refused this password of a saved login, and none is known where it is right. */
  isWrongPassword(account: Pick<SSHHost, 'username' | 'password'>): boolean {
    return this.sharedPasswords.isWrong(account);
  }

  /** Whether this password, typed at `time`, is known to be right. A login that has worked does not tell that: perhaps a key was enough. */
  isPasswordProven(account: Pick<SSHHost, 'username' | 'password'>, time: number): boolean {
    return this.sharedPasswords.isProven(account, time);
  }

  /** The window is gone: ends the logins that it has started. */
  cancelLogins(): void {
    for (const login of this.running) if (!login.isAutomatic) login.controller.abort(new Error(LOGIN_CANCELLED));
  }

  /** Ends the connections that nobody uses at the moment, and those to their jump hosts. */
  endUnused(): void {
    for (const connection of this.connections) if (!connection.isUsed) connection.end();
    this.isEndingUnused = this.closing.size > 0;
  }

  /** For the end of the app: nothing connects any more. */
  closeAll(): void {
    this.isShutDown = true;
    for (const login of this.running) login.controller.abort(new Error(LOGIN_CANCELLED));
    for (const connection of this.connections) connection.end();
  }

  private route(host: SSHHost): SSHHost[] {
    return resolveJumpChain(host, this.options.resolveHosts()).map((hop) => (hop === host ? hop : withJumpSecrets(hop, host)));
  }

  private accountOf(hops: SSHHost[]): Account {
    const identity = identityOf(hops);
    const account = this.accounts.get(identity) ?? { successes: 0, refusedPasswords: new Set(), givesNoSessions: false };
    this.accounts.set(identity, account);
    return account;
  }

  /** Whatever only the user could solve means for an automatic attempt that it has to wait for them. */
  private async reportFor<T>({ automatic }: ConnectOptions, connect: () => Promise<T>): Promise<T> {
    try {
      return await connect();
    } catch (error) {
      const { message } = error as Error;
      const isForUser = isLoginCancelled(message) || (isAuthError(message) && !isLoginRejected(message) && !isLoginHeldBack(message));
      throw automatic && isForUser ? new Error(LOGIN_REQUIRED) : error;
    }
  }

  private async openChannel<T extends Channel>(
    hops: SSHHost[], target: SSHHost, options: ConnectOptions, start: (client: Client, done: ChannelCallback<T>) => void, isSession: boolean,
  ): Promise<{ link: SshLink; channel: T }> {
    const account = this.accountOf(hops);
    for (;;) {
      const { connection, link, isNew } = await this.open(hops, target, options, isSession);
      try {
        const channel = await connection.openChannel(start, { signal: options.signal, silenceMs: isNew ? undefined : this.timing.silenceMs });
        return { link, channel };
      } catch (error) {
        link.close();
        if (options.signal?.aborted) throw error;
        const isRefused = isSession && isRefusedChannel(error as Error);
        if (isNew) account.givesNoSessions = isRefused;
        if (isNew || (isRefused ? account.givesNoSessions : connection.isAlive)) throw error;
        // Usually there are as many as the server allows (MaxSessions).
        if (isRefused) connection.refusesSessions = true;
      }
    }
  }

  /** Connection to the last of `hops`: an open one if it is shared, otherwise by a login of our own or that of somebody else. */
  private async open(hops: SSHHost[], target: SSHHost, options: ConnectOptions, isForSession = false): Promise<{ connection: SharedConnection; link: SshLink; isNew: boolean }> {
    const account = this.accountOf(hops);
    let hasJustWorked = false;
    let isSuperseded = false;
    for (;;) {
      if (options.signal?.aborted) throw abortError(options.signal);
      const existing = this.findConnection(hops, isForSession);
      if (existing) return { connection: existing, link: existing.link(), isNew: false };
      const { awaited, successes } = account;
      // One with a shared password may have to wait until others have tried that out. This does not concern whoever has another
      // password, or data of their own.
      const isPatient = awaited !== undefined && !awaited.hurry.signal.aborted;
      const isElsewhere = isPatient && !isSuperseded && (awaited.secrets === secretsOf(hops)
        ? SharedPasswords.concerns(awaited.hops.at(-1)!) && !SharedPasswords.concerns(hops.at(-1)!)
        : awaited.hops.some(SharedPasswords.concerns));
      // The user should not have to wait for an attempt that may not ask them.
      const isJoining = awaited !== undefined && (options.automatic || !awaited.isAutomatic) && !isElsewhere;
      if (isJoining) follow(awaited.hurry, options);
      const login = isJoining ? awaited : this.startLogin(hops, target, options, hasJustWorked);
      try {
        const connection = await this.waitFor(login, options);
        // A plain connection belongs to the first who comes. The others know now that they can log in on their own.
        if (connection.isShareable || !connection.isTaken) return { connection, link: connection.link(), isNew: !isJoining };
        hasJustWorked = true;
      } catch (error) {
        const { message } = error as Error;
        const isPasswordOfOthers = isJoining && isAuthError(message) && login.secrets !== secretsOf(hops);
        const isOutdated = isLoginRequired(message) && account.successes !== successes;
        if (!isPasswordOfOthers && !isOutdated && !(error instanceof Superseded)) throw error;
        isSuperseded = error instanceof Superseded;
      }
    }
  }

  private findConnection(hops: SSHHost[], isForSession = false): SharedConnection | undefined {
    const identity = identityOf(hops);
    // Without the password a connection that is open anyway is better than a dialog.
    const isAnyWelcome = lacksPassword(hops.at(-1)!);
    const needsSession = isForSession && !this.accountOf(hops).givesNoSessions;
    return [...this.connections].find((connection) => connection.identity === identity && connection.isAlive &&
      (connection.isShareable || isAnyWelcome) && !(needsSession && connection.refusesSessions));
  }

  private async waitFor(login: Login, { automatic, signal, onHint }: ConnectOptions): Promise<SharedConnection> {
    login.waiting++;
    if (!automatic) login.usersWaiting++;
    if (onHint) login.hints.add(onHint);
    if (login.lastHint) onHint?.(login.lastHint);
    try {
      return await abortable<SharedConnection>(signal, (resolve, reject) => {
        login.result.promise.then(resolve, reject);
        return () => {};
      });
    } finally {
      login.waiting--;
      if (!automatic) login.usersWaiting--;
      if (onHint) login.hints.delete(onHint);
      if (login.waiting === 0) login.controller.abort();
    }
  }

  /** Starts a login unless it is clear beforehand that it would fail. `hasJustWorked`: that of somebody else has, a moment ago. */
  private startLogin(hops: SSHHost[], target: SSHHost, options: ConnectOptions, hasJustWorked: boolean): Login {
    const { automatic = false, neededUserBefore = false, isOneOfMany = false } = options;
    if (this.isShutDown) throw new Error(LOGIN_CANCELLED);
    this.requirePasswords(hops);
    const account = this.accountOf(hops);
    const host = hops.at(-1)!;
    const { password } = host;
    if (automatic) {
      const isJumpKnown = hops.some((_, index) => index > 0 && this.accountOf(hops.slice(0, index)).outcome === 'user');
      // Without a jump host there is no doubt whose login it was, and the others can know it as well.
      if (neededUserBefore && hops.length === 1) account.outcome ??= 'user';
      const needsUser = account.outcome ? account.outcome === 'user' : neededUserBefore && !isJumpKnown;
      const isRefused = password !== undefined && account.refusedPasswords.has(password);
      const veto = isRefused ? this.sharedPasswords.veto(host, identityOf(hops)) : undefined;
      // That others have refused it as well says more than that the user is needed.
      if (needsUser || isRefused) throw veto && isLoginHeldBack(veto.message) ? veto : new Error(LOGIN_REQUIRED);
    }

    const result = Promise.withResolvers<SharedConnection>();
    result.promise.catch(() => {});
    const controller = new AbortController();
    const { signal } = controller;
    const login: Login = {
      account, isAutomatic: automatic, isOneOfMany, hops, hurry: new AbortController(),
      secrets: secretsOf(hops), result, waiting: 0, usersWaiting: 0, hints: new Set(), controller,
    };
    follow(login.hurry, options);
    this.running.add(login);
    // As long as nobody knows whether the user is needed, one login goes ahead: one dialog, one message on the phone. An
    // automatic one with a password always does, because that may be outdated by now: one failed attempt.
    if (account.outcome !== 'plain' || (automatic && password && !hasJustWorked)) account.awaited = login;
    const stopAwaiting = (): void => {
      if (account.awaited === login) account.awaited = undefined;
    };
    // Its end may take a moment, and whoever comes now needs another one.
    signal.addEventListener('abort', stopAwaiting);
    this.logIn(login, hops, target, neededUserBefore).finally(() => {
      this.running.delete(login);
      stopAwaiting();
    }).then(result.resolve, (error: Error) => result.reject(signal.aborted ? abortError(signal) : error));
    return login;
  }

  /** Reports a missing password before the first connection is opened, that of the outermost host first. */
  private requirePasswords(hops: SSHHost[]): void {
    const jumps = hops.slice(0, -1);
    const lastOpen = jumps.findLastIndex((_, index) => {
      const way = hops.slice(0, index + 1);
      return this.findConnection(way) || this.accountOf(way).awaited;
    });
    const missing = hops.slice(lastOpen + 1).find(lacksPassword);
    if (missing) throw new Error((missing === hops.at(-1) ? '' : jumpHostErrorPrefix(missing)) + PASSWORD_MISSING);
  }

  private async logIn(login: Login, hops: SSHHost[], target: SSHHost, neededUserBefore: boolean): Promise<SharedConnection> {
    const { label, hostname, port, username, id } = hops.at(-1)!;
    const identity = identityOf(hops);
    const { account, controller } = login;
    const { signal } = controller;
    const dialog = this.options.dialogs.create({
      host: { label, hostname, port: port || 22, username },
      targetLabel: id === target.id ? undefined : target.label || target.hostname,
      additional: [...this.connections].some((connection) => connection.identity === identity && connection.isShareable),
    }, () => controller.abort(new Error(LOGIN_CANCELLED)));
    /** From here on the user is needed, and only one login at a time may ask them. */
    const turnToUser = (): void => {
      const { awaited } = account;
      if (awaited && awaited !== login && !awaited.isAutomatic) throw new Superseded();
      account.outcome = 'user';
      if (login.usersWaiting === 0 && !dialog.isOpen()) throw new Error(LOGIN_REQUIRED);
      account.awaited = login;
    };
    const user: LoginUser = {
      ask: async (question) => {
        turnToUser();
        return dialog.ask(question);
      },
      inform: (text) => {
        turnToUser();
        dialog.inform(text);
      },
      hint: (text) => {
        dialog.hint(text);
        login.lastHint = text;
        for (const onHint of login.hints) onHint(text);
      },
    };
    try {
      for (;;) {
        try {
          return await this.connectHop(login, hops, target, user, neededUserBefore);
        } catch (error) {
          const { message } = error as Error;
          // The dialog must not vanish while the user is looking up a code. Wrong credentials and host keys have dialogs of their own.
          const isFinal = signal.aborted || error instanceof Superseded || isAuthError(message) || isHostKeyError(message);
          if (isFinal || !dialog.isOpen()) throw error;
          await abortable<void>(signal, (resolve) => {
            void dialog.ended(message).then(resolve);
            return () => {};
          });
        }
      }
    } finally {
      dialog.close();
    }
  }

  private async connectHop(login: Login, hops: SSHHost[], target: SSHHost, user: LoginUser, neededUserBefore: boolean): Promise<SharedConnection> {
    const host = hops.at(-1)!;
    const { account, isAutomatic: automatic, isOneOfMany, hurry: { signal: hurry }, controller: { signal } } = login;
    const { successes } = account;
    const { timing } = this;
    const server = identityOf(hops);
    const getVeto = (): Error | undefined => (hurry.aborted ? undefined : this.sharedPasswords.veto(host, server));
    const keys = new LoginKeys(host);
    // A missing passphrase should not cost a connection.
    if (host.authType === 'key') await keys.own();
    // Nor should a password that the server would not get, unless a key may do.
    if (getVeto() && !(await Promise.race([keys.hasAny(), whenAborted(hurry)]))) {
      // An ssh-agent may take its time, and the user may have chosen this server in the meantime.
      const veto = getVeto();
      if (veto) throw veto;
    }
    const { link: jump, channel: sock } = hops.length > 1
      ? await this.openThroughJump(hops.slice(0, -1), host, target, { automatic, neededUserBefore, isOneOfMany, hurry, signal, onHint: user.hint })
      : { link: null, channel: await openTransport(host, automatic ? timing.automaticProxyMs : timing.proxyMs, signal) };
    const socketPath = agentSocket();
    const agent = socketPath ? new ForwardedAgent(socketPath) : undefined;
    try {
      return await authenticate(host, sock, {
        hostKeyVerifier: this.options.hostKeyVerifier,
        keys,
        user,
        formerOutcome: account.outcome ?? (neededUserBefore ? 'user' : undefined),
        automatic,
        veto: getVeto,
        waitForTurn: async () => {
          // One of its own that comes back by itself proves nothing for a login that happens to have the same.
          const isHop = host.id !== target.id;
          if (!SharedPasswords.concerns(host)) return automatic ? undefined : this.sharedPasswords.observe(host, server, isHop);
          return this.sharedPasswords.waitForTurn(host, server, hurry, isHop);
        },
        agent,
        timing,
        signal,
        onSuccess: (client, outcome) => {
          account.outcome = outcome;
          account.successes++;
          account.workingSecrets = login.secrets;
          if (host.password) account.refusedPasswords.delete(host.password);
          return this.add(login, {
            identity: server,
            client,
            sock,
            agent,
            jump,
            outcome,
            // The next test of the key has to log in again.
            isShareable: outcome !== 'plain' && !host.onlyOwnKey,
          });
        },
      });
    } catch (error) {
      jump?.close();
      const { message } = error as Error;
      if (host.password && isLoginRejected(message)) account.refusedPasswords.add(host.password);
      if (account.successes === successes) {
        if (isLoginRequired(message) && !isHostKeyError(message) && !isLoginHeldBack(message)) account.outcome = 'user';
        // The network may be to blame this time, but not twice.
        else if (error instanceof NoAnswer && account.outcome === 'plain') account.outcome = undefined;
      }
      throw error;
    } finally {
      keys.close();
    }
  }

  private add(login: Login, { outcome, jump, ...parts }: {
    identity: string; client: Client; sock: Duplex; agent?: ForwardedAgent; jump: SshLink | null; outcome: LoginOutcome; isShareable: boolean;
  }): SharedConnection {
    const connection = new SharedConnection({
      ...parts,
      jump,
      neededUser: outcome === 'user' || jump?.neededUser === true,
      lingerMs: this.timing.lingerMs,
      onEnd: () => {
        this.connections.delete(connection);
        this.closing.add(connection);
      },
      onClosed: () => {
        this.closing.delete(connection);
        if (this.isEndingUnused) this.endUnused();
      },
    });
    this.connections.add(connection);
    if (connection.isShareable) {
      for (const other of this.running) if (other !== login && other.account === login.account) other.controller.abort(new Superseded());
    }
    // After everybody who has waited for it has got hold of it.
    setImmediate(() => connection.endIfUnused());
    if (!login.isAutomatic || outcome === 'user') this.reportLogin(false);
    return connection;
  }

  /** A moment later, and once if there are two reasons for it. */
  private reportLogin(isReleased: boolean): void {
    if (this.report) {
      this.report.isReleased ||= isReleased;
      return;
    }
    const report = (this.report = { isReleased });
    setImmediate(() => {
      this.report = undefined;
      this.options.onLogin(report.isReleased);
    });
  }

  /** Stream to `host` through the jump hosts before it. */
  private async openThroughJump(jumps: SSHHost[], host: SSHHost, target: SSHHost, options: ConnectOptions): Promise<{ link: SshLink; channel: Duplex }> {
    const jumpHost = jumps.at(-1)!;
    try {
      return await this.openChannel<Duplex>(jumps, target, options, (client, done) => forwardThroughJump(client, jumpHost, host, done), false);
    } catch (error) {
      const { message } = error as Error;
      const needsNoPrefix = options.signal?.aborted || isLoginCancelled(message) || message === LOGIN_REQUIRED || message.startsWith('Jump-Host ');
      throw needsNoPrefix ? error : new Error(jumpHostErrorPrefix(jumpHost) + message);
    }
  }
}
