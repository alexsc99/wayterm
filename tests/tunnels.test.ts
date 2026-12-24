import net from 'net';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AuthContext } from 'ssh2';
import { SSHService } from '../electron/services/SSHService';
import type { SshLinks } from '../electron/services/SshLinks';
import { TunnelService } from '../electron/services/TunnelService';
import type { LoginDialogState, LoginReply, SSHHost, TunnelState } from '../src/types';
import { LOGIN_CANCELLED, LOGIN_REJECTED, LOGIN_REQUIRED } from '../src/utils/credentials';
import { freePort, listen, local, ping, remote, startEcho, startForwardServer, talk } from './helpers/forwards';
import { testLinks } from './helpers/links';
import { recordingWindow, secondFactor, startSshServer, testHost } from './helpers/sshTestServer';

vi.mock('electron', () => ({}));
delete process.env.SSH_AUTH_SOCK;

/** The saved hosts. */
let hosts: SSHHost[];
let links: SshLinks;
let terminals: SSHService;
let tunnels: TunnelService;
let shown: LoginDialogState[];
/** What the user replies to a question, if anything. */
let reply: LoginReply | undefined;

beforeEach(() => {
  hosts = [];
  reply = { kind: 'answers', answers: ['123456'] };
  ({ links, shown } = testLinks(() => hosts, {
    answers: ({ phase }) => (phase === 'question' ? reply : undefined),
    onLogin: () => tunnels.retryWaiting(),
  }));
  terminals = new SSHService(links);
  tunnels = new TunnelService(links, () => hosts, () => {}, { retryDelaysMs: [30], remoteRetryMs: 30 });
});
afterEach(() => {
  terminals.disconnectAll();
  tunnels.stopAll();
  links.closeAll();
});

const withCode = () => secondFactor({ steps: [{ prompt: 'Verification code: ', answer: '123456' }] }).auth;

/** The same as in main.ts. Resolves with the notice for the terminal. */
async function openTerminal(host: SSHHost, { id = 'a', automatic = false } = {}): Promise<string | undefined> {
  const { link } = await terminals.connect(id, host, 80, 24, recordingWindow().window, { automatic });
  return tunnels.startWithTerminal(host, link, automatic);
}

const tunnelTo = (hostId: string): TunnelState | undefined => tunnels.list().find((tunnel) => tunnel.hostId === hostId);
const statesOf = (hostId: string): string[] | undefined => tunnelTo(hostId)?.forwards.map(({ state }) => state);
/** Waits until all forwards of a host work. */
const working = (hostId: string): Promise<void> =>
  vi.waitFor(() => expect(new Set(statesOf(hostId))).toEqual(new Set(['active'])));
const status = (hostId: string, expected: Partial<TunnelState>): Promise<void> =>
  vi.waitFor(() => expect(tunnelTo(hostId)).toMatchObject(expected));
const later = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

it('runs on the connection of the terminal until it is stopped, with or without a tab', async () => {
  const server = await startForwardServer();
  const [port, target] = [await freePort(), await startEcho()];
  const host = testHost(server.port, { portForwards: [local('f', port, target)] });
  hosts = [host];
  expect(await openTerminal(host)).toBeUndefined();
  await working(host.id);
  expect(server.logins()).toBe(1);
  terminals.disconnectAll();
  await later(50);
  expect(await talk(port, 'ohne Tab')).toBe('ohne Tab');

  tunnels.stop(host.id);
  expect(tunnels.list()).toEqual([]);
  await expect(talk(port, 'x')).rejects.toThrow(/ECONNREFUSED/);
  await vi.waitFor(() => expect(server.open.size).toBe(0));
  expect(await openTerminal(host)).toBe('Der Tunnel zu „Testserver“ ist gestoppt. Starten: „Tunnel“ auf der Host-Karte.');
  // Only whoever opens a terminal has to know, not one that has just lost its connection.
  expect(await openTerminal(host, { automatic: true })).toBeUndefined();
  expect(tunnels.list()).toEqual([]);
  await tunnels.start(host);
  await working(host.id);
  // The click counts for later terminals as well.
  tunnels.stopAll();
  await openTerminal(host);
  await working(host.id);
});

it('works on a server that lets nobody into a shell', async () => {
  const server = await startForwardServer({
    session: (session) => {
      session.on('pty', (accept) => accept());
      session.on('shell', (accept) => {
        const channel = accept();
        channel.exit(1);
        channel.end();
      });
    },
  });
  const [port, target] = [await freePort(), await startEcho()];
  const host = testHost(server.port, { portForwards: [local('f', port, target)] });
  hosts = [host];
  await openTerminal(host);
  await vi.waitFor(() => expect(terminals.sessionCount).toBe(0));
  await working(host.id);
  expect(await talk(port, 'hallo')).toBe('hallo');
});

it('takes an occupied port only when the user tries again', async () => {
  const server = await startForwardServer();
  const target = await startEcho();
  const other = await listen(() => {});
  const host = testHost(server.port, { portForwards: [local('f', other.port, target)] });
  hosts = [host];
  await openTerminal(host);
  await vi.waitFor(() => expect(statesOf(host.id)).toEqual(['error']));
  expect(tunnelTo(host.id)).toMatchObject({ status: 'active', forwards: [{ message: `Port 127.0.0.1:${other.port} ist bereits belegt.` }] });

  // Programs that have talked to the other one until now must not end up on another server.
  await other.close();
  server.dropConnections();
  await vi.waitFor(() => expect(server.logins()).toBe(2));
  await openTerminal(host, { id: 'b', automatic: true });
  await later(100);
  expect(statesOf(host.id)).toEqual(['error']);

  await openTerminal(host, { id: 'c' });
  await working(host.id);
  expect(await talk(other.port, 'jetzt')).toBe('jetzt');
});

it('names the tunnel that occupies a port', async () => {
  const server = await startForwardServer();
  const forward = local('f', await freePort(), await startEcho());
  hosts = [
    testHost(server.port, { id: 'x', label: 'X', portForwards: [forward] }),
    testHost(server.port, { id: 'y', label: 'Y', portForwards: [{ ...forward, bindAddress: '127.0.0.1' }] }),
  ];
  await tunnels.start(hosts[1]);
  await working('y');
  await tunnels.start(hosts[0]);
  await vi.waitFor(() => expect(tunnelTo('x')?.forwards[0].message).toBe(`Port ${forward.bindPort} wird schon vom Tunnel zu „Y“ benutzt.`));
});

it('takes over edited forwards at once and leaves the others alone', async () => {
  const server = await startForwardServer();
  const target = await startEcho();
  const [kept, former, next] = [await freePort(), await freePort(), await freePort()];
  const host = testHost(server.port);
  const save = (...portForwards: ReturnType<typeof local>[]): void => {
    hosts = [{ ...host, portForwards }];
    tunnels.hostSaved(host.id);
  };
  save(local('a', kept, target), local('b', former, target));
  expect(tunnels.list()).toEqual([]);
  await tunnels.start(hosts[0]);
  await working(host.id);
  const socket = net.connect(kept, '127.0.0.1');
  const closed = vi.fn();
  socket.on('close', closed);
  await new Promise((resolve) => socket.once('connect', resolve));

  save(local('a', kept, target), local('b', next, target));
  await working(host.id);
  expect(await talk(next, 'neu')).toBe('neu');
  await expect(talk(former, 'x')).rejects.toThrow(/ECONNREFUSED/);
  expect(closed).not.toHaveBeenCalled();
  // Swapped ports are free in time.
  save(local('a', next, target), local('b', kept, target));
  await working(host.id);
  expect(server.logins()).toBe(1);
  save();
  expect(tunnels.list()).toEqual([]);
  await vi.waitFor(() => expect(server.open.size).toBe(0));
});

it('moves to a changed address without the password that was typed for the former one', async () => {
  const [former, next] = [await startForwardServer(), await startForwardServer()];
  const saved = testHost(former.port, { id: 'h', password: undefined, portForwards: [local('f', await freePort(), await startEcho())] });
  hosts = [saved];
  await tunnels.start({ ...saved, password: 'richtig' });
  await working('h');
  hosts = [{ ...saved, port: next.port }];
  tunnels.hostSaved('h');
  await status('h', { status: 'login', message: LOGIN_REQUIRED });
  await vi.waitFor(() => expect(former.open.size).toBe(0));
  expect(next.logins()).toBe(0);
  await tunnels.start({ ...hosts[0], password: 'richtig' });
  await working('h');
  expect(next.open.size).toBe(1);
});

it('does not follow the old copy of a host in a tab', async () => {
  const [server, other] = [await startForwardServer(), await startForwardServer()];
  const target = await startEcho();
  const [former, port] = [await freePort(), await freePort()];
  const old = testHost(server.port, { id: 'h', portForwards: [local('f', former, target)] });
  hosts = [{ ...old, portForwards: [local('f', port, target)] }];
  await openTerminal(old);
  await working('h');
  expect(await talk(port, 'hallo')).toBe('hallo');
  await expect(talk(former, 'x')).rejects.toThrow(/ECONNREFUSED/);
  tunnels.stopAll();
  // Neither for a host that has another address by now nor for a deleted one.
  hosts = [{ ...hosts[0], port: other.port }];
  await openTerminal(old);
  hosts = [];
  await openTerminal(old);
  expect(tunnels.list()).toEqual([]);
  await expect(tunnels.start(old)).rejects.toThrow('Für diesen Host sind keine Weiterleitungen gespeichert.');
});

it('comes back by itself with a password that was only typed, but does not repeat a refused one', async () => {
  let isAccepted = true;
  let attempts = 0;
  const auth = (ctx: AuthContext): void => {
    if (ctx.method !== 'password') return ctx.reject(['password']);
    attempts++;
    if (isAccepted) ctx.accept();
    else ctx.reject(['password']);
  };
  const server = await startForwardServer({ auth });
  const port = await freePort();
  const saved = testHost(server.port, { password: undefined, portForwards: [local('f', port, await startEcho())] });
  hosts = [saved];
  await tunnels.start({ ...saved, password: 'getippt' });
  await working(saved.id);
  server.stop();
  await status(saved.id, { status: 'retrying', message: expect.stringContaining('abgelehnt') as string });
  // Nobody listens while there is nothing behind the port.
  await expect(talk(port, 'x')).rejects.toThrow(/ECONNREFUSED/);
  const again = await startForwardServer({ port: server.port, auth });
  await working(saved.id);
  expect(await talk(port, 'wieder da')).toBe('wieder da');

  isAccepted = false;
  attempts = 0;
  again.dropConnections();
  await status(saved.id, { status: 'failed', message: expect.stringContaining(LOGIN_REJECTED) as string });
  await later(100);
  expect(attempts).toBe(1);
});

it('does not bother a server that ends every connection at once', async () => {
  let isBroken = false;
  const server = await startForwardServer({ onClient: (client) => client.on('ready', () => { if (isBroken) client.end(); }) });
  const host = testHost(server.port, { portForwards: [local('f', await freePort(), 1)] });
  hosts = [host];
  tunnels = new TunnelService(links, () => hosts, () => {}, { retryDelaysMs: [10, 20, 10_000], remoteRetryMs: 30 });
  await tunnels.start(host);
  isBroken = true;
  server.dropConnections();
  await later(300);
  expect(server.logins()).toBe(3);
});

it('waits for the user where a code is needed, and follows their next login', async () => {
  const server = await startForwardServer({ auth: withCode() });
  const port = await freePort();
  const host = testHost(server.port, { portForwards: [local('f', port, await startEcho())] });
  hosts = [host];
  await openTerminal(host);
  await working(host.id);
  server.dropConnections();
  await status(host.id, { status: 'login', message: LOGIN_REQUIRED });
  expect(shown.filter(({ phase }) => phase === 'question')).toHaveLength(1);
  // Giving up in the dialog leaves everything as it was.
  reply = { kind: 'cancel' };
  await expect(tunnels.start(host)).rejects.toThrow(LOGIN_CANCELLED);
  expect(tunnelTo(host.id)).toMatchObject({ status: 'login' });

  reply = { kind: 'answers', answers: ['123456'] };
  // Another host on the same server, so nothing but the login itself can wake the tunnel up.
  await terminals.connect('b', { ...host, id: 'other' }, 80, 24, recordingWindow().window);
  await working(host.id);
  expect(server.logins()).toBe(2);
  expect(await talk(port, 'hallo')).toBe('hallo');
});

it('leaves nothing behind if it cannot be started', async () => {
  const server = await startForwardServer();
  const host = testHost(server.port, { password: 'falsch', portForwards: [local('f', await freePort(), 1)] });
  hosts = [host];
  await expect(tunnels.start(host)).rejects.toThrow(LOGIN_REJECTED);
  expect(tunnels.list()).toEqual([]);
});

it('asks once, no matter how often it is started, and not at all after it was stopped', async () => {
  const server = await startSshServer({ auth: withCode() });
  const host = testHost(server.port, { portForwards: [local('f', await freePort(), 1)] });
  hosts = [host];
  reply = undefined;
  const outcomes: string[] = [];
  const start = (): void => void tunnels.start(host).then(() => 'connected', ({ message }: Error) => message).then((outcome) => outcomes.push(outcome));
  start();
  await vi.waitFor(() => expect(shown).not.toEqual([]));
  start();
  await later(50);
  expect(shown).toHaveLength(1);
  tunnels.stop(host.id);
  expect(tunnels.list()).toEqual([]);
  // Not as a success, which would save a password that has never worked.
  await vi.waitFor(() => expect(outcomes).toEqual([LOGIN_CANCELLED, LOGIN_CANCELLED]));
  server.stop();
});

it('serves ports on the server for several hosts on one shared connection', async () => {
  const server = await startForwardServer({ auth: withCode() });
  const target = await startEcho();
  const [first, second] = [await freePort(), await freePort()];
  hosts = [
    testHost(server.port, { id: 'x', portForwards: [remote('f', first, target)] }),
    testHost(server.port, { id: 'y', portForwards: [remote('f', second, target)] }),
  ];
  await tunnels.start(hosts[0]);
  await tunnels.start(hosts[1]);
  await Promise.all([working('x'), working('y')]);
  expect(server.logins()).toBe(1);
  expect(await Promise.all([ping(first, 'x'), ping(second, 'y')])).toEqual(['x', 'y']);
  tunnels.stop('x');
  await vi.waitFor(() => expect(ping(first, 'x')).rejects.toThrow(/ECONNREFUSED/));
  expect(await ping(second, 'noch da')).toBe('noch da');
  await tunnels.start(hosts[0]);
  await working('x');
  expect(await ping(first, 'wieder')).toBe('wieder');
});
