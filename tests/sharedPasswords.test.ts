import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { utils } from 'ssh2';
import type { AuthContext, Connection, ParsedKey, Session } from 'ssh2';
import { RemoteCommands } from '../electron/services/RemoteCommands';
import { ServerMonitor } from '../electron/services/ServerMonitor';
import { SharedPasswords, type ReportVerdict } from '../electron/services/SharedPasswords';
import { ABORT_MESSAGE } from '../electron/services/SshConnection';
import { LOGIN_TIMING, SshLogin } from '../electron/services/SshLogin';
import type { LoginKeys } from '../electron/services/keyLogin';
import type { ConnectOptions, SshLink } from '../electron/services/SshLinks';
import { SSHService } from '../electron/services/SSHService';
import { TunnelService } from '../electron/services/TunnelService';
import type { LoginDialogState, LoginReply, SavedLogin, SSHHost } from '../src/types';
import type { ServerStatus } from '../src/types/monitor';
import {
  connectWithCredentials, jumpHostErrorPrefix, LOGIN_CANCELLED, LOGIN_HELD_BACK, LOGIN_REJECTED, LOGIN_REQUIRED, type SecretRequest,
} from '../src/utils/credentials';
import { ServerDashboard } from '../src/utils/dashboard';
import { SecretRequests } from '../src/utils/loginDialogs';
import { startFakeAgent } from './helpers/fakeAgent';
import { local } from './helpers/forwards';
import { testLinks } from './helpers/links';
import { allowForwarding, newEd25519Key, recordingWindow, startSshServer, TEST_PASSWORD, testHost } from './helpers/sshTestServer';

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [{ isVisible: () => true, isMinimized: () => false }] },
  powerMonitor: { getSystemIdleState: () => 'active' },
}));

const RIGHT = TEST_PASSWORD;
const WRONG = 'falsch';
const CODE = '123456';

const IN = 'connected';
const STILL_WAITING = 'still waiting';
const automatic: ConnectOptions = { automatic: true };
/** Started by the user together with others. */
const oneOfMany: ConnectOptions = { isOneOfMany: true };
/** As `trialMs`: whoever has to wait for a server that does not answer does not get on within a test. */
const FOREVER = 60_000;

let home: string;
const cleanups: (() => void)[] = [];
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown): void => void unhandled.push(reason);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** With time to spare, because other tests may keep the computer busy. */
const until = (check: () => void) => vi.waitFor(check, { timeout: 4000, interval: 5 });
/** The outcome, unless it takes so long that it must be waiting for somebody else. */
const soon = (outcome: Promise<string>): Promise<string> => Promise.race([outcome, sleep(300).then(() => STILL_WAITING)]);

beforeEach(() => {
  // Short, because a socket path is limited to about 104 characters.
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('SSH_AUTH_SOCK', undefined);
  process.on('unhandledRejection', onUnhandled);
});
afterEach(async () => {
  vi.useRealTimers();
  cleanups.splice(0).reverse().forEach((cleanup) => cleanup());
  await sleep(0);
  process.off('unhandledRejection', onUnhandled);
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
  expect(unhandled.splice(0)).toEqual([]);
});

type Method = 'password' | 'keyboard-interactive';

/** A password that has arrived at a server. */
interface Arrival {
  password: string;
  accept: () => void;
  refuse: () => void;
  ctx: AuthContext;
  client: Connection;
}
type Answer = (arrival: Arrival) => void;

const knows = (...right: string[]): Answer => ({ password, accept, refuse }) => (right.includes(password) ? accept() : refuse());
const silent: Answer = () => {};
const hangsUp: Answer = ({ client }) => client.end();
/** Gives the answer only after `release`. */
function late(answer: Answer): Answer & { release: () => void } {
  const { promise, resolve } = Promise.withResolvers<void>();
  return Object.assign((arrival: Arrival) => void promise.then(() => answer(arrival)), { release: resolve });
}
/** Like PAM: only after the code it turns out whether the password was right. The method "password" alone never works. */
const wantsCode: Answer = ({ password, ctx, accept, refuse }) => {
  if (ctx.method !== 'keyboard-interactive') return refuse();
  ctx.prompt([{ prompt: 'Verification code: ', echo: false }], ([code]) => (password === RIGHT && code === CODE ? accept() : refuse()));
};
/** The user has to confirm the login on the phone. The server says so in a text without a question. */
const wantsConfirmation = (then: Answer = silent): Answer => (arrival) => {
  if (arrival.ctx.method === 'keyboard-interactive') arrival.ctx.prompt([], 'Duo', 'Bestätige die Anmeldung.', () => then(arrival));
};
/** Last words of a server before it hangs up. ssh2 has no function for them. `header`: type of the message and what comes before the text. */
const hangsUpWith = (header: number[], text: string): Answer => ({ client }) => {
  const { _packetRW: { write }, _cipher: cipher } = (client as unknown as {
    _protocol: {
      _packetRW: { write: { allocStart: number; alloc: (size: number) => Buffer; finalize: (packet: Buffer) => Buffer } };
      _cipher: { encrypt: (packet: Buffer) => void };
    };
  })._protocol;
  const words = Buffer.from(text);
  const message = Buffer.concat([Buffer.from([...header, 0, 0, 0, words.length]), words, Buffer.alloc(4)]);
  const packet = write.alloc(message.length);
  packet.set(message, write.allocStart);
  cipher.encrypt(write.finalize(packet));
  client.end();
};
/** As a banner: that is what sshd does after it has accepted the password. */
const isBooting = hangsUpWith([53], 'Der Server startet noch.');
const tooManyTries = hangsUpWith([1, 0, 0, 0, 2], 'Too many authentication failures');

/** Every command ends at once. The script of the monitor is answered with nothing but its end. */
const doesNothing = (session: Session): void => {
  session.on('exec', (accept) => {
    const channel = accept();
    let input = '';
    channel.on('data', (chunk: Buffer) => { input += String(chunk); });
    channel.on('end', () => {
      channel.write(`\n${/wayterm-\w+/.exec(input)?.[0]} end\n`);
      channel.exit(0);
      channel.end();
    });
  });
};

/** Server that keeps the passwords it gets. `answer` can be replaced. */
async function startServer(answer: Answer = knows(RIGHT), { methods = ['password'], ...options }: { methods?: Method[] } & Parameters<typeof startSshServer>[0] = {}) {
  const server = {
    answer,
    /** In the order in which they have arrived. */
    passwords: [] as string[],
    /** How many logins have got so far that the password is next: they know the methods. */
    asked: 0,
    connections: 0,
    open: new Set<Connection>(),
  };
  const { port, dropConnections, stop } = await startSshServer({
    auth: (ctx, client) => {
      const refuse = (): void => ctx.reject(methods);
      const arrive = (password: string): void => {
        server.passwords.push(password);
        // A late answer may come after the end of the connection.
        const ifOpen = (action: () => void) => (): void => { if (server.open.has(client)) action(); };
        server.answer({ password, accept: ifOpen(() => ctx.accept()), refuse: ifOpen(refuse), ctx, client });
      };
      if (ctx.method === 'none') server.asked++;
      if (!methods.includes(ctx.method as Method)) refuse();
      else if (ctx.method === 'password') arrive(ctx.password);
      else if (ctx.method === 'keyboard-interactive') ctx.prompt([{ prompt: 'Password: ', echo: false }], ([password]) => arrive(password));
    },
    ...options,
    onClient: (client) => {
      server.connections++;
      server.open.add(client);
      client.on('close', () => server.open.delete(client));
      options.onClient?.(client);
    },
  });
  cleanups.push(stop);
  return Object.assign(server, {
    port,
    dropConnections,
    stop,
    /** With the data of the saved login. */
    host: (changes: Partial<SSHHost> = {}): SSHHost => testHost(port, { loginId: 'login', ...changes }),
  });
}
type PasswordServer = Awaited<ReturnType<typeof startServer>>;
const startServers = (count: number, ...options: Parameters<typeof startServer>): Promise<PasswordServer[]> =>
  Promise.all(Array.from({ length: count }, () => startServer(...options)));

const allPasswords = (servers: PasswordServer[]): string[] => servers.flatMap(({ passwords }) => passwords);
/** How many servers have got a password. */
const countReached = (servers: PasswordServer[]): number => servers.filter(({ passwords }) => passwords.length > 0).length;
const forget = (...servers: PasswordServer[]): void => servers.forEach(({ passwords }) => passwords.splice(0));
/** Waits until each of these servers has asked for the password once. Whoever does not send it then waits for the turn. */
const inLine = (...servers: PasswordServer[]): Promise<void> => until(() => expect(servers.map(({ asked }) => asked)).toEqual(servers.map(() => 1)));
/** Waits until each of these servers has so many open connections. */
const haveOpen = (count: number, ...servers: PasswordServer[]): Promise<void> =>
  until(() => expect(servers.map(({ open }) => open.size)).toEqual(servers.map(() => count)));

/** The app. An `attempt` ends with `IN` or with the message of the error. */
function startApp(options: Parameters<typeof testLinks>[1] = {}, savedHosts: SSHHost[] = []) {
  const onLogin = vi.fn(options.onLogin ?? (() => {}));
  const app = testLinks(() => savedHosts, { ...options, onLogin });
  cleanups.push(() => app.links.closeAll());
  const attempt = (host: SSHHost, how: ConnectOptions = {}): Promise<string> =>
    app.links.connect(host, how).then(() => IN, ({ message }: Error) => message);
  return {
    ...app,
    onLogin,
    attempt,
    /** Attempts at all these servers at once. */
    wave: (servers: PasswordServer[], how: ConnectOptions, changes?: Partial<SSHHost>): Promise<string[]> =>
      Promise.all(servers.map((server) => attempt(server.host(changes), how))),
    /** The server has got the password when this resolves, so everybody else comes after it. */
    ahead: async (server: PasswordServer, how: ConnectOptions = automatic): Promise<{ outcome: Promise<string> }> => {
      const count = server.passwords.length;
      const outcome = attempt(server.host(), how);
      await until(() => expect(server.passwords).toHaveLength(count + 1));
      return { outcome };
    },
    questions: () => app.shown.filter(({ phase }) => phase === 'question'),
  };
}
type App = ReturnType<typeof startApp>;

/** The user types this code whenever they are asked. */
const typing = (code: () => string) => ({ phase, question }: LoginDialogState): LoginReply | undefined =>
  (phase === 'question' ? { kind: 'answers', answers: question.prompts.map(code) } : undefined);

/** Two servers refuse the right password, so nobody else gets it unless the user wants it. */
async function holdBack({ attempt }: App): Promise<void> {
  for (const server of await startServers(2, knows())) expect(await attempt(server.host(), automatic)).toBe(LOGIN_REJECTED);
}
/** Whether another server still gets the right password without the user. */
const getsElsewhere = async ({ attempt }: App): Promise<string> => attempt((await startServer()).host(), automatic);

/** Cuts the connection and waits until the app has noticed it. */
const lose = (link: SshLink, server: PasswordServer): Promise<void> => new Promise((resolve) => {
  link.onLost(resolve);
  server.dropConnections();
});

/** An ssh-agent with a key that no server has seen before. Without one it accepts connections, but never answers. */
async function startAgent(isAnswering = true, confirmed?: Promise<void>): Promise<void> {
  const socketPath = path.join(home, 'agent');
  cleanups.push((await startFakeAgent(socketPath, isAnswering ? [utils.parseKey(newEd25519Key()) as ParsedKey] : null, confirmed)).stop);
  vi.stubEnv('SSH_AUTH_SOCK', socketPath);
}

describe('SharedPasswords', () => {
  const hostNamed = (name: string, changes: Partial<SSHHost> = {}): SSHHost =>
    testHost(22, { id: name, hostname: `${name}.example`, loginId: 'login', ...changes });

  interface Place {
    /** There when the turn has come. */
    report?: ReportVerdict;
    /** There if it never will. */
    error?: string;
  }

  function create() {
    vi.useFakeTimers();
    const onAccepted = vi.fn();
    const passwords = new SharedPasswords(onAccepted);
    return {
      passwords,
      onAccepted,
      isHeldBack: (host = hostNamed('irgendwer')): boolean => {
        const veto = passwords.veto(host, host.hostname);
        if (veto) expect(veto.message).toBe(LOGIN_HELD_BACK);
        return veto !== undefined;
      },
      queue: (host: SSHHost, isPatient = true): Place => {
        const place: Place = {};
        passwords.waitForTurn(host, host.hostname, isPatient ? new AbortController().signal : AbortSignal.abort())
          .then((report) => { place.report = report; }, ({ message }: Error) => { place.error = message; });
        return place;
      },
      /** A login that the user has started and that is over at once. */
      judge: async (name: string, isAccepted: boolean | undefined, isHop = false): Promise<void> =>
        (await passwords.waitForTurn(hostNamed(name), `${name}.example`, AbortSignal.abort(), isHop))(isAccepted),
    };
  }
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const settle = () => pass(0);
  const haveTurn = (...places: Place[]): boolean[] => places.map(({ report }) => report !== undefined);

  it.each<[string, Partial<SSHHost>, boolean]>([
    ['a host that uses a login with a password', {}, true],
    ['a host with data of its own', { loginId: undefined }, false],
    ['a login with a key', { authType: 'key', password: undefined, passphrase: 'geheim' }, false],
    ['a login whose password is not saved', { password: undefined }, false],
    ['the test of a key', { onlyOwnKey: true }, false],
  ])('knows whether it is responsible for %s', (_case, changes, isConcerned) => {
    expect(SharedPasswords.concerns(hostNamed('a', changes))).toBe(isConcerned);
  });

  it('lets one server at a time try a password, until one has accepted it', async () => {
    const { queue } = create();
    const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((name) => queue(hostNamed(name)));
    await settle();
    expect(haveTurn(a, b, c, d)).toEqual([true, false, false, false]);
    a.report!(undefined);
    await settle();
    expect(haveTurn(a, b, c, d)).toEqual([true, true, false, false]);
    b.report!(true);
    await settle();
    expect(haveTurn(a, b, c, d)).toEqual([true, true, true, true]);
  });

  it('lets one more go at the same time for every server that has accepted it within the last minute', async () => {
    const { queue, judge } = create();
    await judge('a', true);
    await pass(30_000);
    for (const name of ['b', 'b']) await judge(name, true);
    const line = async (...names: string[]): Promise<boolean[]> => {
      const places = names.map((name) => queue(hostNamed(name)));
      await settle();
      const turns = haveTurn(...places);
      for (const place of places) {
        place.report?.(undefined);
        await settle();
      }
      return turns;
    };
    expect(await line('c', 'd', 'e', 'f')).toEqual([true, true, true, false]);
    await pass(29_999);
    expect(await line('c', 'd', 'e', 'f')).toEqual([true, true, true, false]);
    await pass(1);
    expect(await line('c', 'd', 'e', 'f')).toEqual([true, true, false, false]);
    await pass(30_000);
    expect(await line('c', 'd', 'e', 'f')).toEqual([true, false, false, false]);
  });

  it('does not take a server on the way for a proof, however often that accepts it', async () => {
    const { queue, judge, isHeldBack } = create();
    await judge('sprung', true, true);
    const [a, b] = ['a', 'b'].map((name) => queue(hostNamed(name)));
    await settle();
    expect(haveTurn(a, b)).toEqual([true, false]);
    a.report!(false);
    await judge('sprung', true, true);
    await settle();
    b.report!(false);
    expect(isHeldBack()).toBe(true);
    await judge('sprung', true, true);
    expect(isHeldBack()).toBe(true);
    await judge('sprung', true);
    expect(isHeldBack()).toBe(false);
  });

  it('has a server that has accepted it a moment ago wait for nobody, nor anybody for that, also if it is only on the way', async () => {
    const { queue, judge, isHeldBack } = create();
    await judge('sprung', true, true);
    const [first, again, next] = ['a', 'sprung', 'b'].map((name) => queue(hostNamed(name)));
    await settle();
    expect(haveTurn(first, again, next)).toEqual([true, true, false]);
    first.report!(false);
    await settle();
    expect(haveTurn(next)).toEqual([true]);
    next.report!(false);
    expect([isHeldBack(), isHeldBack(hostNamed('sprung'))]).toEqual([true, false]);
    // By now it may have been changed there as well.
    await pass(60_000);
    expect(isHeldBack(hostNamed('sprung'))).toBe(true);
  });

  it('goes on if more servers have just accepted it than refuse it in a row', async () => {
    const { judge, isHeldBack } = create();
    for (const name of ['a', 'b', 'c']) await judge(name, true);
    for (const name of ['d', 'e', 'f']) await judge(name, false);
    expect(isHeldBack()).toBe(false);
    await judge('g', false);
    expect(isHeldBack()).toBe(true);
  });

  it('calls a password wrong only as long as it is not known to be right anywhere', async () => {
    const { passwords, judge } = create();
    const account = hostNamed('irgendwer');
    await judge('a', false);
    expect(passwords.isWrong(account)).toBe(false);
    await judge('b', false);
    expect(passwords.isWrong(account)).toBe(true);
    expect(passwords.isWrong({ ...account, password: 'andere' })).toBe(false);
    await judge('c', true);
    await pass(3_600_000);
    for (const name of ['d', 'e']) await judge(name, false);
    expect(passwords.isWrong(account)).toBe(false);
    await judge('c', false);
    expect(passwords.isWrong(account)).toBe(true);
  });

  it('waits eight seconds for a verdict, but still counts it afterwards', async () => {
    const { queue, isHeldBack } = create();
    const [a, b, c] = ['a', 'b', 'c'].map((name) => queue(hostNamed(name)));
    await pass(7999);
    expect(haveTurn(a, b, c)).toEqual([true, false, false]);
    await pass(1);
    expect(haveTurn(a, b, c)).toEqual([true, true, false]);
    a.report!(false);
    await settle();
    expect(isHeldBack()).toBe(false);
    // It is the turn of the second one by now.
    expect(haveTurn(c)).toEqual([false]);
    b.report!(false);
    await settle();
    expect(c).toEqual({ error: LOGIN_HELD_BACK });
  });

  it('holds a password back when a second server refuses it, but nobody whom the user sends', async () => {
    const { queue, judge, isHeldBack } = create();
    await judge('a', false);
    await judge('a', false);
    await judge('b', undefined);
    expect(isHeldBack()).toBe(false);
    await judge('b', false);
    expect(isHeldBack()).toBe(true);
    const [patient, sent] = [queue(hostNamed('c')), queue(hostNamed('c'), false)];
    await settle();
    expect(patient).toEqual({ error: LOGIN_HELD_BACK });
    expect(haveTurn(sent)).toEqual([true]);
  });

  it('counts a server that had accepted it before like any other', async () => {
    const { judge, isHeldBack } = create();
    await judge('a', true);
    await pass(60_000);
    await judge('a', false);
    expect(isHeldBack()).toBe(false);
    await judge('b', false);
    expect(isHeldBack()).toBe(true);
    await judge('c', true);
    expect(isHeldBack()).toBe(false);
  });

  it('tells once that a password is right after all, and only if somebody was held back', async () => {
    const { onAccepted, judge, isHeldBack } = create();
    await judge('a', false);
    await judge('b', false);
    await judge('c', true);
    expect(onAccepted).not.toHaveBeenCalled();
    for (const name of ['c', 'd']) await judge(name, false);
    expect([isHeldBack(), isHeldBack()]).toEqual([true, true]);
    await judge('e', undefined);
    expect(onAccepted).not.toHaveBeenCalled();
    await judge('e', true);
    await judge('f', true);
    expect(onAccepted).toHaveBeenCalledOnce();
  });

  it('learns from a typed password if it was right', async () => {
    const { passwords, onAccepted, judge, isHeldBack } = create();
    await judge('a', false);
    const report = passwords.observe(hostNamed('c', { loginId: undefined }), 'c.example');
    report(false);
    expect(isHeldBack()).toBe(false);
    await judge('b', false);
    expect(isHeldBack()).toBe(true);
    passwords.observe(hostNamed('c', { loginId: undefined, password: 'andere' }), 'c.example')(true);
    report(undefined);
    expect(isHeldBack()).toBe(true);
    report(true);
    expect(isHeldBack()).toBe(false);
    expect(onAccepted).toHaveBeenCalledOnce();
  });

  it('knows whether a typed password is right, whether a server has got it from a login or from the user', async () => {
    const { passwords, judge } = create();
    const typed = hostNamed('a', { loginId: undefined, password: 'getippt' });
    const start = Date.now();
    const isProven = (typedAfter: number, account = typed): boolean => passwords.isProven(account, start + typedAfter);
    for (const verdict of [undefined, false] as const) passwords.observe(typed, 'a.example')(verdict);
    expect(isProven(0)).toBe(false);
    await pass(10);
    passwords.observe(typed, 'b.example')(true);
    // The target behind a jump host may want another one, whichever of them has answered last.
    passwords.observe(typed, 'a.example')(false);
    expect([isProven(0), isProven(10)]).toEqual([true, true]);
    // Typed once more: there may be a connection already, so that no server gets it. But then one refuses it.
    expect(isProven(20)).toBe(true);
    await pass(20);
    passwords.observe(typed, 'a.example')(false);
    expect(isProven(20)).toBe(false);
    expect([isProven(0, { ...typed, username: 'root' }), isProven(0, { ...typed, password: 'andere' })]).toEqual([false, false]);
    expect(isProven(0, hostNamed('x'))).toBe(false);
    await judge('x', true, true);
    expect([isProven(0, hostNamed('x')), isProven(99, hostNamed('x'))]).toEqual([true, true]);
    await judge('x', false);
    expect(isProven(99, hostNamed('x'))).toBe(false);
  });

  it('keeps passwords and users apart, but not logins', async () => {
    const { judge, isHeldBack } = create();
    await judge('a', false);
    await judge('b', false);
    expect(isHeldBack(hostNamed('c', { loginId: 'anderer' }))).toBe(true);
    expect(isHeldBack(hostNamed('c', { username: 'root' }))).toBe(false);
    expect(isHeldBack(hostNamed('c', { password: 'andere' }))).toBe(false);
    expect(isHeldBack(hostNamed('c', { loginId: undefined }))).toBe(false);
  });

  it('does not grow with the number of logins, and leaves no timer behind', async () => {
    const { passwords, queue } = create();
    for (let round = 0; round < 300; round++) {
      // The user is one of them, so that it does not end with the first block.
      const places = ['a', 'b', 'c'].map((name, index) => queue(hostNamed(name), index > 0));
      for (const [index, place] of places.entries()) {
        await settle();
        place.report?.([true, undefined, false][(round + index) % 3]);
        place.report?.(undefined);
      }
      passwords.observe(hostNamed('d', { loginId: undefined, password: `getippt ${round}` }), 'd.example')(true);
    }
    interface Known { acceptedAt: Map<string, number>; refusedBy: Set<string>; trials: Set<symbol>; waiting: unknown[] }
    const { passwords: known } = passwords as unknown as { passwords: Map<string, Known> };
    expect(known.size).toBe(1);
    const [{ acceptedAt, refusedBy, trials, waiting }] = known.values();
    expect(new Set([...acceptedAt.keys(), ...refusedBy]).size).toBeLessThanOrEqual(3);
    expect([trials.size, waiting.length]).toEqual([0, 0]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('a wrong password', () => {
  it.each<[string, ConnectOptions, Method]>([
    ['on their own', automatic, 'password'],
    ['on their own, where it is the answer to a question', automatic, 'keyboard-interactive'],
    ['for the user', oneOfMany, 'password'],
    ['for the user, where it is the answer to a question', oneOfMany, 'keyboard-interactive'],
  ])('reaches two of ten servers that log in at once %s', async (_case, how, method) => {
    const servers = await startServers(10, knows(RIGHT), { methods: [method] });
    const { wave, shown } = startApp({ timing: { trialMs: FOREVER } });
    const outcomes = await wave(servers, how, { password: WRONG });
    expect(outcomes.sort()).toEqual([LOGIN_REJECTED, LOGIN_REJECTED, ...Array(8).fill(LOGIN_HELD_BACK)].sort());
    expect(allPasswords(servers)).toEqual([WRONG, WRONG]);
    expect(countReached(servers)).toBe(2);
    expect(shown).toEqual([]);
    await haveOpen(0, ...servers);
  });

  it('is not even on its way any more when it is held back', async () => {
    const servers = await startServers(4);
    const { wave } = startApp();
    await wave(servers, automatic, { password: WRONG });
    const connections = servers.map((server) => server.connections);
    for (const how of [automatic, oneOfMany, { ...automatic, ...oneOfMany }]) {
      const outcomes = await wave(servers, how, { password: WRONG });
      // Where it was refused an automatic attempt says that it needs the user.
      expect(outcomes.filter((outcome) => outcome !== LOGIN_HELD_BACK && outcome !== LOGIN_REQUIRED)).toEqual([]);
    }
    expect(servers.map((server) => server.connections)).toEqual(connections);
    expect(allPasswords(servers)).toEqual([WRONG, WRONG]);
  });

  it.each<[string, Answer]>([
    ['hang up because of it', tooManyTries],
    ['take long to refuse it', ({ refuse }) => void setTimeout(refuse, 60)],
  ])('is held back after two servers that %s', async (_case, answer) => {
    const app = startApp({ timing: { personMs: 30 } });
    expect(await app.wave(await startServers(2, answer), automatic)).toEqual([expect.stringContaining(LOGIN_REJECTED), expect.stringContaining(LOGIN_REJECTED)]);
    expect(await getsElsewhere(app)).toBe(LOGIN_HELD_BACK);
  });

  it('is noticed after two refusals if it was right before', async () => {
    const servers = await startServers(6);
    const { wave } = startApp({ timing: { provenMs: 20 } });
    expect(await wave(servers, automatic)).toEqual(Array(6).fill(IN));
    for (const server of servers) server.answer = knows('neu');
    forget(...servers);
    await sleep(30);
    expect((await wave(servers, automatic)).sort()).toEqual([LOGIN_REJECTED, LOGIN_REJECTED, ...Array(4).fill(LOGIN_HELD_BACK)].sort());
    expect(allPasswords(servers)).toEqual([RIGHT, RIGHT]);
    // The new one has nothing to do with it.
    expect(await wave(servers, automatic, { password: 'neu' })).toEqual(Array(6).fill(IN));
  });

  it('stops at the jump host if that has the same login', async () => {
    const jump = await startServer(knows(RIGHT), { onClient: allowForwarding });
    const targets = await startServers(3);
    const jumpHost = jump.host({ id: 'sprung', label: 'Sprung', password: WRONG });
    const { wave, attempt } = startApp({ timing: { trialMs: FOREVER } }, [jumpHost]);
    const behind = { jumpHostId: 'sprung', password: WRONG };
    const refusal = jumpHostErrorPrefix(jumpHost) + LOGIN_REJECTED;
    expect(await wave(targets, automatic, behind)).toEqual([refusal, refusal, refusal]);
    expect(jump.passwords).toEqual([WRONG]);
    expect(await attempt(targets[0].host(behind))).toBe(refusal);
    expect(allPasswords(targets)).toEqual([]);
  });

  it('counts once for two hosts with the same account', async () => {
    const [server, other] = await startServers(2);
    const { attempt } = startApp();
    const entries = [server.host({ hostname: 'localhost', password: WRONG }), server.host({ id: 'zweiter', hostname: 'LOCALHOST', password: WRONG })];
    expect(await Promise.all(entries.map((host) => attempt(host, oneOfMany)))).toEqual([LOGIN_REJECTED, LOGIN_REJECTED]);
    expect(server.passwords).toEqual([WRONG]);
    expect(await attempt(other.host({ password: WRONG }), automatic)).toBe(LOGIN_REJECTED);
  });

  it('reaches two servers at most, even if another one has accepted it long ago', async () => {
    const [former, ...servers] = await startServers(6);
    const { attempt, wave } = startApp({ timing: { provenMs: 20 } });
    expect(await attempt(former.host())).toBe(IN);
    // It is changed everywhere, and only then the others are contacted for the first time.
    for (const server of servers) server.answer = knows('neu');
    await sleep(30);
    await wave(servers, automatic);
    expect(countReached(servers)).toBeLessThanOrEqual(2);
  });

  it('reaches hardly more servers than still accept it', async () => {
    // Accounts of their own, while all others ask a directory where it was changed.
    const [local, central] = [await startServers(2), await startServers(8, knows('neu'))];
    const { attempt, wave } = startApp({ timing: { trialMs: FOREVER } });
    for (const server of local) expect(await attempt(server.host(), automatic)).toBe(IN);
    await wave(central, automatic);
    expect(countReached(central)).toBeLessThanOrEqual(3);
  });

  it('reaches two servers at most behind a jump host that still knows it', async () => {
    const jump = await startServer(knows(RIGHT), { onClient: allowForwarding });
    const servers = await startServers(6, knows('neu'));
    const { wave } = startApp({}, [jump.host({ id: 'sprung' })]);
    await wave(servers, automatic, { jumpHostId: 'sprung' });
    expect(countReached(servers)).toBeLessThanOrEqual(2);
  });

  it('reaches two servers at most, even if they take their time for every refusal', async () => {
    const servers = await startServers(4, ({ refuse }) => void setTimeout(refuse, 80), { methods: ['password', 'keyboard-interactive'] });
    const { wave } = startApp({ timing: { trialMs: 130 } });
    await wave(servers, automatic);
    expect(countReached(servers)).toBeLessThanOrEqual(2);
  });

  describe('does not get again to a server that has just refused it', () => {
    it('from other tabs that the user has opened together', async () => {
      const server = await startServer();
      const { attempt } = startApp();
      // With the right one, which the user has typed. From now on every tab logs in on its own.
      expect(await attempt(server.host({ loginId: undefined }))).toBe(IN);
      forget(server);
      await Promise.all(Array.from({ length: 4 }, () => attempt(server.host({ password: WRONG }), oneOfMany)));
      expect(server.passwords).toEqual([WRONG]);
    });

    it('from other hosts behind it', async () => {
      const jump = await startServer(knows(RIGHT), { onClient: allowForwarding });
      const targets = await startServers(4);
      const jumpHost = jump.host({ id: 'sprung', password: WRONG });
      const { attempt, wave } = startApp({}, [jumpHost]);
      expect(await attempt({ ...jumpHost, loginId: undefined, password: RIGHT })).toBe(IN);
      forget(jump);
      await wave(targets, oneOfMany, { jumpHostId: 'sprung', loginId: undefined });
      expect(jump.passwords).toEqual([WRONG]);
    });

    it('from an attempt that has waited for its turn in the meantime', async () => {
      const [stuck, server] = [await startServer(silent), await startServer(knows('neu'))];
      const { attempt, ahead } = startApp({ timing: { trialMs: 150 } });
      await ahead(stuck);
      const waiting = attempt(server.host(), automatic);
      await inLine(server);
      expect(await attempt(server.host())).toBe(LOGIN_REJECTED);
      await waiting;
      expect(server.passwords).toEqual([RIGHT]);
    });
  });
});

describe('a right password', () => {
  it.each<[string, ConnectOptions, Method]>([
    ['on their own', automatic, 'password'],
    ['for the user, where it is the answer to a question', oneOfMany, 'keyboard-interactive'],
  ])('gets to one of ten servers first, and to more at the same time with each that accepts it: %s', async (_case, how, method) => {
    let [open, most, accepted] = [0, 0, 0];
    let isCareful = true;
    const servers = await startServers(10, ({ accept }) => {
      open++;
      most = Math.max(most, open);
      isCareful &&= open <= accepted + 1;
      setTimeout(() => {
        open--;
        accepted++;
        accept();
      }, 40);
    }, { methods: [method] });
    const { wave } = startApp({ timing: { trialMs: FOREVER } });
    expect(await wave(servers, how)).toEqual(Array(10).fill(IN));
    expect(isCareful).toBe(true);
    expect(most).toBeGreaterThan(2);
    expect(allPasswords(servers)).toEqual(Array(10).fill(RIGHT));
  });

  it('gets everywhere although the first server refuses it', async () => {
    const refusal = late(knows('anderes'));
    const [odd, servers] = [await startServer(refusal), await startServers(7)];
    const { ahead, wave, attempt } = startApp({ timing: { trialMs: FOREVER } });
    const { outcome } = await ahead(odd);
    const outcomes = wave(servers, automatic);
    refusal.release();
    expect(await outcome).toBe(LOGIN_REJECTED);
    expect(await outcomes).toEqual(Array(7).fill(IN));
    // The odd one waits for the user, and nobody else has to.
    expect(await attempt(odd.host(), automatic)).toBe(LOGIN_REQUIRED);
    expect(odd.passwords).toHaveLength(1);
  });

  it('does not wait long for a slow server: nineteen others are in before that has answered', async () => {
    const answer = late(knows(RIGHT));
    const [slow, servers] = [await startServer(answer), await startServers(19)];
    const { ahead, wave } = startApp({ timing: { trialMs: 150 } });
    const { outcome } = await ahead(slow);
    const begun = Date.now();
    expect(await wave(servers, automatic)).toEqual(Array(19).fill(IN));
    expect(Date.now() - begun).toBeLessThan(2500);
    answer.release();
    expect(await outcome).toBe(IN);
  });

  it('is right for all, even if some take it only as the answer to a question', async () => {
    const onlyAsAnswer: Answer = ({ password, ctx, accept, refuse }) => (password === RIGHT && ctx.method === 'keyboard-interactive' ? accept() : refuse());
    const servers = await startServers(3, onlyAsAnswer, { methods: ['password', 'keyboard-interactive'] });
    const app = startApp({ timing: { provenMs: 1, trialMs: FOREVER } });
    for (let round = 0; round < 2; round++) expect(await app.wave(servers, automatic)).toEqual([IN, IN, IN]);
    expect(await getsElsewhere(app)).toBe(IN);
  });

  it('is tried by one server at a time again after a while', async () => {
    const answer = late(knows(RIGHT));
    const [former, next, last] = [await startServer(), await startServer(answer), await startServer()];
    const { attempt, ahead } = startApp({ timing: { provenMs: 20, trialMs: FOREVER } });
    expect(await attempt(former.host(), automatic)).toBe(IN);
    await sleep(30);
    const { outcome } = await ahead(next);
    const waiting = attempt(last.host(), automatic);
    await inLine(last);
    await sleep(50);
    expect(last.passwords).toEqual([]);
    answer.release();
    expect(await Promise.all([outcome, waiting])).toEqual([IN, IN]);
  });

  it.each([automatic, oneOfMany, {}])('does not make jump hosts and target wait for each other (%o)', async (how) => {
    const [outer, inner] = await startServers(2, knows(RIGHT), { onClient: allowForwarding });
    const targets = await startServers(3);
    const { wave } = startApp({ timing: { trialMs: FOREVER } }, [outer.host({ id: 'aussen' }), inner.host({ id: 'innen', jumpHostId: 'aussen' })]);
    expect(await wave(targets, how, { jumpHostId: 'innen' })).toEqual([IN, IN, IN]);
  });

  it('gets all hosts behind a jump host in side by side, and one that does not answer keeps none of them waiting', async () => {
    const jump = await startServer(knows(RIGHT), { onClient: allowForwarding });
    const [stuck, others, own] = [await startServer(silent), await startServers(3), await startServers(3, knows('eigen'))];
    const ownData = { jumpHostId: 'sprung', loginId: undefined, password: 'eigen' };
    const { attempt, wave } = startApp({ timing: { trialMs: FOREVER } }, [jump.host({ id: 'sprung' })]);
    void attempt(stuck.host({ jumpHostId: 'sprung' }), oneOfMany);
    await until(() => expect(stuck.passwords).toHaveLength(1));
    expect(await wave(own, oneOfMany, ownData)).toEqual([IN, IN, IN]);
    forget(jump);
    const answer = (jump.answer = late(knows(RIGHT)));
    const outcomes = wave(own, oneOfMany, ownData);
    await until(() => expect(jump.passwords).toHaveLength(3));
    answer.release();
    expect(await outcomes).toEqual([IN, IN, IN]);
    // The jump host proves nothing for those that have the login themselves.
    void wave(others, oneOfMany, { jumpHostId: 'sprung' });
    await inLine(...others);
    await sleep(30);
    expect(countReached(others)).toBe(0);
  });

  it('is not proven by a jump host with data of its own that has the same one by chance', async () => {
    const jump = await startServer(knows(RIGHT), { onClient: allowForwarding });
    const app = startApp({}, [jump.host({ id: 'sprung', loginId: undefined })]);
    await holdBack(app);
    const other = await startServer(knows('eigen'));
    // The user is let in there, over the jump host.
    expect(await app.attempt(other.host({ jumpHostId: 'sprung', loginId: undefined, password: 'eigen' }))).toBe(IN);
    expect(jump.passwords).toEqual([RIGHT]);
    expect(await getsElsewhere(app)).toBe(LOGIN_HELD_BACK);
    expect(app.onLogin).not.toHaveBeenCalledWith(true);
    // Without the jump host it is one of those that count.
    expect(await app.attempt(jump.host({ loginId: undefined }))).toBe(IN);
    expect(await getsElsewhere(app)).toBe(IN);
  });

  it('wakes those who were held back when a slow server accepts it after all', async () => {
    const answer = late(knows(RIGHT));
    const [slow, refusing, last] = [await startServer(answer), await startServers(2, knows()), await startServer()];
    const { ahead, wave, attempt, onLogin } = startApp({ timing: { trialMs: 100 } });
    const { outcome } = await ahead(slow);
    expect(await wave(refusing, automatic)).toEqual([LOGIN_REJECTED, LOGIN_REJECTED]);
    expect(await attempt(last.host(), automatic)).toBe(LOGIN_HELD_BACK);
    answer.release();
    expect(await outcome).toBe(IN);
    await until(() => expect(onLogin).toHaveBeenCalledOnce());
    expect(await attempt(last.host(), automatic)).toBe(IN);
  });

  it('gets on at once when somebody else was let in with it', async () => {
    const [stuck, server, chosen] = [await startServer(silent), ...await startServers(2)];
    const { ahead, attempt } = startApp({ timing: { trialMs: FOREVER } });
    await ahead(stuck);
    const waiting = attempt(server.host(), automatic);
    await inLine(server);
    expect(await attempt(chosen.host())).toBe(IN);
    expect(await soon(waiting)).toBe(IN);
  });

  it('gets on at once when a server has accepted it, but wants a key as well', async () => {
    await startAgent(false);
    const [first, second] = [await startServer(({ ctx }) => ctx.reject(['publickey'], true)), await startServer()];
    const { ahead, attempt } = startApp({ timing: { trialMs: FOREVER } });
    await ahead(first);
    expect(await soon(attempt(second.host(), automatic))).toBe(IN);
  });

  it('is not outdated because of a server with the same address in another network', async () => {
    const [here, there] = [await startServer(), await startServer(knows('anderes'))];
    /** Jump host in a network with only one server, whatever its address is there. */
    const startGateway = async ({ port }: PasswordServer, id: string): Promise<SSHHost> => (await startServer(knows(RIGHT), {
      onClient: (client) => client.on('tcpip', (accept) => {
        const socket = net.connect(port, '127.0.0.1', () => {
          const channel = accept();
          channel.on('error', () => {});
          socket.on('error', () => channel.end());
          socket.pipe(channel).pipe(socket);
        });
      }),
    })).host({ id, loginId: undefined });
    const app = startApp({}, [await startGateway(here, 'hier'), await startGateway(there, 'dort')]);
    const routerBehind = (jumpHostId: string) => testHost(22, { id: `router ${jumpHostId}`, hostname: '192.168.1.1', loginId: 'login', jumpHostId });
    expect(await app.attempt(routerBehind('hier'), automatic)).toBe(IN);
    expect(await app.attempt(routerBehind('dort'), automatic)).toBe(LOGIN_REJECTED);
    // One server alone may just have another password.
    expect(await getsElsewhere(app)).toBe(IN);
  });
});

describe('the user', () => {
  it('gets through at once, which wakes everybody who was held back, once', async () => {
    const [chosen, ...waiting] = await startServers(5);
    const outcomes: string[] = [];
    const app = startApp({
      onLogin: () => {
        for (const server of waiting) void app.attempt(server.host(), automatic).then((outcome) => outcomes.push(outcome));
      },
    });
    await holdBack(app);
    expect(await app.wave(waiting, automatic)).toEqual(Array(4).fill(LOGIN_HELD_BACK));
    expect(app.onLogin).not.toHaveBeenCalled();

    expect(await app.attempt(chosen.host())).toBe(IN);
    await until(() => expect(outcomes).toEqual(Array(4).fill(IN)));
    await sleep(50);
    expect(app.onLogin).toHaveBeenCalledOnce();
    expect(waiting.map(({ passwords }) => passwords)).toEqual(Array(4).fill([RIGHT]));
  });

  it('does not wait for a server that keeps all others waiting', async () => {
    const [stuck, server, chosen] = [await startServer(silent), ...await startServers(2)];
    const { ahead, attempt } = startApp({ timing: { trialMs: FOREVER } });
    await ahead(stuck);
    void attempt(server.host(), automatic);
    await inLine(server);
    expect(await attempt(chosen.host())).toBe(IN);
    // Not even where an attempt that nobody has asked for is waiting.
    expect(await attempt(server.host())).toBe(IN);
  });

  it('may try a password that is held back as often as they like, which changes nothing for the others', async () => {
    const server = await startServer(knows('neu'));
    const app = startApp();
    await holdBack(app);
    expect([await app.attempt(server.host()), await app.attempt(server.host())]).toEqual([LOGIN_REJECTED, LOGIN_REJECTED]);
    expect(await getsElsewhere(app)).toBe(LOGIN_HELD_BACK);
    await sleep(20);
    expect(app.onLogin).not.toHaveBeenCalled();
  });

  it('lifts the block with a typed password if it is the one that was held back', async () => {
    const server = await startServer(knows(RIGHT, 'neu'));
    const app = startApp();
    await holdBack(app);
    expect(await app.attempt(server.host({ loginId: undefined, password: 'neu' }))).toBe(IN);
    expect(await getsElsewhere(app)).toBe(LOGIN_HELD_BACK);
    expect(await app.attempt(server.host({ loginId: undefined }))).toBe(IN);
    expect(await getsElsewhere(app)).toBe(IN);
  });

  it('lifts it with a password that was right, even before the code is typed', async () => {
    const server = await startServer(silent, {
      auth: (ctx) => {
        if (ctx.method === 'password') ctx.reject(['keyboard-interactive'], ctx.password === RIGHT);
        else if (ctx.method === 'keyboard-interactive') ctx.prompt([{ prompt: 'Code: ', echo: false }], () => {});
        else ctx.reject(['password']);
      },
    });
    const app = startApp();
    await holdBack(app);
    void app.attempt(server.host());
    await until(() => expect(app.questions()).toHaveLength(1));
    expect(await getsElsewhere(app)).toBe(IN);
  });

  it('is asked once for ten servers with an outdated login', async () => {
    const servers = await startServers(10);
    const login: SavedLogin = { id: 'login', name: 'Alle', username: 'test', authType: 'password', hasSecret: true, createdAt: 1 };
    let hosts = servers.map((server) => server.host({ password: WRONG }));
    let open: { id: number; request: SecretRequest }[] = [];
    const requests = new SecretRequests((all) => {
      open = all;
    });
    const { links } = startApp();
    const tabs = Promise.all(hosts.map((host) => connectWithCredentials(host, (current) => links.connect(current, oneOfMany), {
      getHosts: () => hosts,
      ask: (request) => requests.ask(request),
      save: () => Promise.reject(new Error('Kein Host hat eigene Zugangsdaten bekommen.')),
      findLogin: () => login,
      saveLogin: async ({ secret }) => {
        hosts = hosts.map((host) => ({ ...host, password: secret }));
        requests.hostsChanged(hosts, login.id);
      },
    })));
    await until(() => expect(open).toHaveLength(10));
    expect(open.filter(({ request }) => request.isHeldBack)).toHaveLength(8);
    requests.answer(open[5].id, { secret: RIGHT, save: 'login' });
    expect((await tabs).filter((link) => link === null)).toEqual([]);
    expect(open).toEqual([]);
    expect(allPasswords(servers).sort()).toEqual([WRONG, WRONG, ...Array(10).fill(RIGHT)]);
  });

  it.each([automatic, oneOfMany])('gets through at once to a server for which nobody knows yet whether a key would do (%o)', async (how) => {
    const server = await startServer();
    const app = startApp();
    await holdBack(app);
    // It never says which keys it has.
    await startAgent(false);
    const patient = app.attempt(server.host(), how);
    await sleep(20);
    expect(server.connections).toBe(0);
    expect(await soon(app.attempt(server.host()))).toBe(IN);
    // An automatic one goes its own way, because it could not ask the user anything.
    if (how === oneOfMany) expect(await soon(patient)).toBe(IN);
  });

  describe('who chooses one of the servers that are waiting for their turn', () => {
    it('gets through', async () => {
      const refusal = late(knows());
      const [first, second, server] = [...await startServers(2, refusal), await startServer()];
      const { ahead, attempt } = startApp({ timing: { trialMs: FOREVER } });
      await ahead(first, oneOfMany);
      void attempt(second.host(), oneOfMany);
      await inLine(second);
      void attempt(server.host(), oneOfMany);
      await inLine(server);
      const chosen = attempt(server.host());
      await sleep(50);
      refusal.release();
      expect(await chosen).toBe(IN);
    });

    it('gets through to another one behind the same jump host', async () => {
      const [stuck, jump, targets] = [await startServer(silent), await startServer(knows(RIGHT), { onClient: allowForwarding }), await startServers(2)];
      const { ahead, attempt } = startApp({ timing: { trialMs: FOREVER } }, [jump.host({ id: 'sprung' })]);
      const [waiting, chosen] = targets.map((server) => server.host({ jumpHostId: 'sprung' }));
      await ahead(stuck, oneOfMany);
      void attempt(waiting, oneOfMany);
      await inLine(jump);
      expect(await soon(attempt(chosen))).toBe(IN);
    });

    it('gets an answer to a command at once', async () => {
      const [stuck, server] = [await startServer(silent), await startServer(knows(RIGHT), { session: doesNothing })];
      const { ahead, links } = startApp({ timing: { trialMs: FOREVER } });
      const commands = new RemoteCommands(links);
      cleanups.push(() => commands.closeAll());
      await ahead(stuck);
      commands.run(server.host(), 'true', automatic).catch(() => {});
      await inLine(server);
      expect(await soon(commands.run(server.host(), 'true').then(() => IN))).toBe(IN);
    });
  });
});

describe('a host with data of its own', () => {
  const own: Partial<SSHHost> = { loginId: undefined };

  it('is not delayed, even if its password is the same, and its refusals do not count', async () => {
    const [servers, refusing] = [await startServers(3), await startServers(3, knows())];
    const app = startApp({ timing: { trialMs: FOREVER } });
    const tab = new AbortController();
    await app.ahead(await startServer(silent), { ...automatic, signal: tab.signal });
    expect(await app.wave(servers, automatic, own)).toEqual([IN, IN, IN]);
    expect(await app.wave(refusing, automatic, own)).toEqual([LOGIN_REJECTED, LOGIN_REJECTED, LOGIN_REJECTED]);
    tab.abort();
    expect(await getsElsewhere(app)).toBe(IN);
  });

  it('gets through while the login is held back', async () => {
    const app = startApp();
    await holdBack(app);
    expect(await app.wave(await startServers(3, knows()), automatic, own)).toEqual([LOGIN_REJECTED, LOGIN_REJECTED, LOGIN_REJECTED]);
    expect(await app.wave(await startServers(3), automatic, own)).toEqual([IN, IN, IN]);
  });

  // the block as well, and all those that were held back get the wrong password at the same time.
  it('does not lift the block when it comes back by itself', async () => {
    const [server, others] = [await startServer(), await startServers(4, knows('neu'))];
    const app = startApp();
    await holdBack(app);
    expect(await app.attempt(server.host(own), automatic)).toBe(IN);
    await app.wave(others, automatic);
    expect(countReached(others)).toBe(0);
  });

  it('does not wait for the turn of another host with the same account', async () => {
    const [stuck, server] = [await startServer(silent), await startServer()];
    const { ahead, attempt } = startApp({ timing: { trialMs: FOREVER } });
    await ahead(stuck);
    void attempt(server.host(), automatic);
    await inLine(server);
    expect(await soon(attempt(server.host({ ...own, id: 'zweiter' }), automatic))).toBe(IN);
  });

  it.each([automatic, oneOfMany])('does not wait for it either if both begin at the same moment (%o)', async (how) => {
    const [stuck, server] = [await startServer(silent), await startServer()];
    const { ahead, attempt } = startApp({ timing: { trialMs: FOREVER } });
    await ahead(stuck);
    void attempt(server.host(), how);
    expect(await soon(attempt(server.host({ ...own, id: 'zweiter' }), how))).toBe(IN);
  });

  it('does not wait for a place in the dashboard until others have had their turn', async () => {
    const [servers, last] = [await startServers(6), await startServer()];
    const { ahead, links } = startApp({ timing: { trialMs: FOREVER } });
    await ahead(await startServer(silent));
    const dashboard = new ServerDashboard({
      ask: async (host, request) => {
        (await links.connect(host, request)).close();
        return {} as ServerStatus;
      },
      memory: { has: () => false, set: () => {} },
      patienceMs: 50,
    });
    cleanups.push(() => dashboard.setHosts([]));
    dashboard.setHosts([...servers.map((server) => server.host()), last.host(own)]);
    dashboard.setActive(true);
    await inLine(...servers);
    await sleep(200);
    expect(last.passwords).toEqual([RIGHT]);
  });
});

describe('what says nothing about the password', () => {
  it('is a server that is off, and it does not keep the others waiting', async () => {
    const [off, servers] = [await startServers(3), await startServers(3)];
    for (const server of off) server.stop();
    const { wave } = startApp({ timing: { trialMs: FOREVER } });
    expect(await wave([...off, ...servers], automatic)).toEqual([
      ...off.map(({ port }) => `Verbindung zu 127.0.0.1:${port} wurde abgelehnt.`), IN, IN, IN,
    ]);
  });

  it('is one that hangs before it wants the password', async () => {
    const [hanging, servers] = [await startServers(2, silent, { auth: () => {} }), await startServers(3)];
    const { wave } = startApp({ timing: { trialMs: FOREVER } });
    void wave(hanging, automatic);
    await haveOpen(1, ...hanging);
    expect(await wave(servers, automatic)).toEqual([IN, IN, IN]);
  });

  it('is one that hangs up without an answer. The next one has its turn at once', async () => {
    const answer = late(hangsUp);
    const [first, servers] = [await startServer(answer), await startServers(4)];
    const { ahead, wave } = startApp({ timing: { trialMs: FOREVER } });
    const { outcome } = await ahead(first);
    const outcomes = wave(servers, automatic);
    answer.release();
    expect(await outcomes).toEqual(Array(4).fill(IN));
    expect(await outcome).toBe(LOGIN_REQUIRED);
  });

  it('is a login that was cancelled. The next one has its turn at once', async () => {
    const servers = await startServers(3, silent);
    const app = startApp({ timing: { trialMs: FOREVER } });
    const tabs = servers.map((server) => {
      const controller = new AbortController();
      return { server, controller, outcome: app.attempt(server.host(), { ...oneOfMany, signal: controller.signal }) };
    });
    for (const count of [1, 2, 3]) {
      await until(() => expect(countReached(servers)).toBe(count));
      const { controller, outcome } = tabs.find(({ server, controller: { signal } }) => server.passwords.length > 0 && !signal.aborted)!;
      controller.abort();
      expect(await outcome).toBe(ABORT_MESSAGE);
    }
    expect(await getsElsewhere(app)).toBe(IN);
  });

  it('is a code that is missing', async () => {
    const app = startApp({ timing: { trialMs: FOREVER } });
    const servers = await startServers(3, wantsCode, { methods: ['keyboard-interactive'] });
    expect(await app.wave(servers, automatic)).toEqual(Array(3).fill(LOGIN_REQUIRED));
    expect(await getsElsewhere(app)).toBe(IN);
    expect(app.shown).toEqual([]);
  });

  it('is a wrong code', async () => {
    const app = startApp({ answers: typing(() => '000000'), timing: { trialMs: FOREVER } });
    const servers = await startServers(2, wantsCode, { methods: ['keyboard-interactive'] });
    expect(await app.wave(servers, {})).toEqual([LOGIN_REJECTED, LOGIN_REJECTED]);
    expect(app.questions()).toHaveLength(6);
    expect(await getsElsewhere(app)).toBe(IN);
  });

  it.each<[string, Parameters<typeof startServer>]>([
    ['after the password', [wantsCode, { methods: ['keyboard-interactive'] }]],
    ['together with the password', [silent, {
      auth: (ctx) => {
        if (ctx.method !== 'keyboard-interactive') ctx.reject(['keyboard-interactive']);
        else ctx.prompt([{ prompt: 'Password: ', echo: false }, { prompt: 'Code: ', echo: false }], () => {});
      },
    }]],
  ])('is a question for a code %s, so nobody waits until the user has answered it', async (_case, options) => {
    const [first, servers] = [await startServer(...options), await startServers(3)];
    const { attempt, wave, questions, links } = startApp({ timing: { trialMs: FOREVER } });
    const outcome = attempt(first.host(), oneOfMany);
    await until(() => expect(questions()).toHaveLength(1));
    expect(await wave(servers, oneOfMany)).toEqual([IN, IN, IN]);
    links.cancelLogins();
    expect(await outcome).toBe(LOGIN_CANCELLED);
  });

  it('is what a server has said about it long ago, when the user gives up looking for the code', async () => {
    const first = await startServer(silent, { auth: (ctx) => {
      if (ctx.method === 'keyboard-interactive') ctx.prompt([{ prompt: 'Code: ', echo: false }], () => {});
      else if (ctx.method === 'password') ctx.reject(['keyboard-interactive'], ctx.password === RIGHT);
      else ctx.reject(['password']);
    } });
    const app = startApp({ timing: { provenMs: 40 } });
    const outcome = app.attempt(first.host());
    await until(() => expect(app.questions()).toHaveLength(1));
    await sleep(50);
    // By now it has been changed everywhere.
    await holdBack(app);
    expect(await getsElsewhere(app)).toBe(LOGIN_HELD_BACK);
    app.links.cancelLogins();
    expect(await outcome).toBe(LOGIN_CANCELLED);
    expect(await getsElsewhere(app)).toBe(LOGIN_HELD_BACK);
    expect(app.onLogin).not.toHaveBeenCalledWith(true);
  });

  it('is that it has expired', async () => {
    const app = startApp();
    const expired: Answer = ({ ctx }) => (ctx.method === 'password' ? ctx.requestChange('Your password has expired.', () => {}) : undefined);
    await app.wave(await startServers(2, expired), automatic);
    expect(await getsElsewhere(app)).toBe(IN);
  });
});

describe('a server where a key of the ssh-agent is enough', () => {
  const wantsKey: Parameters<typeof startServer> = [silent, { auth: (ctx) => (ctx.method === 'publickey' ? ctx.accept() : ctx.reject(['publickey'])) }];

  it('waits for nobody who tries the password', async () => {
    await startAgent();
    const { wave, ahead } = startApp({ timing: { trialMs: FOREVER } });
    await ahead(await startServer(silent));
    expect(await wave(await startServers(3, ...wantsKey), automatic)).toEqual([IN, IN, IN]);
  });

  it('is tried even if nobody knows yet that the server wants no password', async () => {
    const servers = await startServers(4, ...wantsKey);
    const app = startApp();
    await holdBack(app);
    // Without a key there is no point in going there.
    expect(await app.wave(servers.slice(0, 1), automatic)).toEqual([LOGIN_HELD_BACK]);
    expect(servers[0].connections).toBe(0);
    await startAgent();
    for (const how of [automatic, oneOfMany]) expect(await app.wave(servers, how)).toEqual([IN, IN, IN, IN]);
    expect(allPasswords(servers)).toEqual([]);
  });

  it('is enough again where the password was refused before', async () => {
    await startAgent();
    const server = await startServer(knows(), { methods: ['password'], auth: (ctx) => {
      if (ctx.method === 'password') server.passwords.push(ctx.password);
      if (ctx.method === 'publickey') ctx.accept();
      else ctx.reject(['password', 'publickey']);
    } });
    const { attempt } = startApp();
    for (let round = 0; round < 3; round++) expect(await attempt(server.host(), automatic)).toBe(IN);
    // It would only be refused again.
    expect(server.passwords).toEqual([RIGHT]);
  });

  /** Wants one of both. `onKey` decides about the key. */
  async function startEither(method: Method, answer: Answer, onKey: (ctx: AuthContext) => void = (ctx) => ctx.accept()): Promise<PasswordServer> {
    const server: PasswordServer = await startServer(answer, { auth: (ctx, client) => {
      const refuse = (): void => ctx.reject([method, 'publickey']);
      if (ctx.method === 'none') server.asked++;
      if (ctx.method === 'publickey') return onKey(ctx);
      if (ctx.method !== 'password') return refuse();
      server.passwords.push(ctx.password);
      server.answer({ password: ctx.password, accept: () => ctx.accept(), refuse, ctx, client });
    } });
    return server;
  }

  /** The password is held back while the attempt at `server` waits for its turn. */
  async function holdBackMeanwhile({ ahead, attempt }: App, server: PasswordServer): Promise<{ outcome: Promise<string> }> {
    const refusal = late(knows());
    const [first, second] = await startServers(2, refusal);
    const outcomes = [(await ahead(first)).outcome];
    const outcome = attempt(server.host(), automatic);
    await inLine(server);
    outcomes.push((await ahead(second, {})).outcome);
    refusal.release();
    expect(await Promise.all(outcomes)).toEqual([LOGIN_REJECTED, LOGIN_REJECTED]);
    return { outcome };
  }

  it.each<Method>(['password', 'keyboard-interactive'])('is enough if the password is held back while it waits for its turn (%s)', async (method) => {
    await startAgent();
    const server = await startEither(method, silent);
    const { outcome } = await holdBackMeanwhile(startApp({ timing: { trialMs: FOREVER } }), server);
    expect(await outcome).toBe(IN);
    expect(server.passwords).toEqual([]);
  });

  it.each(['is let in elsewhere', 'wants just this server'])('gets the password after all if the user %s while the key is tried in vain', async (who) => {
    await startAgent();
    let refuseKey: (() => void) | undefined;
    const server = await startEither('password', knows(RIGHT), (ctx) => { refuseKey = () => ctx.reject(['password', 'publickey']); });
    const app = startApp({ timing: { trialMs: FOREVER } });
    const { outcome } = await holdBackMeanwhile(app, server);
    await until(() => expect(refuseKey).toBeDefined());
    const user = app.attempt((who === 'is let in elsewhere' ? await startServer() : server).host());
    if (who === 'is let in elsewhere') await user;
    else await sleep(100);
    refuseKey!();
    expect(await Promise.all([outcome, user])).toEqual([IN, IN]);
  });

  it.each([automatic, oneOfMany])('has told the others that it refuses the password before the agent asks the user about the key (%o)', async (how) => {
    // Like 1Password or a security key. Nobody is there to confirm.
    await startAgent(true, new Promise(() => {}));
    const servers = await Promise.all(Array.from({ length: 6 }, () => startEither('password', knows())));
    const { wave } = startApp({ timing: { trialMs: 60, automaticAnswerMs: 400, answerMs: 400 } });
    await wave(servers, how);
    expect(countReached(servers)).toBe(2);
  });

  it('is not held back together with the password', async () => {
    await startAgent();
    const server = await startServer(...wantsKey);
    const app = startApp();
    expect(await app.attempt(server.host(), automatic)).toBe(IN);
    await holdBack(app);
    expect(await app.attempt(server.host(), automatic)).toBe(IN);
  });
});

describe('a server that has accepted the password before, and fails once', () => {
  /** What becomes of the next attempts, there and at another server. */
  async function goOn(answer: Answer, loginId: string | undefined): Promise<string[]> {
    const [server, other] = await startServers(2);
    const { attempt } = startApp({ timing: { automaticAnswerMs: 200 } });
    expect(await attempt(server.host({ loginId }), automatic)).toBe(IN);
    server.answer = answer;
    expect(await attempt(server.host({ loginId }), automatic)).not.toBe(IN);
    server.answer = knows(RIGHT);
    return [await attempt(server.host({ loginId }), automatic), await attempt(other.host({ loginId }), automatic)];
  }

  it.each([
    ['because it is still booting', isBooting],
    ['because the network was gone', silent],
    ['because it was just stopped', hangsUp],
  ])('%s, comes back by itself if the host has data of its own', async (_case, answer) => {
    expect(await goOn(answer, undefined)).toEqual([IN, IN]);
  });

  // One is enough here, for this server and for all others with the same login.
  it('because it is still booting, comes back by itself if the host has a login', async () => {
    expect(await goOn(isBooting, 'login')).toEqual([IN, IN]);
  });

  it('because the network was gone, comes back by itself if the host has a login', async () => {
    expect(await goOn(silent, 'login')).toEqual([IN, IN]);
  });

  it('because it was just stopped, comes back by itself if the host has a login', async () => {
    expect(await goOn(hangsUp, 'login')).toEqual([IN, IN]);
  });
});

describe('a second factor says nothing about the password', () => {
  /** sshd offers the method "password" next to PAM unless it is switched off, although it cannot work without the code. */
  const both: Method[] = ['password', 'keyboard-interactive'];

  it('if the code is missing, and the server offers the method "password" as well', async () => {
    const app = startApp();
    expect(await app.wave(await startServers(2, wantsCode, { methods: both }), automatic)).toEqual([LOGIN_REQUIRED, LOGIN_REQUIRED]);
    expect(await getsElsewhere(app)).toBe(IN);
  });

  it('if several servers want a code, and offer the method "password" as well', async () => {
    const app = startApp();
    const outcomes = app.wave(await startServers(4, wantsCode, { methods: both }), oneOfMany);
    await until(() => expect(app.questions().length).toBeGreaterThanOrEqual(2));
    await sleep(100);
    const count = app.questions().length;
    app.links.cancelLogins();
    expect([count, ...await outcomes]).toEqual([4, ...Array(4).fill(LOGIN_CANCELLED)]);
  });

  // password before, so one is enough.
  it('if the code was wrong, and the server offers the method "password" as well', async () => {
    let code = CODE;
    const server = await startServer(wantsCode, { methods: both });
    const app = startApp({ answers: typing(() => code) });
    await lose(await app.links.connect(server.host()), server);
    code = '000000';
    expect(await app.attempt(server.host())).toBe(LOGIN_REJECTED);
    expect(await getsElsewhere(app)).toBe(IN);
  });

  it.each<[string, Answer, Method]>([
    ['and says so', wantsConfirmation(), 'keyboard-interactive'],
    ['without a word', silent, 'keyboard-interactive'],
    ['without a word after the method "password"', silent, 'password'],
  ])('if the server waits for the phone of the user, %s', async (_case, answer, method) => {
    const app = startApp({ timing: { textMs: 20, personMs: 40, automaticAnswerMs: 120 } });
    expect(await app.wave(await startServers(2, answer, { methods: [method] }), automatic)).toEqual([LOGIN_REQUIRED, LOGIN_REQUIRED]);
    expect(await getsElsewhere(app)).toBe(IN);
  });

  it('while the user looks for the phone, so nobody waits for that', async () => {
    const { ahead, attempt } = startApp({ timing: { textMs: 20, trialMs: FOREVER } });
    await ahead(await startServer(wantsConfirmation(), { methods: ['keyboard-interactive'] }), oneOfMany);
    expect(await soon(attempt((await startServer()).host(), oneOfMany))).toBe(IN);
  });

  // has accepted that before, so one is enough.
  it('if the login was denied on the phone', async () => {
    let isConfirmed = true;
    const answer = wantsConfirmation(({ accept, refuse }) => void setTimeout(() => (isConfirmed ? accept() : refuse()), 60));
    const server = await startServer(answer, { methods: ['keyboard-interactive'] });
    const app = startApp({ timing: { textMs: 10 } });
    await lose(await app.links.connect(server.host()), server);
    isConfirmed = false;
    expect(await app.attempt(server.host())).toBe(LOGIN_REJECTED);
    expect(await getsElsewhere(app)).toBe(IN);
  });

  it.each(['password', 'keyboard-interactive'])('asks for one code if two logins lead to the same account and are used at once (%s)', async (method) => {
    let connections = 0;
    // Time in which the other login can get ahead.
    const later = (client: Connection, action: () => void): void => {
      const timer = setTimeout(action, 10);
      client.once('close', () => clearTimeout(timer));
    };
    const { port, stop } = await startSshServer({
      onClient: () => { connections++; },
      auth: (ctx: AuthContext, client) => {
        const askForCode = (): void => {
          if (ctx.method === 'keyboard-interactive') ctx.prompt([{ prompt: 'Verification code: ', echo: false }], () => ctx.accept());
        };
        if (ctx.method === 'password') later(client, () => ctx.reject(['keyboard-interactive'], true));
        else if (ctx.method !== 'keyboard-interactive') later(client, () => ctx.reject([method]));
        else if (method === 'password') later(client, askForCode);
        else later(client, () => ctx.prompt([{ prompt: 'Password: ', echo: false }], () => later(client, askForCode)));
      },
    });
    cleanups.push(stop);
    const { links, shown } = testLinks();
    cleanups.push(() => links.closeAll());
    for (const loginId of ['L', 'M']) links.connect(testHost(port, { id: loginId, loginId, password: loginId }), oneOfMany).catch(() => {});
    await until(() => expect(shown).toHaveLength(1));
    await sleep(300);
    expect(shown).toHaveLength(1);
    expect(connections).toBeLessThanOrEqual(3);
  });
});

describe('whoever waits for their turn', () => {
  it('can leave at once, without the password, and nobody behind them is stuck', async () => {
    const refusal = late(knows('neu'));
    const [first, left, next] = [await startServer(refusal), ...await startServers(2)];
    const { ahead, attempt } = startApp({ timing: { trialMs: FOREVER } });
    const { outcome } = await ahead(first);
    const tab = new AbortController();
    const leaving = attempt(left.host(), { ...automatic, signal: tab.signal });
    await inLine(left);
    await sleep(20);
    const waiting = attempt(next.host(), automatic);
    await inLine(next);
    tab.abort();
    expect(await leaving).toBe(ABORT_MESSAGE);
    await haveOpen(0, left);
    refusal.release();
    expect(await Promise.all([outcome, waiting])).toEqual([LOGIN_REJECTED, IN]);
    expect(left.passwords).toEqual([]);
  });

  it('is told when the window is gone or the app ends', async () => {
    const [stuck, ofUser, others] = [await startServer(silent), await startServers(2), await startServers(2)];
    const { ahead, wave, links } = startApp({ timing: { trialMs: FOREVER } });
    const { outcome } = await ahead(stuck);
    const [first, second] = [wave(ofUser, oneOfMany), wave(others, automatic)];
    await inLine(...ofUser, ...others);
    links.cancelLogins();
    expect(await first).toEqual([LOGIN_CANCELLED, LOGIN_CANCELLED]);
    await sleep(20);
    await haveOpen(1, stuck, ...others);
    links.closeAll();
    // Whatever nobody has asked for ends without a word about it.
    expect([await outcome, ...await second]).toEqual([LOGIN_REQUIRED, LOGIN_REQUIRED, LOGIN_REQUIRED]);
    expect(allPasswords([...ofUser, ...others])).toEqual([]);
    await haveOpen(0, stuck, ...ofUser, ...others);
  });

  it('gets on in every one of several waves', async () => {
    const servers = await startServers(6);
    const { wave } = startApp({ timing: { provenMs: 10, trialMs: FOREVER } });
    for (let round = 0; round < 4; round++) {
      expect(await wave(servers, round % 2 ? automatic : oneOfMany)).toEqual(Array(6).fill(IN));
      await sleep(15);
    }
    expect(allPasswords(servers)).toEqual(Array(24).fill(RIGHT));
    for (const server of servers) server.answer = knows();
    forget(...servers);
    for (let round = 0; round < 3; round++) await wave(servers, automatic);
    expect(allPasswords(servers)).toEqual([RIGHT, RIGHT]);
  });

  it('may come again if the server has lost its patience', async () => {
    const refusal = late(knows());
    const [first, server] = [await startServer(refusal), await startServer(knows(RIGHT), { methods: ['keyboard-interactive'] })];
    const { ahead, attempt } = startApp({ timing: { trialMs: FOREVER } });
    const { outcome } = await ahead(first);
    const waiting = attempt(server.host(), automatic);
    await inLine(server);
    await sleep(100);
    for (const client of server.open) client.end();
    await waiting;
    refusal.release();
    await outcome;
    expect(server.passwords).toEqual([]);
    expect(await attempt(server.host(), automatic)).toBe(IN);
  });
});

describe('a password that is released while a key is tried', () => {
  it('is not tried over and over if the server does not offer passwords any more', async () => {
    let isHeldBack = true;
    let calls = 0;
    let failure: Error | undefined;
    const login = new SshLogin({
      host: testHost(22, { loginId: 'L' }),
      keys: { own: async () => [{ type: 'publickey', username: 'test', key: 'key' }], others: async () => [], close: () => {} } as unknown as LoginKeys,
      automatic: true,
      timing: LOGIN_TIMING,
      user: { ask: async () => [], inform: () => {}, hint: () => {} },
      // Without the limit a mistake here would never end.
      veto: () => {
        if (++calls > 1000) throw new Error('endless');
        return isHeldBack ? new Error(LOGIN_HELD_BACK) : undefined;
      },
      waitForTurn: async () => () => {},
      fail: (error) => { failure = error; },
    });
    const handlers: Record<string, (...args: unknown[]) => void> = { USERAUTH_FAILURE: () => {}, USERAUTH_INFO_REQUEST: () => {} };
    login.watch({ _protocol: { _handlers: handlers }, on: () => {} } as never);
    const next = (): Promise<string> => new Promise((resolve) => login.next(({ type }) => resolve(type)));
    expect(await next()).toBe('none');
    handlers.USERAUTH_FAILURE({}, ['publickey', 'password'], false);
    expect(await next()).toBe('publickey');
    // The key was right, but now the server wants another one, and nothing else.
    handlers.USERAUTH_FAILURE({}, ['publickey'], true);
    isHeldBack = false;
    void next();
    await until(() => expect(failure).toBeDefined());
    expect(failure!.message).not.toBe('endless');
    login.end(failure);
  });
});

describe('the services', () => {
  it('open several terminals without a wrong password for all of the servers', async () => {
    const servers = await startServers(5);
    const { links } = startApp();
    const terminals = new SSHService(links);
    cleanups.push(() => terminals.disconnectAll());
    const open = (server: PasswordServer, isOneOfMany: boolean): Promise<string> =>
      terminals.connect(`tab ${server.port}`, server.host({ password: WRONG }), 80, 24, recordingWindow().window, { isOneOfMany })
        .then(() => IN, ({ message }: Error) => message);
    const outcomes = await Promise.all(servers.map((server) => open(server, true)));
    expect(outcomes.filter((outcome) => outcome === LOGIN_HELD_BACK)).toHaveLength(3);
    expect(allPasswords(servers)).toEqual([WRONG, WRONG]);
    // The terminal that the user opens alone.
    expect(await open(servers.find(({ passwords }) => passwords.length === 0)!, false)).toBe(LOGIN_REJECTED);
  });

  it('tell that a typed password has worked long before the command is over', async () => {
    const server = await startServer(knows(RIGHT), { session: () => {} });
    const { links } = startApp();
    const commands = new RemoteCommands(links);
    const host = server.host({ loginId: undefined });
    expect(links.countLogins(host)).toBe(0);
    expect(commands.isConnected(host)).toBe(false);
    const running = commands.run(host, 'sleep 600').catch(() => {});
    await until(() => expect(links.countLogins(host)).toBe(1));
    // The next command would do without a login.
    await until(() => expect(commands.isConnected({ ...host, id: 'anderer', loginId: 'login' })).toBe(true));
    expect(commands.isConnected({ ...host, password: WRONG })).toBe(false);
    expect(links.countLogins({ ...host, password: WRONG })).toBe(0);
    // Another try with the wrong one changes nothing, one more with the right one does.
    await links.connect({ ...host, password: WRONG }).catch(() => {});
    expect([links.countLogins(host), links.countLogins({ ...host, password: WRONG })]).toEqual([1, 0]);
    await links.connect(host);
    expect(links.countLogins(host)).toBe(2);
    commands.closeAll();
    await running;
  });

  it('run a command on several servers without a wrong password for all of them', async () => {
    const servers = await startServers(5, knows(RIGHT), { session: doesNothing });
    const { links } = startApp();
    const commands = new RemoteCommands(links);
    cleanups.push(() => commands.closeAll());
    const run = (password: string): Promise<string[]> => Promise.all(servers.map((server) =>
      commands.run(server.host({ password }), 'true', oneOfMany).then(({ code }) => `Status ${code}`, ({ message }: Error) => message)));
    expect((await run(WRONG)).filter((outcome) => outcome === LOGIN_HELD_BACK)).toHaveLength(3);
    expect(allPasswords(servers)).toEqual([WRONG, WRONG]);
    expect(await run(RIGHT)).toEqual(Array(5).fill('Status 0'));
  });

  it('do not wait for the turn longer than the dashboard wants to, and ask again later', async () => {
    const refusal = late(knows());
    const [first, server] = [await startServer(refusal), await startServer(knows(RIGHT), { session: doesNothing })];
    const { ahead, links } = startApp({ timing: { trialMs: FOREVER } });
    const commands = new RemoteCommands(links);
    cleanups.push(() => commands.closeAll());
    const monitor = new ServerMonitor(commands);
    const { outcome } = await ahead(first);
    await expect(monitor.status(server.host(), { automatic: true, loginTimeoutMs: 100 })).rejects.toThrow('Der Server hat nicht rechtzeitig geantwortet.');
    expect(server.passwords).toEqual([]);
    refusal.release();
    await outcome;
    expect(await monitor.status(server.host(), { automatic: true, loginTimeoutMs: 3000 })).toMatchObject({ hostname: '127.0.0.1' });
  });

  describe('for tunnels', () => {
    /** Tunnels of saved hosts that all work at the beginning. Their ports are taken, which does not matter here. */
    async function startTunnels(servers: PasswordServer[], timing: NonNullable<Parameters<typeof testLinks>[1]>['timing'] = {}, jump?: PasswordServer) {
      let hosts = [
        ...servers.map((server) => server.host({ portForwards: [local('f', server.port, server.port)], ...(jump ? { jumpHostId: 'sprung' } : {}) })),
        ...(jump ? [jump.host({ id: 'sprung' })] : []),
      ];
      const { links } = testLinks(() => hosts, { timing: { provenMs: 1, ...timing }, onLogin: () => tunnels.retryWaiting() });
      const tunnels = new TunnelService(links, () => hosts, () => {}, { retryDelaysMs: [20], remoteRetryMs: FOREVER });
      cleanups.push(() => links.closeAll(), () => tunnels.stopAll());
      for (const host of hosts) if (host.portForwards) await tunnels.start(host);
      forget(...servers, ...(jump ? [jump] : []));
      await sleep(5);
      return {
        links,
        tunnels,
        statuses: () => tunnels.list().map(({ status }) => status),
        /** The user saves another password for the login, see `loginSaved` in main.ts. */
        changeLogin: (password: string): void => {
          hosts = hosts.map((host) => ({ ...host, password }));
          for (const { id } of hosts) tunnels.hostSaved(id);
        },
      };
    }

    it('try a changed login at once, and an outdated one not again', async () => {
      const servers = await startServers(5);
      const { tunnels, statuses, changeLogin } = await startTunnels(servers);
      for (const server of servers) {
        server.answer = knows('neu');
        server.dropConnections();
      }
      await until(() => expect(statuses().sort()).toEqual(['failed', 'failed', 'login', 'login', 'login']));
      expect(tunnels.list().filter(({ message }) => message === LOGIN_HELD_BACK)).toHaveLength(3);
      // The user has logged in somewhere, but with something else.
      tunnels.retryWaiting();
      await sleep(50);
      expect(allPasswords(servers)).toEqual([RIGHT, RIGHT]);

      forget(...servers);
      changeLogin('vertippt');
      await until(() => expect(statuses().sort()).toEqual(['failed', 'failed', 'login', 'login', 'login']));
      expect(allPasswords(servers)).toEqual(['vertippt', 'vertippt']);
      forget(...servers);
      changeLogin('neu');
      await until(() => expect(statuses()).toEqual(Array(5).fill('active')));
      expect(allPasswords(servers)).toEqual(Array(5).fill('neu'));
    });

    it('come back when the user has logged in elsewhere, with one attempt each', async () => {
      const servers = await startServers(5);
      const { links, statuses } = await startTunnels(servers);
      const [locked, others] = [servers.slice(0, 2), servers.slice(2)];
      for (const server of locked) {
        server.answer = knows();
        server.dropConnections();
      }
      await until(() => expect(statuses().slice(0, 2)).toEqual(['failed', 'failed']));
      for (const server of others) server.dropConnections();
      await until(() => expect(statuses().slice(2)).toEqual(['login', 'login', 'login']));
      await links.connect((await startServer()).host());
      await until(() => expect(statuses()).toEqual(['failed', 'failed', 'active', 'active', 'active']));
      await sleep(50);
      expect(servers.map(({ passwords }) => passwords)).toEqual(Array(5).fill([RIGHT]));
    });

    it('come back by themselves if only one of the servers has another password by now', async () => {
      const servers = await startServers(4);
      const { statuses } = await startTunnels(servers);
      servers[0].answer = knows();
      servers[0].dropConnections();
      await until(() => expect(statuses()[0]).toBe('failed'));
      for (const server of servers.slice(1)) server.dropConnections();
      await until(() => expect(servers.map(({ connections }) => connections)).toEqual([2, 2, 2, 2]));
      await until(() => expect(statuses()).toEqual(['failed', 'active', 'active', 'active']));
    });

    it.each([false, true])('do not send the old password after the login was changed (behind a jump host: %s)', async (isBehind) => {
      const [stuck, server] = await startServers(2);
      const jump = isBehind ? await startServer(knows(RIGHT), { onClient: allowForwarding }) : undefined;
      const { links, statuses, changeLogin } = await startTunnels([server], { trialMs: 300 }, jump);
      stuck.answer = silent;
      links.connect(stuck.host(), automatic).catch(() => {});
      await until(() => expect(stuck.passwords).toHaveLength(1));
      const way = [...(jump ? [jump] : []), server];
      for (const one of way) {
        one.answer = knows('neu');
        one.dropConnections();
      }
      await until(() => expect(way[0].connections).toBe(2));
      await sleep(50);
      changeLogin('neu');
      await until(() => expect(statuses()).toEqual(['active']));
      expect(way.map(({ passwords }) => passwords)).toEqual(way.map(() => ['neu']));
    });
  });
});
