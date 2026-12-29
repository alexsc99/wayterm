import { PortForward, SSHHost, TunnelForwardState, TunnelState } from '../../src/types';
import {
  isAuthError, isHostKeyError, isLoginCancelled, isLoginRejected, isLoginRequired, LOGIN_CANCELLED, serverAddress, withCurrentLogin,
} from '../../src/utils/credentials';
import { openForward } from './portForward';
import { SshLink, SshLinks } from './SshLinks';

const TIMING = {
  /** The last one repeats: a tunnel comes back by itself, no matter how long the network has been away. */
  retryDelaysMs: [2_000, 4_000, 8_000, 16_000, 30_000],
  /** For ports on the server that could not be opened. */
  remoteRetryMs: 30_000,
};

interface OpenForward {
  state: TunnelForwardState;
  close: () => void;
}

interface Tunnel {
  /** As saved, plus secrets that the user has typed without saving them. */
  host: SSHHost;
  /** Without those. */
  saved: SSHHost;
  status: TunnelState['status'];
  message?: string;
  link: SshLink | null;
  /** Keyed by all settings, so an edited forward is a new one. */
  forwards: Map<string, OpenForward>;
  /** Aborts the login that is under way. */
  attempt: AbortController | null;
  /** Only then it stays in the list when it cannot connect. */
  hasWorked: boolean;
  failures: number;
  retryTimer?: NodeJS.Timeout;
}

/** The same account on the same machine. A private address alone does not tell the machine, the way to it does. */
const isSameServer = (a: SSHHost, b: SSHHost): boolean =>
  serverAddress(a) === serverAddress(b) && a.jumpHostId === b.jumpHostId && a.proxyCommand === b.proxyCommand;

/**
 * `saved` with the first secrets found in `sources`. Typed ones are not saved, and must not reach another server. A copy
 * with a login has the secret that this had at some time, which only the saved host knows for sure.
 */
function withSecrets(saved: SSHHost, ...sources: SSHHost[]): SSHHost {
  const usable = sources.filter((source) => isSameServer(source, saved) && (source === saved || !source.loginId));
  const password = usable.find((source) => source.password)?.password;
  // An old one of its own is of no use for a login with a password.
  const needsNone = saved.loginId !== undefined && saved.authType === 'password';
  const passphrase = needsNone ? undefined : usable.find((source) => source.passphrase)?.passphrase;
  const isTyped = password !== saved.password || passphrase !== saved.passphrase;
  return {
    ...saved,
    loginId: isTyped ? undefined : saved.loginId,
    password,
    passphrase,
    jumpSecrets: Object.assign({}, ...sources.map(({ jumpSecrets }) => jumpSecrets).reverse()),
  };
}

/** Failed forwards will be opened again. */
function forgetFailures({ forwards }: Tunnel): void {
  for (const [key, { state, close }] of forwards) {
    if (state.state !== 'error') continue;
    close();
    forwards.delete(key);
  }
}

/**
 * Port forwards of the saved hosts, one tunnel per host. They start with a terminal or on request, and run until
 * the user stops them or the app quits, whether there is a tab or not.
 */
export class TunnelService {
  private readonly tunnels = new Map<string, Tunnel>();
  /** Hosts whose tunnel the user has stopped: a new terminal does not bring it back. */
  private readonly stopped = new Set<string>();

  constructor(
    private readonly links: SshLinks,
    private readonly resolveHosts: () => SSHHost[],
    private readonly onChange: (tunnels: TunnelState[]) => void,
    private readonly timing = TIMING,
  ) {}

  list(): TunnelState[] {
    return [...this.tunnels.values()].map(({ host, status, message, forwards }) => ({
      hostId: host.id,
      label: host.label || host.hostname,
      status,
      message,
      forwards: (host.portForwards ?? []).map((forward) =>
        forwards.get(JSON.stringify(forward))?.state ?? { forward, state: 'starting' }),
    }));
  }

  /** On request of the user. Fails if the login does, so that they can be asked for a password. */
  async start(host: SSHHost): Promise<void> {
    const saved = this.findSaved(host.id);
    if (!saved) throw new Error('Für diesen Host sind keine Weiterleitungen gespeichert.');
    this.stopped.delete(host.id);
    const tunnel = this.prepare(saved, host);
    forgetFailures(tunnel);
    if (tunnel.link) return this.openForwards(tunnel, tunnel.link);
    const isConnected = await this.connect(tunnel, false).catch((error: Error) => {
      if (tunnel.hasWorked) this.showFailure(tunnel, error);
      else this.remove(tunnel);
      throw error;
    });
    // Nobody knows yet whether a typed password is right, so it must not be saved.
    if (!isConnected) throw new Error(LOGIN_CANCELLED);
  }

  /**
   * A terminal of `host` has opened. Its connection serves the forwards as well, also when the tab is closed.
   * Returns a notice for the terminal if they stay closed: by now their ports may lead to another server.
   */
  startWithTerminal(host: SSHHost, link: SshLink, automatic: boolean): string | undefined {
    const saved = this.findSaved(host.id);
    // The tab may have an old copy of the host and be connected to another server.
    if (!saved || !isSameServer(saved, host)) return undefined;
    if (this.stopped.has(host.id)) {
      return automatic ? undefined : `Der Tunnel zu „${saved.label || saved.hostname}“ ist gestoppt. Starten: „Tunnel“ auf der Host-Karte.`;
    }
    const tunnel = this.prepare(saved, host);
    if (!automatic) forgetFailures(tunnel);
    if (tunnel.link) {
      this.openForwards(tunnel, tunnel.link);
    } else {
      this.stopTrying(tunnel);
      this.use(tunnel, link.another());
    }
    return undefined;
  }

  stop(hostId: string): void {
    this.stopped.add(hostId);
    const tunnel = this.tunnels.get(hostId);
    if (tunnel) this.remove(tunnel);
  }

  stopAll(): void {
    for (const tunnel of this.tunnels.values()) this.remove(tunnel);
  }

  /** Takes over edited forwards at once, and moves to a changed address. */
  hostSaved(hostId: string): void {
    const tunnel = this.tunnels.get(hostId);
    if (!tunnel) return;
    const saved = this.findSaved(hostId);
    if (!saved) return this.remove(tunnel);
    const { host: former, saved: formerSaved } = tunnel;
    // A typed secret only gives way to a new one.
    const isSameSecret = saved.password === formerSaved.password && saved.passphrase === formerSaved.passphrase;
    this.setHost(tunnel, saved, withSecrets(saved, ...(isSameSecret ? [former, saved] : [saved, former])));
    forgetFailures(tunnel);
    if (tunnel.link && isSameServer(saved, former)) return this.openForwards(tunnel, tunnel.link);
    this.disconnect(tunnel);
    this.show(tunnel, 'connecting');
    this.reconnect(tunnel);
  }

  /** The user has logged in somewhere, so tunnels that wait for them may get through. */
  retryWaiting(): void {
    for (const tunnel of this.tunnels.values()) {
      if (tunnel.status === 'login' && !tunnel.attempt) this.reconnect(tunnel);
    }
  }

  /** The saved host, if it has something to forward. */
  private findSaved(hostId: string): SSHHost | undefined {
    return this.resolveHosts().find(({ id, portForwards }) => id === hostId && portForwards?.length);
  }

  private prepare(saved: SSHHost, host: SSHHost): Tunnel {
    const tunnel = this.tunnels.get(saved.id) ?? {
      host: saved, saved, status: 'connecting', link: null, forwards: new Map(), attempt: null, hasWorked: false, failures: 0,
    };
    this.setHost(tunnel, saved, withSecrets(saved, host, saved, tunnel.host));
    this.tunnels.set(saved.id, tunnel);
    return tunnel;
  }

  private setHost(tunnel: Tunnel, saved: SSHHost, host: SSHHost): void {
    // What was typed for a jump host is that of its login once it is saved there.
    Object.assign(tunnel, { saved, host: withCurrentLogin(host, this.resolveHosts()) });
  }

  /** Replaces the attempt that is under way. Resolves with false if it is replaced or stopped itself. */
  private async connect(tunnel: Tunnel, automatic: boolean): Promise<boolean> {
    this.stopTrying(tunnel);
    const attempt = new AbortController();
    tunnel.attempt = attempt;
    // Nobody has to see that a waiting tunnel tries again, only what comes of it.
    if (!automatic) this.show(tunnel, 'connecting');
    try {
      const link = await this.links.connect(tunnel.host, { automatic, signal: attempt.signal });
      tunnel.attempt = null;
      this.use(tunnel, link);
      return true;
    } catch (error) {
      if (attempt.signal.aborted) return false;
      tunnel.attempt = null;
      throw error;
    }
  }

  /** Without the user: the outcome is only shown. */
  private reconnect(tunnel: Tunnel): void {
    this.connect(tunnel, true).catch((error: Error) => this.showFailure(tunnel, error));
  }

  private use(tunnel: Tunnel, link: SshLink): void {
    const start = Date.now();
    tunnel.link = link;
    tunnel.hasWorked = true;
    this.openForwards(tunnel, link);
    link.onLost(() => {
      this.disconnect(tunnel);
      // A server that ends every connection at once must not get a new login every two seconds.
      if (Date.now() - start > this.timing.retryDelaysMs.at(-1)!) tunnel.failures = 0;
      this.retry(tunnel, 'Die Verbindung wurde getrennt.');
    });
  }

  private showFailure(tunnel: Tunnel, { message }: Error): void {
    if (isLoginRequired(message) || isLoginCancelled(message)) this.show(tunnel, 'login', message);
    // The same password or key again would only lock the account.
    else if (isLoginRejected(message) || isHostKeyError(message)) this.show(tunnel, 'failed', message);
    // Nothing was refused, something is missing: the connection of a terminal would help.
    else if (isAuthError(message)) this.show(tunnel, 'login', message);
    else this.retry(tunnel, message);
  }

  private retry(tunnel: Tunnel, message: string): void {
    const { retryDelaysMs } = this.timing;
    const delay = retryDelaysMs[Math.min(tunnel.failures++, retryDelaysMs.length - 1)];
    tunnel.retryTimer = setTimeout(() => this.reconnect(tunnel), delay);
    this.show(tunnel, 'retrying', message);
  }

  /** Brings the open forwards in line with the settings. */
  private openForwards(tunnel: Tunnel, { client }: SshLink): void {
    const { forwards, host } = tunnel;
    const wanted = new Map((host.portForwards ?? []).map((forward) => [JSON.stringify(forward), forward]));
    for (const [key, { close }] of forwards) {
      if (wanted.has(key)) continue;
      close();
      forwards.delete(key);
    }
    for (const [key, forward] of wanted) {
      if (forwards.has(key)) continue;
      const state: TunnelForwardState = { forward, state: 'starting' };
      const opened: OpenForward = { state, close: () => {} };
      forwards.set(key, opened);
      opened.close = openForward(client, forward, this.timing.remoteRetryMs, (error) => {
        state.state = error === null ? 'active' : 'error';
        state.message = error === null ? undefined : this.describeConflict(tunnel, forward) ?? error;
        this.publish();
      });
    }
    this.show(tunnel, 'active');
  }

  /** Tunnels run out of sight, so a port that one of them occupies needs a better explanation. */
  private describeConflict(tunnel: Tunnel, { type, bindAddress = '127.0.0.1', bindPort }: PortForward): string | undefined {
    if (type === 'remote') return undefined;
    const owner = this.list().find(({ hostId, forwards }) => hostId !== tunnel.host.id && forwards.some(({ forward, state }) =>
      state === 'active' && forward.type !== 'remote' && forward.bindPort === bindPort && (forward.bindAddress ?? '127.0.0.1') === bindAddress));
    return owner && `Port ${bindPort} wird schon vom Tunnel zu „${owner.label}“ benutzt.`;
  }

  private stopTrying(tunnel: Tunnel): void {
    clearTimeout(tunnel.retryTimer);
    tunnel.attempt?.abort();
    tunnel.attempt = null;
  }

  private disconnect(tunnel: Tunnel): void {
    this.stopTrying(tunnel);
    for (const [key, { state, close }] of tunnel.forwards) {
      close();
      // A port that was occupied stays an error until the user tries again. Programs that use it now would
      // otherwise suddenly talk to another server.
      if (state.state !== 'error' || state.forward.type === 'remote') tunnel.forwards.delete(key);
    }
    tunnel.link?.close();
    tunnel.link = null;
  }

  private remove(tunnel: Tunnel): void {
    this.disconnect(tunnel);
    this.tunnels.delete(tunnel.host.id);
    this.publish();
  }

  private show(tunnel: Tunnel, status: TunnelState['status'], message?: string): void {
    tunnel.status = status;
    tunnel.message = message;
    this.publish();
  }

  private publish(): void {
    this.onChange(this.list());
  }
}
