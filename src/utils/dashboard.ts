import type { SSHHost } from '../types';
import type { ServerStatus, StatusRequest } from '../types/monitor';
import {
  accessOf, findFailedLogin, isAuthError, isHostKeyChanged, isHostKeyError, isLoginHeldBack, isLoginRejected, isLoginRequired, loginChain,
  serverAddress, splitServerText, withCurrentLogin,
} from './credentials';
import { Polling } from './polling';
import { isNobodyWatching, isServerUnavailable, SERVER_UNSUPPORTED } from './serverStatus';

/**
 * `login`: something is missing that only the user can give: a password, a code or the consent to a host key.
 * `key`: somebody else may be answering in place of the server.
 */
export type ServerState = 'unknown' | 'reachable' | 'unreachable' | 'login' | 'key';

export interface ServerReport {
  state: ServerState;
  /** Only while it is reachable, and not for devices that give no information. */
  status?: ServerStatus;
  /** Why there is no status. */
  problem?: string;
  /** Saved login whose password this server has not got, because others have refused it. */
  refusedLoginId?: string;
}

const NOT_ASKED: ServerReport = { state: 'unknown' };

/** What an error of an automatic question says about the server, in words short enough for a card. */
export function reportOf(message: string, host: SSHHost, hosts: readonly SSHHost[] = []): ServerReport {
  if (isHostKeyChanged(message)) return { state: 'key', problem: 'Der Server meldet sich mit einem anderen Schlüssel als bisher.' };
  if (isHostKeyError(message)) return { state: 'login', problem: 'Der Host-Schlüssel ist noch nicht bestätigt.' };
  if (isLoginHeldBack(message)) {
    // It may be the login of a jump host.
    const { loginId } = findFailedLogin(host, hosts, message).host;
    return { state: 'login', problem: 'Andere Server haben das gemeinsame Passwort abgelehnt.', refusedLoginId: loginId };
  }
  if (isLoginRejected(message)) return { state: 'login', problem: 'Der Server lehnt die Zugangsdaten ab.' };
  if (isLoginRequired(message) || isAuthError(message)) {
    const lacksPassword = host.authType === 'password' && !host.password;
    return { state: 'login', problem: lacksPassword ? 'Es ist kein Passwort gespeichert.' : 'Die Anmeldung braucht dich, zum Beispiel für einen Code.' };
  }
  if (splitServerText(message).message.includes(SERVER_UNSUPPORTED)) return { state: 'reachable', problem: SERVER_UNSUPPORTED };
  return { state: 'unreachable', problem: message };
}

/** Which hosts needed the user for their login. Without that every start of the app would send a message to their phone. */
export interface LoginMemory {
  has: (host: SSHHost) => boolean;
  set: (host: SSHHost, neededUser: boolean) => void;
}

export interface DashboardOptions {
  ask: (host: SSHHost, request: StatusRequest) => Promise<ServerStatus>;
  memory: LoginMemory;
  intervalMs?: number;
  /** Pause after errors that may go away. */
  maxIntervalMs?: number;
  /** Includes the time in which other servers try out a password that they share. */
  loginTimeoutMs?: number;
  /** Number of servers that are asked at the same time. */
  parallel?: number;
  /** Whoever takes longer does not keep the others from being asked: the server may be off, or it waits for its turn. */
  patienceMs?: number;
}

/** `saved` with what has worked for `host`. A typed password is not that of the login. */
const withSecretsOf = ({ password, passphrase, jumpSecrets }: SSHHost, saved: SSHHost): SSHHost =>
  withCurrentLogin({ ...saved, loginId: undefined, password, passphrase, jumpSecrets }, [saved]);

interface Entry {
  saved: SSHHost;
  access: string;
  /** With the secrets that have worked, which need not be saved. */
  host: SSHHost;
  polling: Polling<ServerStatus>;
  /** The server has refused the login. It is not asked again, and all that is known about later attempts is that they need the user. */
  refusal?: ServerReport;
}

/**
 * Asks all saved hosts for their load, again and again while somebody looks. It never asks the user anything, and one
 * server that does not answer does not keep the others waiting.
 */
export class ServerDashboard {
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<() => void>();
  private readonly waiting: (() => void)[] = [];
  private running = 0;
  private isActive = false;
  private reports: ReadonlyMap<string, ServerReport> = new Map();
  private hosts: readonly SSHHost[] = [];

  constructor(private readonly options: DashboardOptions) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** By the id of the host; a new map after every change. */
  readonly getReports = (): ReadonlyMap<string, ServerReport> => this.reports;

  /** The host with the secrets that have worked for it. */
  hostOf(id: string): SSHHost | undefined {
    return this.entries.get(id)?.host;
  }

  /** The hosts as they are saved now. Whoever has got another login is asked again. */
  setHosts(hosts: readonly SSHHost[]): void {
    this.hosts = hosts;
    const ids = new Set(hosts.map(({ id }) => id));
    for (const [id, { polling }] of this.entries) {
      if (ids.has(id)) continue;
      polling.stop();
      this.entries.delete(id);
      this.report(id, null);
    }
    for (const host of hosts) {
      const access = accessOf(host, hosts);
      const entry = this.entries.get(host.id);
      if (entry?.saved === host && entry.access === access) continue;
      if (entry?.access === access) {
        this.checkReport(host, hosts);
        Object.assign(entry, { saved: host, host: withSecretsOf(entry.host, host) });
        continue;
      }
      // An answer that is still on its way belongs to the former server.
      entry?.polling.stop();
      this.report(host.id, NOT_ASKED);
      const polling = this.poll(host.id);
      this.entries.set(host.id, { saved: host, access, host, polling });
      polling.setActive(this.isActive);
    }
  }

  /** The reason that is shown may be gone although the host still logs in with the same data. */
  private checkReport(host: SSHHost, hosts: readonly SSHHost[]): void {
    const { refusedLoginId, ...report } = this.reports.get(host.id) ?? NOT_ASKED;
    const loginIds = loginChain(host, hosts).map(({ loginId }) => loginId);
    if (refusedLoginId === undefined || loginIds.includes(refusedLoginId)) return;
    // Another login with the same data is held back as well. Data of its own would be sent, and refused once more.
    if (loginIds.some((loginId) => loginId !== undefined)) this.entries.get(host.id)?.polling.refresh();
    else this.report(host.id, { ...report, problem: 'Andere Server haben dieses Passwort abgelehnt.' });
  }

  /** Whether somebody looks at the values. */
  setActive(isActive: boolean): void {
    this.isActive = isActive;
    for (const { polling } of this.entries.values()) polling.setActive(isActive);
  }

  /** Asks all hosts now, also those that nothing asks again on its own. */
  refresh(): void {
    for (const { polling } of this.entries.values()) polling.refresh();
  }

  /** The user has logged in to these hosts, perhaps with a password that is not saved. */
  loggedIn(ids: Iterable<string>): void {
    for (const id of ids) if (this.reports.get(id)?.state !== 'reachable') this.entries.get(id)?.polling.refresh();
  }

  /** A password that was held back has turned out to be right. */
  loginReleased(): void {
    for (const [id, { polling }] of this.entries) if (this.reports.get(id)?.refusedLoginId !== undefined) polling.refresh();
  }

  /** An answer that somebody else has got. `host` has the secrets that have worked. */
  accept(host: SSHHost, status: ServerStatus): void {
    const entry = this.entries.get(host.id);
    if (!entry || serverAddress(entry.saved) !== serverAddress(host)) return;
    const wasReachable = this.reports.get(host.id)?.state === 'reachable';
    entry.host = withSecretsOf(host, entry.saved);
    this.show(entry.host, status);
    // It may have been given up.
    if (!wasReachable) entry.polling.refresh();
  }

  private poll(id: string): Polling<ServerStatus> {
    const { ask, memory, intervalMs = 15_000, maxIntervalMs = 60_000, loginTimeoutMs = 45_000 } = this.options;
    return new Polling<ServerStatus>({
      ask: () => this.inTurn(() => {
        const { host } = this.entries.get(id)!;
        return ask(host, { automatic: true, neededUserBefore: memory.has(host), loginTimeoutMs });
      }),
      onAnswer: (status) => this.show(this.entries.get(id)!.host, status),
      onFailure: ({ message }) => {
        if (isNobodyWatching(message)) return 'as usual';
        const entry = this.entries.get(id)!;
        const found = reportOf(message, entry.host, this.hosts);
        if (isLoginRejected(message)) entry.refusal = found;
        const report = found.state === 'login' && entry.refusal ? entry.refusal : found;
        this.report(id, report);
        // Trying a refused login over and over could lock the account.
        return isServerUnavailable(message) && report.state !== 'reachable' ? 'stop' : 'slower';
      },
      intervalMs,
      maxIntervalMs,
    });
  }

  private show(host: SSHHost, status: ServerStatus): void {
    const entry = this.entries.get(host.id);
    if (entry) entry.refusal = undefined;
    this.options.memory.set(host, status.neededUser === true);
    this.report(host.id, { state: 'reachable', status });
  }

  private async inTurn<T>(ask: () => Promise<T>): Promise<T> {
    const { parallel = 6, patienceMs = 2000 } = this.options;
    if (this.running >= parallel) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.running++;
    let hasPlace = true;
    const leave = (): void => {
      if (!hasPlace) return;
      hasPlace = false;
      // The next one takes over the place.
      const next = this.waiting.shift();
      if (next) next();
      else this.running--;
    };
    const timer = setTimeout(leave, patienceMs);
    try {
      return await ask();
    } finally {
      clearTimeout(timer);
      leave();
    }
  }

  private report(id: string, report: ServerReport | null): void {
    const reports = new Map(this.reports);
    if (report) reports.set(id, report);
    else reports.delete(id);
    this.reports = reports;
    for (const listener of this.listeners) listener();
  }
}

const MEMORY_KEY = 'putty_plus_dashboard_logins';

/** Remembers them over the end of the app. Another account or server is another login. */
export function storedLoginMemory(storage: Pick<Storage, 'getItem' | 'setItem'>): LoginMemory {
  const keyOf = (host: SSHHost): string => JSON.stringify([host.id, serverAddress(host), host.authType, host.jumpHostId || '']);
  let keys: Set<string>;
  try {
    const saved: unknown = JSON.parse(storage.getItem(MEMORY_KEY) ?? '[]');
    keys = new Set(Array.isArray(saved) ? saved.filter((key) => typeof key === 'string') : []);
  } catch {
    keys = new Set();
  }
  return {
    has: (host) => keys.has(keyOf(host)),
    set: (host, neededUser) => {
      const key = keyOf(host);
      if (keys.has(key) === neededUser) return;
      if (neededUser) keys.add(key);
      else keys.delete(key);
      try {
        storage.setItem(MEMORY_KEY, JSON.stringify([...keys]));
      } catch {
        // Without space it is only known until the end of the app.
      }
    },
  };
}
