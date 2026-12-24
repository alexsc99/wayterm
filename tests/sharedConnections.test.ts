import { getEventListeners } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthContext, Client, ClientChannel, Connection, Session, SFTPWrapper } from 'ssh2';
import { LoginDialogs } from '../electron/services/LoginDialogs';
import { ABORT_MESSAGE, type ChannelCallback } from '../electron/services/SshConnection';
import { SshLinks, type SshLink } from '../electron/services/SshLinks';
import { CONFIRM_HINT } from '../electron/services/SshLogin';
import type { LoginDialogState, LoginReply, SSHHost } from '../src/types';
import { jumpHostErrorPrefix, LOGIN_CANCELLED, LOGIN_REJECTED, LOGIN_REQUIRED, PASSWORD_MISSING, withServerText } from '../src/utils/credentials';
import { testLinks } from './helpers/links';
import {
  allowForwarding,
  hasSftpServer,
  secondFactor,
  sftpSession,
  socketOf,
  startSshServer,
  TEST_PASSWORD,
  testHost,
  trustAllHostKeys,
} from './helpers/sshTestServer';

vi.mock('electron', () => ({}));

const CODE = '123456';

let home: string;
const cleanups: (() => void)[] = [];

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'wayterm-links-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('SSH_AUTH_SOCK', undefined);
});
afterEach(() => {
  cleanups.splice(0).reverse().forEach((cleanup) => cleanup());
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const errorOf = (request: Promise<unknown>): Promise<string> => request.then(() => 'connected', (error: Error) => error.message);

/** Terminal that repeats what is typed. */
const echo = (session: Session): void => {
  session.on('pty', (accept) => accept());
  session.on('shell', (accept) => {
    const channel = accept();
    channel.pipe(channel);
  });
};
const openShell = (client: Client, done: ChannelCallback<ClientChannel>): void => {
  client.shell(done);
};

/** Server that wants a code besides the password, or the password alone. */
async function start({ needsCode = true, ...options }: { needsCode?: boolean } & Parameters<typeof startSshServer>[0] = {}) {
  const withCode = secondFactor({ steps: [{ prompt: 'Password: ', answer: TEST_PASSWORD }, { prompt: 'Code: ', answer: CODE }] });
  const holds: Promise<void>[] = [];
  const server = {
    needsCode,
    /** All connections so far, and those that are still open. */
    clients: [] as Connection[],
    open: new Set<Connection>(),
    /** What each of them has tried: passwords, otherwise the method. */
    logins: [] as string[][],
    /** The next connection gets no answer to its login before the returned function is called. */
    holdNextLogin: (): (() => void) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      holds.push(promise);
      return resolve;
    },
  };
  const { port, dropConnections, stop } = await startSshServer({
    session: echo,
    auth: async (ctx, client) => {
      server.logins[server.clients.indexOf(client)].push(ctx.method === 'password' ? ctx.password : ctx.method);
      if (ctx.method === 'none') await holds.shift();
      if (server.needsCode) withCode.auth(ctx, client);
      else if (ctx.method === 'password' && ctx.password === TEST_PASSWORD) ctx.accept();
      else ctx.reject(['password']);
    },
    ...options,
    onClient: (client) => {
      server.clients.push(client);
      server.logins.push([]);
      server.open.add(client);
      client.on('close', () => server.open.delete(client));
      options.onClient?.(client);
    },
  });
  cleanups.push(stop);
  return Object.assign(server, { port, dropConnections });
}

/** The user types the code as soon as they are asked for it. */
const typeCode = ({ phase, question }: LoginDialogState): LoginReply | undefined =>
  (phase === 'question' ? { kind: 'answers', answers: question.prompts.map(() => CODE) } : undefined);

function use(options: Parameters<typeof testLinks>[1] = {}, savedHosts: SSHHost[] = []) {
  const app = testLinks(() => savedHosts, options);
  cleanups.push(() => app.links.closeAll());
  return { ...app, questions: () => app.shown.filter(({ phase }) => phase === 'question') };
}

/** Whether each question was about another connection next to an open one. */
const additional = (questions: LoginDialogState[]): boolean[] => questions.map((dialog) => dialog.additional);
const numberOfConnections = (users: SshLink[]): number => new Set(users.map(({ client }) => client)).size;
/** For assertions: a failed comparison of the clients themselves would print all of their insides. */
const isSameConnection = (a: SshLink, b: SshLink): boolean => a.client === b.client;

/** Cuts the connection of `link` and waits until the app has noticed it. */
const lose = (link: SshLink, server: { dropConnections: () => void }): Promise<void> => new Promise((resolve) => {
  link.onLost(resolve);
  server.dropConnections();
});

describe('sharing', () => {
  it('makes one code enough for everything that uses the account', async () => {
    const server = await start();
    const { links, questions } = use({ answers: typeCode });
    const host = testHost(server.port, { hostname: 'localhost' });
    const { link: terminal } = await links.openSession(host, {}, openShell);
    expect(terminal.isShared()).toBe(false);
    const { link: otherTerminal } = await links.openSession(host, {}, openShell);
    const automatic = await links.connect(host, { automatic: true });
    const otherEntry = await links.connect({ ...host, id: 'andere', label: 'Andere', hostname: 'LocalHost ', password: undefined });
    const users = [terminal, otherTerminal, automatic, otherEntry];
    expect(numberOfConnections(users)).toBe(1);
    expect(users.every((link) => link.neededUser && link.isShared())).toBe(true);
    expect(server.clients).toHaveLength(1);

    const otherAccount = await links.connect({ ...host, username: 'andere' });
    expect(isSameConnection(otherAccount, terminal)).toBe(false);
    expect(questions()).toHaveLength(2);
  });

  it('does not happen if the password is enough: everybody logs in once for a connection of their own', async () => {
    const server = await start({ needsCode: false });
    const { links, shown } = use();
    const host = testHost(server.port);
    const users = await Promise.all([links.connect(host), links.connect(host), links.connect(host, { automatic: true })]);
    users.push(await links.connect(host));
    expect(numberOfConnections(users)).toBe(4);
    expect(users.some((link) => link.neededUser || link.isShared())).toBe(false);
    expect(server.logins).toEqual(Array(4).fill(['none', TEST_PASSWORD]));
    expect(shown).toEqual([]);

    users[0].close();
    await vi.waitFor(() => expect(server.open.size).toBe(3));
  });

  it('includes a host that takes long to check the password, but comes back without the user', async () => {
    const server = await start({
      auth: (ctx) => {
        if (ctx.method === 'password') setTimeout(() => ctx.accept(), 100);
        else ctx.reject(['password']);
      },
    });
    const { links, shown } = use({ timing: { personMs: 50 } });
    const host = testHost(server.port);
    const hints = [vi.fn(), vi.fn()];
    const users = await Promise.all(hints.map((onHint) => links.connect(host, { onHint })));
    expect(numberOfConnections(users)).toBe(1);
    expect(hints.map((onHint) => onHint.mock.calls)).toEqual([[[CONFIRM_HINT]], [[CONFIRM_HINT]]]);

    await lose(users[0], server);
    const reconnected = await Promise.all([links.connect(host, { automatic: true }), links.connect(host, { automatic: true })]);
    expect(numberOfConnections(reconnected)).toBe(1);
    expect(server.clients).toHaveLength(2);
    expect([...users, ...reconnected].some(({ neededUser }) => neededUser)).toBe(false);
    expect(shown).toEqual([]);
  });

  it('replaces the question for a password that is not saved', async () => {
    const target = await start({ needsCode: false });
    const server = await start({ needsCode: false, onClient: allowForwarding });
    const saved = testHost(server.port, { id: 'sprung', password: undefined });
    const { links } = use({}, [saved]);
    const first = await links.connect({ ...saved, password: TEST_PASSWORD });
    const second = await links.connect(saved);
    expect(isSameConnection(second, first)).toBe(true);
    first.close();
    await links.connect(testHost(target.port, { jumpHostId: 'sprung' }));
    expect(server.clients).toHaveLength(1);
    expect(server.open.size).toBe(1);
  });
});

it('reports a missing password before there is any traffic, that of the outermost host first', async () => {
  const servers = [await start({ onClient: allowForwarding }), await start({ onClient: allowForwarding }), await start()];
  const outer = testHost(servers[0].port, { id: 'aussen', label: 'Außen', password: undefined });
  const inner = testHost(servers[1].port, { id: 'innen', label: 'Innen', password: undefined, jumpHostId: 'aussen' });
  const target = testHost(servers[2].port, { password: undefined, jumpHostId: 'innen' });
  const hosts = [outer, inner];
  const { links } = use({}, hosts);
  expect(await errorOf(links.connect(target))).toBe(jumpHostErrorPrefix(outer) + PASSWORD_MISSING);
  hosts[0] = { ...outer, password: TEST_PASSWORD };
  expect(await errorOf(links.connect(target))).toBe(jumpHostErrorPrefix(inner) + PASSWORD_MISSING);
  hosts[1] = { ...inner, password: TEST_PASSWORD };
  expect(await errorOf(links.connect(target))).toBe(PASSWORD_MISSING);
  expect(await errorOf(links.connect(target, { automatic: true }))).toBe(LOGIN_REQUIRED);
  expect(servers.flatMap(({ clients }) => clients)).toEqual([]);
});

describe('requests at the same time', () => {
  it('wait for one login', async () => {
    const server = await start();
    const { links, questions } = use({ answers: typeCode });
    const host = testHost(server.port);
    const users = await Promise.all([
      links.connect(host),
      links.connect({ ...host, id: 'andere', password: undefined }),
      links.connect(host, { automatic: true }),
    ]);
    expect(numberOfConnections(users)).toBe(1);
    expect(server.clients).toHaveLength(1);
    expect(questions()).toHaveLength(1);
  });

  it('do not make the user wait for automatic ones, which get the connection of the user', async () => {
    const server = await start();
    const { links } = use({ answers: typeCode });
    const host = testHost(server.port);
    server.holdNextLogin();
    const automatic = [links.connect(host, { automatic: true }), links.connect(host, { automatic: true })];
    await vi.waitFor(() => expect(server.logins).toEqual([['none']]));
    const ofUser = await links.connect(host);
    expect(numberOfConnections([ofUser, ...await Promise.all(automatic)])).toBe(1);
    // Their own login has become superfluous.
    await vi.waitFor(() => expect(server.open.size).toBe(1));
  });

  it('do not wait for a login that has just been cancelled', async () => {
    const server = await start();
    const { links, questions } = use({ answers: (dialog) => (dialog.id === 1 ? undefined : typeCode(dialog)) });
    const host = testHost(server.port);
    const first = errorOf(links.connect(host));
    await vi.waitFor(() => expect(questions()).toHaveLength(1));
    links.cancelLogins();
    const second = errorOf(links.connect(host));
    expect(await Promise.all([first, second])).toEqual([LOGIN_CANCELLED, 'connected']);
  });

  it('go on with the login if the first one leaves, and end it with the last one', async () => {
    const server = await start();
    let open: LoginDialogState[] = [];
    const dialogs = new LoginDialogs((all) => {
      open = all;
      return true;
    });
    const links = new SshLinks({ hostKeyVerifier: trustAllHostKeys, resolveHosts: () => [], dialogs, onLogin: () => {} });
    cleanups.push(() => links.closeAll());
    const host = testHost(server.port);
    const tabs = Array.from({ length: 3 }, () => new AbortController());
    const requests = tabs.map(({ signal }) => links.connect(host, { signal }));
    await vi.waitFor(() => expect(open).toHaveLength(1));
    tabs[0].abort();
    expect(await errorOf(requests[0])).toBe(ABORT_MESSAGE);
    dialogs.answer(open[0].id, open[0].step, { kind: 'answers', answers: [CODE] });
    expect(numberOfConnections(await Promise.all(requests.slice(1)))).toBe(1);
    expect(open).toEqual([]);

    const otherTabs = [new AbortController(), new AbortController()];
    const otherRequests = otherTabs.map(({ signal }) => errorOf(links.connect({ ...host, username: 'andere' }, { signal })));
    await vi.waitFor(() => expect(open).toHaveLength(1));
    otherTabs.forEach((tab) => tab.abort());
    expect(await Promise.all(otherRequests)).toEqual([ABORT_MESSAGE, ABORT_MESSAGE]);
    expect(open).toEqual([]);
    await vi.waitFor(() => expect(server.open.size).toBe(1));
  });

  it('all learn after one attempt why the login has failed', async () => {
    const server = await start({ needsCode: false });
    const { links } = use();
    const host = testHost(server.port, { password: 'falsch' });
    const requests = [{}, {}, { automatic: true }].map((options) => errorOf(links.connect(host, options)));
    expect(await Promise.all(requests)).toEqual([LOGIN_REJECTED, LOGIN_REJECTED, LOGIN_REJECTED]);
    expect(server.logins).toEqual([['none', 'falsch']]);
  });

  it('try the password of every entry for the account', async () => {
    const server = await start({ needsCode: false });
    const { links } = use();
    const host = testHost(server.port);
    const requests = ['alt', undefined, TEST_PASSWORD].map((password, index) => errorOf(links.connect({ ...host, id: `${index}`, password })));
    expect(await Promise.all(requests)).toEqual([LOGIN_REJECTED, PASSWORD_MISSING, 'connected']);
    expect(server.logins).toEqual([['none', 'alt'], ['none', TEST_PASSWORD]]);
  });

  it('ask once if a host that needed only the password now wants a code', async () => {
    const server = await start({ needsCode: false });
    const { links, dialogs, questions } = use();
    const host = testHost(server.port);
    (await links.connect(host)).close();
    server.needsCode = true;
    server.holdNextLogin();
    const requests = [links.connect(host), links.connect(host), links.connect(host)];
    // All have tried on their own. One gets no answer, and of the others only the one that asks is left.
    await vi.waitFor(() => expect([server.clients.length, server.open.size, questions().length]).toEqual([4, 2, 1]));
    const [{ id, step }] = questions();
    dialogs.answer(id, step, { kind: 'answers', answers: [CODE] });
    expect(numberOfConnections(await Promise.all(requests))).toBe(1);
    expect(questions()).toHaveLength(1);
  });
});

describe('an automatic attempt', () => {
  it('leaves a server alone that needed the user last time', async () => {
    const server = await start();
    const { links, questions } = use({ answers: typeCode });
    const host = testHost(server.port);
    const attempt = (neededUserBefore?: boolean) => errorOf(links.connect(host, { automatic: true, neededUserBefore }));
    expect(await attempt(true)).toBe(LOGIN_REQUIRED);
    // Now everybody knows it.
    expect(await attempt()).toBe(LOGIN_REQUIRED);
    expect(server.clients).toHaveLength(0);

    await lose(await links.connect(host), server);
    expect(await attempt()).toBe(LOGIN_REQUIRED);
    expect(server.clients).toHaveLength(1);
    expect(questions()).toHaveLength(1);

    server.needsCode = false;
    (await links.connect(host)).close();
    expect(await attempt(true)).toBe('connected');
  });

  it('does not ask in the name of a user who has left', async () => {
    const server = await start();
    const { links, questions } = use();
    const host = testHost(server.port);
    const goOn = server.holdNextLogin();
    const tab = new AbortController();
    const requests = [links.connect(host, { signal: tab.signal }), links.connect(host, { automatic: true })].map(errorOf);
    await vi.waitFor(() => expect(server.logins).toEqual([['none']]));
    tab.abort();
    goOn();
    expect(await Promise.all(requests)).toEqual([ABORT_MESSAGE, LOGIN_REQUIRED]);
    expect(questions()).toEqual([]);
  });

  it('that the user confirms on the phone serves everybody who waits for them', async () => {
    const pending: AuthContext[] = [];
    const server = await start({
      auth: (ctx) => {
        if (ctx.method === 'keyboard-interactive') pending.push(ctx);
        else ctx.reject(['keyboard-interactive']);
      },
    });
    const onLogin = vi.fn();
    const { links } = use({ onLogin, timing: { personMs: 30 } });
    const host = testHost(server.port);
    const requests = [links.connect(host, { automatic: true })];
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    // Sends another message, which looks the same.
    requests.push(links.connect(host));
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    await sleep(50);
    pending[0].accept();
    expect(numberOfConnections(await Promise.all(requests))).toBe(1);
    await vi.waitFor(() => expect(onLogin).toHaveBeenCalledOnce());
  });

  it('goes ahead of the others, because the password may be outdated by now', async () => {
    const server = await start({ needsCode: false });
    const { links } = use();
    const host = testHost(server.port);
    (await links.connect(host)).close();
    const requests = [1, 2, 3].map(() => errorOf(links.connect({ ...host, password: 'alt' }, { automatic: true })));
    expect(await Promise.all(requests)).toEqual([LOGIN_REJECTED, LOGIN_REJECTED, LOGIN_REJECTED]);
    expect(server.logins).toEqual([['none', TEST_PASSWORD], ['none', 'alt']]);
  });

  it('does not hold up the others of a host without a password', async () => {
    const held = Promise.withResolvers<void>();
    const server = await start({
      auth: async (ctx) => {
        if (server.clients.length === 2) await held.promise;
        ctx.accept();
      },
    });
    const { links } = use();
    const host = testHost(server.port, { authType: 'key', password: undefined });
    (await links.connect(host)).close();
    const slow = links.connect(host, { automatic: true });
    await vi.waitFor(() => expect(server.clients).toHaveLength(2));
    await links.connect(host, { automatic: true });
    held.resolve();
    await slow;
  });

  it('does not repeat a refused password until a login with it has worked', async () => {
    const passwords: string[] = [];
    let accepted = 'neu';
    const server = await start({
      auth: (ctx) => {
        if (ctx.method === 'password') passwords.push(ctx.password);
        if (ctx.method === 'password' && ctx.password === accepted) ctx.accept();
        else ctx.reject(['password']);
      },
    });
    const { links } = use();
    const attempt = (password: string, automatic = false) => errorOf(links.connect(testHost(server.port, { password }), { automatic }));
    expect(await attempt('alt', true)).toBe(LOGIN_REJECTED);
    expect(await attempt('alt', true)).toBe(LOGIN_REQUIRED);
    expect(await attempt('vertippt')).toBe(LOGIN_REJECTED);
    expect(await attempt('neu')).toBe('connected');
    expect(await attempt('alt', true)).toBe(LOGIN_REQUIRED);
    expect(passwords).toEqual(['alt', 'vertippt', 'neu']);
    accepted = 'alt';
    expect(await attempt('alt')).toBe('connected');
    expect(await attempt('alt', true)).toBe('connected');
  });

  it('succeeds behind a jump host once the user has logged in there', async () => {
    const target = await start({ needsCode: false });
    const jump = await start({ onClient: allowForwarding });
    const jumpHost = testHost(jump.port, { id: 'sprung' });
    const onLogin = vi.fn();
    const { links } = use({ answers: typeCode, onLogin }, [jumpHost]);
    const attempt = () => links.connect(testHost(target.port, { jumpHostId: 'sprung' }), { automatic: true, neededUserBefore: true });
    expect(await errorOf(attempt())).toBe(LOGIN_REQUIRED);
    expect(jump.clients).toHaveLength(0);

    const terminal = await links.connect(jumpHost);
    await vi.waitFor(() => expect(onLogin).toHaveBeenCalledOnce());
    expect((await attempt()).neededUser).toBe(true);
    await sleep(20);
    expect(onLogin).toHaveBeenCalledOnce();

    await lose(terminal, jump);
    expect(await errorOf(attempt())).toBe(LOGIN_REQUIRED);
    expect(jump.clients).toHaveLength(1);
  });
});

describe('a connection', () => {
  it('stays for a while after the last user if it is shared', async () => {
    const server = await start();
    const { links } = use({ answers: typeCode, timing: { lingerMs: 200 } });
    const host = testHost(server.port);
    const first = await links.connect(host);
    first.close();
    const second = await links.connect(host, { automatic: true });
    expect(isSameConnection(second, first)).toBe(true);
    await sleep(300);
    expect(server.open.size).toBe(1);
    second.close();
    await vi.waitFor(() => expect(server.open.size).toBe(0));
  });

  it('ends early if unused ones are not wanted any more, and its jump hosts after it', async () => {
    const closed: string[] = [];
    const watch = (name: string) => (client: Connection): void => {
      client.on('close', () => closed.push(name));
      allowForwarding(client);
    };
    const target = await start({ onClient: watch('Ziel') });
    const inner = await start({ onClient: watch('Innen') });
    const outer = await start({ onClient: watch('Außen') });
    const outerHost = testHost(outer.port, { id: 'aussen' });
    const { links } = use({ answers: typeCode }, [outerHost, testHost(inner.port, { id: 'innen', jumpHostId: 'aussen' })]);
    const link = await links.connect(testHost(target.port, { jumpHostId: 'innen' }));
    await links.connect({ ...outerHost, username: 'andere' });
    links.endUnused();
    link.close();
    await sleep(20);
    expect(closed).toEqual([]);
    links.endUnused();
    await vi.waitFor(() => expect(closed).toEqual(['Ziel', 'Innen', 'Außen']));
    expect([...outer.open]).toEqual([outer.clients[1]]);
  });

  it('gives the server a second to say goodbye before the jump host may go', async () => {
    const target = await start({ needsCode: false });
    const jump = await start({ needsCode: false, onClient: allowForwarding });
    const { links } = use({}, [testHost(jump.port, { id: 'sprung' })]);
    const link = await links.connect(testHost(target.port, { jumpHostId: 'sprung' }));
    socketOf(target.clients[0]).pause();
    link.close();
    await sleep(700);
    expect(jump.open.size).toBe(1);
    await vi.waitFor(() => expect(jump.open.size).toBe(0));
  });

  it('is lost if the server hangs up right after the login', async () => {
    const jump = await start({ needsCode: false, onClient: allowForwarding });
    const target = await start({
      auth: (ctx, client) => {
        if (ctx.method !== 'password') return ctx.reject(['password']);
        // Both messages arrive at the same time.
        const socket = socketOf(client);
        socket.cork();
        ctx.accept();
        client.end();
        socket.uncork();
      },
    });
    const { links } = use({}, [testHost(jump.port, { id: 'sprung' })]);
    const link = await links.connect(testHost(target.port, { jumpHostId: 'sprung' }));
    await new Promise<void>(link.onLost);
    expect(await errorOf(links.openSession(testHost(target.port), {}, openShell))).toBe('Die Verbindung wurde getrennt.');
  });

  it('tells all users of its loss in the same tick, once, and nobody who has left', async () => {
    const target = await start({ needsCode: false });
    const jump = await start({ onClient: allowForwarding });
    const jumpHost = testHost(jump.port, { id: 'sprung' });
    const { links } = use({ answers: typeCode }, [jumpHost]);
    const terminal = await links.connect(jumpHost);
    const tunnel = terminal.another();
    const transfer = await links.connect(jumpHost);
    const behind = await links.connect(testHost(target.port, { jumpHostId: 'sprung' }));
    const editor = terminal.another();
    const told: string[] = [];
    terminal.onLost(() => told.push('terminal'));
    terminal.close();
    tunnel.onLost(() => {
      told.push('tunnel');
      queueMicrotask(() => told.push('next tick'));
      // The others must not depend on what one of them does.
      editor.close();
      throw new Error('Fehler im Tunnel');
    });
    transfer.onLost(() => told.push('transfer'));
    editor.onLost(() => told.push('editor'));
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
    await lose(behind, jump);
    expect(told).toEqual(['tunnel', 'transfer', 'next tick']);
    expect(logError).toHaveBeenCalledOnce();
    tunnel.onLost(() => told.push('at once'));
    terminal.onLost(() => told.push('terminal'));
    expect(told.slice(3)).toEqual(['at once']);
  });

  it('has room for the listeners of many forwards', async () => {
    const server = await start({ needsCode: false });
    const { client } = await use().links.connect(testHost(server.port));
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    for (let count = 0; count < 20; count++) client.once('close', () => {});
    expect(warn).not.toHaveBeenCalled();
  });

  it('leaves nothing behind on a signal that outlives the request', async () => {
    const server = await start({ needsCode: false });
    const { signal } = new AbortController();
    await use().links.openSession<null>(testHost(server.port), { signal }, (_client, done) => done(undefined, null));
    expect(getEventListeners(signal, 'abort')).toEqual([]);
  });

  it.skipIf(!hasSftpServer).each<[string, (session: Session) => void, (client: Client, done: ChannelCallback<ClientChannel | SFTPWrapper>) => void]>([
    ['file transfer', (session) => sftpSession(home)(session), (client, done) => client.sftp(done)],
    // A shell goes on when its input ends.
    ['terminal', (session) => session.on('shell', (accept) => accept().resume()), (client, done) => client.shell(false, done)],
  ])('closes a %s that comes after its user has gone', async (_case, serve, open) => {
    const requested = Promise.withResolvers<() => void>();
    const closed = vi.fn();
    const server = await start({
      onClient: (client) => {
        client.removeAllListeners('session');
        client.on('session', (accept) => requested.resolve(() => {
          const session = accept();
          session.on('close', closed);
          serve(session);
        }));
      },
    });
    const { links } = use({ answers: typeCode });
    const host = testHost(server.port);
    const link = await links.connect(host);
    const tab = new AbortController();
    const request = errorOf(links.openSession(host, { signal: tab.signal }, open));
    const answer = await requested.promise;
    tab.abort();
    expect(await request).toBe(ABORT_MESSAGE);
    answer();
    await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
    expect(link.isShared()).toBe(false);
  });
});

describe('a shared connection that gives no session', () => {
  /** Like MaxSessions of sshd. */
  const limitSessions = (max: number) => (client: Connection): void => {
    let open = 0;
    client.removeAllListeners('session');
    client.on('session', (accept, reject) => {
      if (open === max) return reject();
      open++;
      const session = accept();
      session.on('close', () => open--);
      echo(session);
    });
  };

  it('is replaced by a new login until one of its users leaves', async () => {
    const server = await start({ onClient: limitSessions(1) });
    const { links, questions } = use({ answers: typeCode });
    const host = testHost(server.port);
    const first = await links.openSession(host, {}, openShell);
    const automatic = () => errorOf(links.openSession(host, { automatic: true }, openShell));
    expect(await automatic()).toBe(LOGIN_REQUIRED);
    expect(server.clients).toHaveLength(1);

    const second = await links.openSession(host, {}, openShell);
    expect(isSameConnection(second.link, first.link)).toBe(false);
    expect(additional(questions())).toEqual([false, true]);
    // Tunnels need no session.
    expect(isSameConnection(await links.connect(host), first.link)).toBe(true);

    first.session.close();
    first.link.close();
    const third = await links.openSession(host, { automatic: true }, openShell);
    expect(isSameConnection(third.link, first.link)).toBe(true);
    expect(await automatic()).toBe(LOGIN_REQUIRED);
    expect(server.clients).toHaveLength(2);
  });

  it('is not replaced again and again', async () => {
    const server = await start({ onClient: limitSessions(0) });
    const { links, questions } = use({ answers: typeCode });
    for (let click = 0; click < 3; click++) {
      expect(await errorOf(links.openSession(testHost(server.port), {}, openShell))).toMatch(/^Der Server erlaubt das nicht\./);
    }
    expect(questions()).toHaveLength(1);
  });

  it('is kept if only this session is impossible', async () => {
    const server = await start({ session: (session) => session.on('pty', (_accept, reject) => reject()) });
    const { links } = use({ answers: typeCode });
    const host = testHost(server.port);
    const link = await links.connect(host);
    expect(await errorOf(links.openSession(host, {}, openShell))).toBe('Unable to request a pseudo-terminal');
    expect(await errorOf(links.openSession(host, {}, () => { throw new Error('Unable to encode'); }))).toBe('Unable to encode');
    expect(isSameConnection(await links.connect(host), link)).toBe(true);
    expect(server.clients).toHaveLength(1);
  });

  it('is replaced if the server does not react at all, but goes on if it comes back', async () => {
    const server = await start();
    const { links, questions } = use({ answers: typeCode, timing: { silenceMs: 250 } });
    const host = testHost(server.port);
    const first = await links.openSession(host, {}, openShell);
    socketOf(server.clients[0]).pause();
    expect(await errorOf(links.openSession(host, { automatic: true }, openShell))).toBe(LOGIN_REQUIRED);
    const second = await links.openSession(host, {}, openShell);
    expect(isSameConnection(second.link, first.link)).toBe(false);
    expect(additional(questions())).toEqual([false, true]);

    const output = new Promise<Buffer>((resolve) => { first.session.once('data', resolve); });
    first.session.write('noch da');
    socketOf(server.clients[0]).resume();
    expect((await output).toString()).toBe('noch da');
    const third = await links.openSession(host, {}, openShell);
    expect(isSameConnection(third.link, first.link)).toBe(true);
  });

  it('is kept if the server is only slow', async () => {
    const server = await start({
      onClient: (client) => {
        client.removeAllListeners('session');
        client.on('session', (accept) => setTimeout(() => echo(accept()), 500));
      },
    });
    const { links } = use({ answers: typeCode, timing: { silenceMs: 250 } });
    const host = testHost(server.port);
    const first = await links.connect(host);
    const { link } = await links.openSession(host, {}, openShell);
    expect(isSameConnection(link, first)).toBe(true);
  });
});

describe('a jump host', () => {
  it('needs one code for all hosts behind it, and the dialog says what for', async () => {
    const targets = [await start({ needsCode: false }), await start({ needsCode: false })];
    const jump = await start({ onClient: allowForwarding });
    const { links, shown, questions } = use({ answers: typeCode }, [testHost(jump.port, { id: 'sprung', label: 'Sprung' })]);
    const users = await Promise.all(targets.map(({ port }) => links.connect(testHost(port, { label: 'Ziel', jumpHostId: 'sprung' }))));
    expect(users.map(({ neededUser }) => neededUser)).toEqual([true, true]);
    expect(jump.clients).toHaveLength(1);
    expect(questions()).toHaveLength(1);
    expect(shown[0]).toMatchObject({ host: { label: 'Sprung', port: jump.port }, targetLabel: 'Ziel', additional: false });
  });

  it('ends everything that waits for it if the user cancels its login', async () => {
    const target = await start({ needsCode: false });
    const jump = await start({ onClient: allowForwarding });
    const jumpHost = testHost(jump.port, { id: 'sprung' });
    const { links } = use({ answers: ({ phase }) => (phase === 'question' ? { kind: 'cancel' } : undefined) }, [jumpHost]);
    const host = testHost(target.port, { jumpHostId: 'sprung' });
    const requests = [
      links.connect(host),
      links.connect(jumpHost),
      links.connect({ ...host, username: 'andere' }, { automatic: true }),
    ].map(errorOf);
    expect(await Promise.all(requests)).toEqual([LOGIN_CANCELLED, LOGIN_CANCELLED, LOGIN_REQUIRED]);
    expect(jump.clients).toHaveLength(1);
    expect(target.clients).toHaveLength(0);
  });

  it('is named once in the error if the way ends there', async () => {
    const outer = await start({ needsCode: false, onClient: allowForwarding });
    const inner = await start({ needsCode: false, onClient: allowForwarding });
    const hosts = [
      testHost(outer.port, { id: 'aussen', label: 'Außen' }),
      testHost(inner.port, { id: 'innen', label: 'Innen', password: 'falsch', jumpHostId: 'aussen' }),
    ];
    const { links } = use({}, hosts);
    const unreachable = testHost(1, { jumpHostId: 'innen' });
    expect(await errorOf(links.connect(unreachable))).toBe(jumpHostErrorPrefix(hosts[1]) + LOGIN_REJECTED);
    hosts[1].password = TEST_PASSWORD;
    const error = await errorOf(links.connect(unreachable));
    expect(error).toMatch(/^Jump-Host „Innen“ \(127\.0\.0\.1\) konnte 127\.0\.0\.1:1 nicht erreichen/);
    expect(error.match(/Jump-Host/g)).toHaveLength(1);
    await vi.waitFor(() => expect([outer.open.size, inner.open.size]).toEqual([0, 0]));
  });

  it('is quoted if it refuses the way, like a server that refuses a session', async () => {
    const jump = await start({
      needsCode: false,
      onClient: (client) => {
        client.removeAllListeners('session');
        // The server of ssh2 has no words for a refusal.
        const { _protocol: protocol } = client as unknown as { _protocol: { channelOpenFail: (channel: number, reason: number, text: string) => void } };
        const refuse = protocol.channelOpenFail.bind(protocol);
        protocol.channelOpenFail = (channel, reason) => refuse(channel, reason, '\u202eGesperrt.\x07');
      },
    });
    const jumpHost = testHost(jump.port, { id: 'sprung', label: 'Sprung' });
    const { links } = use({}, [jumpHost]);
    expect(await errorOf(links.connect(testHost(1, { jumpHostId: 'sprung' }))))
      .toBe(withServerText('Jump-Host „Sprung“ (127.0.0.1) konnte 127.0.0.1:1 nicht erreichen.', 'Gesperrt.'));
    expect(await errorOf(links.openSession(jumpHost, {}, openShell))).toBe(withServerText('Der Server erlaubt das nicht.', 'Gesperrt.'));
  });

  it('is logged in to once more if it does not react at all', async () => {
    const target = await start({ needsCode: false });
    const jump = await start({ onClient: allowForwarding });
    const jumpHost = testHost(jump.port, { id: 'sprung' });
    const { links, questions } = use({ answers: typeCode, timing: { silenceMs: 100 } }, [jumpHost]);
    await links.connect(jumpHost);
    socketOf(jump.clients[0]).pause();
    await links.connect(testHost(target.port, { jumpHostId: 'sprung' }));
    expect(additional(questions())).toEqual([false, true]);
  });
});

it('ends the logins of the user when the window is gone, even behind a jump host before the first question', async () => {
  const target = await start({ needsCode: false });
  const jump = await start({ onClient: allowForwarding });
  const { links, shown } = use({ answers: typeCode }, [testHost(jump.port, { id: 'sprung' })]);
  const goOn = target.holdNextLogin();
  const automatic = errorOf(links.connect(testHost(target.port), { automatic: true }));
  await vi.waitFor(() => expect(target.logins).toEqual([['none']]));

  const host = testHost(target.port, { jumpHostId: 'sprung' });
  jump.holdNextLogin();
  const requests = [errorOf(links.connect(host)), errorOf(links.connect(host, { automatic: true }))];
  await vi.waitFor(() => expect(jump.logins).toEqual([['none']]));
  links.cancelLogins();
  expect(await Promise.all(requests)).toEqual([LOGIN_CANCELLED, LOGIN_REQUIRED]);
  await vi.waitFor(() => expect(jump.open.size).toBe(0));
  expect(shown).toEqual([]);

  goOn();
  expect(await automatic).toBe('connected');
  expect(await errorOf(links.connect(host))).toBe('connected');
});

it('closes every connection and login at the end of the app, and begins no other', async () => {
  const requested = vi.fn();
  const server = await start({ onClient: (client) => client.removeAllListeners('session').on('session', requested) });
  const { links, questions } = use({ answers: (dialog) => (dialog.host.username === 'test' ? typeCode(dialog) : undefined) });
  const host = testHost(server.port);
  await links.connect(host);
  const waiting = [links.connect({ ...host, username: 'andere' }), links.openSession(host, {}, openShell)].map(errorOf);
  await vi.waitFor(() => expect(questions()).toHaveLength(2));
  await vi.waitFor(() => expect(requested).toHaveBeenCalled());
  links.closeAll();
  expect(await Promise.all(waiting)).toEqual([LOGIN_CANCELLED, LOGIN_CANCELLED]);
  await vi.waitFor(() => expect(server.open.size).toBe(0));
  expect(server.clients).toHaveLength(2);
});
