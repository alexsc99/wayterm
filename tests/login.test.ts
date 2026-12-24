import fs from 'fs';
import net, { type AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Server, utils } from 'ssh2';
import type { AuthContext, Connection, KeyboardAuthContext, ParsedKey } from 'ssh2';
import { LoginDialogs } from '../electron/services/LoginDialogs';
import { plain } from '../electron/services/serverText';
import { ABORT_MESSAGE } from '../electron/services/SshConnection';
import { SshLinks, type ConnectOptions } from '../electron/services/SshLinks';
import { CONFIRM_HINT } from '../electron/services/SshLogin';
import type { LoginDialogState, LoginReply, SSHHost } from '../src/types';
import { isHostKeyError, LOGIN_CANCELLED, LOGIN_REJECTED, LOGIN_REQUIRED, PASSWORD_MISSING, splitServerText } from '../src/utils/credentials';
import { startFakeAgent } from './helpers/fakeAgent';
import { testLinks } from './helpers/links';
import { newEd25519Key, secondFactor, startSshServer, TEST_PASSWORD, testHost, trustAllHostKeys, type LoginStep } from './helpers/sshTestServer';

vi.mock('electron', () => ({}));

/** The ways a login can go well. */
const ALONE = 'connected without the user';
const WITH_USER = 'connected with the user';

const ENDED = 'Der Server hat die Verbindung während der Anmeldung beendet.';
const ENDED_WHILE_ASKING = 'Die Verbindung wurde getrennt, während Wayterm auf deine Eingabe gewartet hat. Viele Server warten höchstens zwei Minuten.';
const TOO_MANY_TRIES = 'Der Server hat die Anmeldung nach zu vielen Versuchen beendet.';
const DENIED = 'Der Server hat die Anmeldung abgelehnt.';

const CODE = '123456';
const passwordStep: LoginStep = { prompt: 'Password: ', answer: TEST_PASSWORD };
const codeStep: LoginStep = { prompt: 'Verification code: ', answer: CODE };
const parse = (key: string) => utils.parseKey(key) as ParsedKey;
const ownKey = newEd25519Key();
const keyHost: Partial<SSHHost> = { authType: 'key', password: undefined, keyPath: '~/schluessel' };

let home: string;
/** Connections to the servers of a test. */
let connections: { isOpen: boolean }[];
const cleanups: (() => void)[] = [];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  // Short, because a socket path is limited to about 104 characters.
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-'));
  fs.writeFileSync(path.join(home, 'schluessel'), ownKey);
  vi.stubEnv('HOME', home);
  vi.stubEnv('SSH_AUTH_SOCK', undefined);
  connections = [];
  confirmation = Promise.withResolvers();
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

type Auth = (ctx: AuthContext, client: Connection) => void;

async function startServer(auth: Auth): Promise<SSHHost> {
  const server = await startSshServer({
    auth,
    onClient: (client) => {
      const connection = { isOpen: true };
      connections.push(connection);
      client.on('close', () => {
        connection.isOpen = false;
      });
    },
  });
  cleanups.push(server.stop);
  return testHost(server.port);
}

async function startAgent(...keys: string[]) {
  const socketPath = path.join(home, 'agent');
  const agent = await startFakeAgent(socketPath, keys.map(parse));
  cleanups.push(agent.stop);
  vi.stubEnv('SSH_AUTH_SOCK', socketPath);
  return agent;
}

/** Server that only knows keyboard-interactive. */
const interactive = (ask: (ctx: KeyboardAuthContext, client: Connection) => void): Auth => (ctx, client) => {
  if (ctx.method === 'keyboard-interactive') ask(ctx, client);
  else ctx.reject(['keyboard-interactive']);
};
const askFor = ({ prompt }: LoginStep, ctx: KeyboardAuthContext, onAnswer: (answer: string) => void) =>
  ctx.prompt([{ prompt, echo: false }], ([answer]) => onAnswer(answer));

/** Server that puts all its questions into one request. */
const askAtOnce = (...steps: LoginStep[]): Auth => interactive((ctx) => {
  ctx.prompt(steps.map(({ prompt }) => ({ prompt, echo: false })), (answers) => {
    if (steps.every(({ answer }, index) => answers[index] === answer)) ctx.accept();
    else ctx.reject(['keyboard-interactive']);
  });
});

interface Factor {
  method: AuthContext['method'];
  check: (ctx: AuthContext, done: (isRight: boolean) => void) => void;
}
const key: Factor = {
  method: 'publickey',
  check: (ctx, done) => {
    if (ctx.method !== 'publickey' || !ctx.key.data.equals(parse(ownKey).getPublicSSH())) done(false);
    // A key is first offered without a signature; that is no attempt of its own.
    else if (!ctx.signature) ctx.accept();
    else done(parse(ownKey).verify(ctx.blob!, ctx.signature, ctx.hashAlgo) === true);
  },
};
const password: Factor = { method: 'password', check: (ctx, done) => done(ctx.method === 'password' && ctx.password === TEST_PASSWORD) };
const question = (step: LoginStep): Factor => ({
  method: 'keyboard-interactive',
  check: (ctx, done) => askFor(step, ctx as KeyboardAuthContext, (answer) => done(answer === step.answer)),
});

/** Server that wants all of these one after the other (AuthenticationMethods). */
function inTurn(factors: Factor[], attempts: string[] = []): Auth {
  const passed = new WeakMap<Connection, number>();
  return (ctx, client) => {
    const index = passed.get(client) ?? 0;
    const { method, check } = factors[index];
    if (ctx.method !== 'publickey' || ctx.signature) attempts.push(ctx.method);
    if (ctx.method !== method) return ctx.reject([method]);
    check(ctx, (isRight) => {
      if (!isRight) return ctx.reject([method]);
      if (index + 1 === factors.length) return ctx.accept();
      passed.set(client, index + 1);
      ctx.reject([factors[index + 1].method], true);
    });
  };
}

/** Sends a packet that the server of ssh2 has no function for. */
function sendPacket(client: Connection, ...parts: (number[] | string)[]): void {
  const { _packetRW: { write }, _cipher: cipher } = (client as unknown as {
    _protocol: {
      _packetRW: { write: { allocStart: number; alloc: (size: number) => Buffer; finalize: (packet: Buffer) => Buffer } };
      _cipher: { encrypt: (packet: Buffer) => void };
    };
  })._protocol;
  const payload = Buffer.concat(parts.flatMap((part) => {
    if (typeof part !== 'string') return [Buffer.from(part)];
    const size = Buffer.alloc(4);
    size.writeUInt32BE(Buffer.byteLength(part));
    return [size, Buffer.from(part)];
  }));
  const packet = write.alloc(payload.length);
  packet.set(payload, write.allocStart);
  cipher.encrypt(write.finalize(packet));
}
const sendBanner = (client: Connection, text: string) => sendPacket(client, [53], text, '');
const hangUp = (client: Connection, text: string) => {
  sendPacket(client, [1, 0, 0, 0, 2], text, '');
  client.end();
};
/** What sshd does with an account that has expired, although the login itself has worked. */
const refuseAccount = (client: Connection, text: string) => {
  sendBanner(client, text);
  client.end();
};

/** What a server waits for that happens elsewhere, usually on the phone of the user. */
let confirmation: PromiseWithResolvers<void>;
const waitForConfirmation = (ctx: AuthContext) => {
  void confirmation.promise.then(() => ctx.accept());
};
/** Some servers repeat their text until the user has confirmed, here so many times. */
const repeatText = (times: number) => (ctx: KeyboardAuthContext): void => {
  ctx.prompt([], 'Duo', 'Bestätige die Anmeldung.', () => setTimeout(() => (times > 1 ? repeatText(times - 1)(ctx) : ctx.accept()), 20));
};

const typed = (...answers: string[]): LoginReply => ({ kind: 'answers', answers });
const RETRY: LoginReply = { kind: 'retry' };
/** Plays the user: gives the next of these replies whenever a dialog needs one. */
const replies = (...script: (LoginReply | undefined)[]) => ({ phase }: LoginDialogState) => (phase === 'waiting' ? undefined : script.shift());

/** The app of a user who has not logged in anywhere yet. */
function startApp(answers?: (dialog: LoginDialogState) => LoginReply | undefined, timing?: ConstructorParameters<typeof SshLinks>[1]) {
  const { links, dialogs, shown } = testLinks(undefined, { answers, timing });
  cleanups.push(() => links.closeAll());
  const hints: string[] = [];
  const questions = () => shown.filter(({ phase }) => phase === 'question').map((dialog) => dialog.question);
  return {
    dialogs,
    shown,
    hints,
    questions,
    labels: () => questions().flatMap(({ prompts }) => prompts.map(({ label }) => label)),
    refusals: () => questions().map(({ refused }) => refused),
    dialogCount: () => new Set(shown.map(({ id }) => id)).size,
    login: (host: SSHHost, options: ConnectOptions = {}): Promise<string> =>
      links.connect(host, { onHint: (text) => hints.push(text), ...options }).then(
        ({ neededUser }) => (neededUser ? WITH_USER : ALONE),
        (error: Error) => error.message
      ),
  };
}

describe('login attempts', () => {
  it.each<{ kind: string; host: Partial<SSHHost>; neededUserBefore?: boolean; order: string[] }>([
    { kind: 'password host', host: {}, order: ['password', 'keyboard-interactive', 'own key', 'other key'] },
    { kind: 'password host that needed the user before', host: {}, neededUserBefore: true, order: ['keyboard-interactive', 'password', 'own key', 'other key'] },
    { kind: 'key host with a password', host: { authType: 'key' }, order: ['own key', 'password', 'keyboard-interactive', 'other key'] },
    { kind: 'key host without a password', host: { authType: 'key', password: undefined }, order: ['own key', 'other key', 'keyboard-interactive'] },
  ])('have a fixed order for a $kind', async ({ host, neededUserBefore, order }) => {
    await startAgent(ownKey, newEd25519Key());
    const attempts: string[] = [];
    const server = await startServer((ctx) => {
      if (ctx.method !== 'publickey') attempts.push(ctx.method);
      else attempts.push(ctx.key.data.equals(parse(ownKey).getPublicSSH()) ? 'own key' : 'other key');
      ctx.reject(['publickey', 'password', 'keyboard-interactive']);
    });
    expect(await startApp().login({ ...server, ...host, keyPath: '~/schluessel' }, { neededUserBefore })).toBe(LOGIN_REJECTED);
    expect(attempts).toEqual(['none', ...order]);
  });

  it('of a password host are not used up by the keys of the agent', async () => {
    const agent = await startAgent(newEd25519Key(), newEd25519Key());
    const { auth, attempts } = secondFactor({ steps: [passwordStep, codeStep], maxTries: 2 });
    const host = await startServer((ctx, client) => {
      if (ctx.method === 'none') ctx.reject(['publickey', 'password', 'keyboard-interactive']);
      else auth(ctx, client);
    });
    expect(await startApp(replies(typed(CODE))).login(host)).toBe(WITH_USER);
    expect(attempts).toEqual(['password', 'keyboard-interactive']);
    expect(agent.connections).toBe(0);
  });

  it('do not repeat a wrong password', async () => {
    const { auth, answers } = secondFactor({ steps: [passwordStep] });
    const host = await startServer(auth);
    const app = startApp();
    expect(await app.login({ ...host, password: 'falsch' })).toBe(LOGIN_REJECTED);
    expect(await app.login(host)).toBe(ALONE);
    expect(answers).toEqual([['falsch'], [TEST_PASSWORD]]);
    expect(app.shown).toEqual([]);
  });

  it('with a wrong password are reported as such, even if the server hesitates over the last one', async () => {
    const host = await startServer((ctx) => {
      if (ctx.method === 'keyboard-interactive') setTimeout(() => ctx.reject(['keyboard-interactive']), 100);
      else ctx.reject(['password', 'keyboard-interactive']);
    });
    expect(await startApp(undefined, { personMs: 50 }).login(host)).toBe(LOGIN_REJECTED);
  });

  it.each<[string, Partial<SSHHost>, Factor[], string[]]>([
    ['key and code', keyHost, [key, question(codeStep)], ['Verification code']],
    ['key and password', { ...keyHost, password: TEST_PASSWORD }, [key, password], []],
    ['password and code', {}, [password, question(codeStep)], ['Verification code']],
    ['code and password', {}, [question(codeStep), password], ['Verification code']],
  ])('are one per method if the server wants %s', async (_case, host, factors, labels) => {
    const attempts: string[] = [];
    const server = await startServer(inTurn(factors, attempts));
    const app = startApp(replies(typed(CODE)));
    expect(await app.login({ ...server, ...host })).toBe(labels.length > 0 ? WITH_USER : ALONE);
    expect(attempts).toEqual(['none', ...factors.map(({ method }) => method)]);
    expect(app.labels()).toEqual(labels);
  });
});

describe('login with a code', () => {
  it.each<[string, Auth]>([
    ['after the password, like PAM', secondFactor({ steps: [passwordStep, codeStep] }).auth],
    ['before the password', secondFactor({ steps: [codeStep, passwordStep] }).auth],
    ['together with the password', askAtOnce(passwordStep, codeStep)],
    ['together with the password, but first', askAtOnce(codeStep, passwordStep)],
  ])('asks for nothing else if the server wants it %s', async (_case, auth) => {
    const app = startApp(replies(typed(CODE)));
    expect(await app.login(await startServer(auth))).toBe(WITH_USER);
    expect(app.questions()).toEqual([{ serverText: '', prompts: [{ label: 'Verification code', echo: false }] }]);
    // Neither the code nor the password comes back to the window.
    expect(JSON.stringify(app.shown)).not.toMatch(new RegExp(`${CODE}|${TEST_PASSWORD}`));
  });

  it('answers one question per round with the stored password, and only for its own account', async () => {
    const { auth } = secondFactor({ steps: [{ prompt: "root@db01's password: ", answer: 'anderes' }, passwordStep, { prompt: 'Password: ', answer: 'zweites' }] });
    const app = startApp(replies(typed('anderes'), typed('zweites')));
    expect(await app.login(await startServer(auth))).toBe(WITH_USER);
    expect(app.labels()).toEqual(["root@db01's password", 'Password']);
  });

  it('gives the user three tries, and more after a new start in the same dialog', async () => {
    const { auth, attempts } = secondFactor({ steps: [codeStep] });
    const app = startApp(replies(typed('1'), typed('2'), typed('3'), RETRY, typed(CODE)));
    expect(await app.login(await startServer(auth))).toBe(WITH_USER);
    expect(app.refusals()).toEqual([undefined, 'input', 'input', undefined]);
    expect(app.shown.filter(({ phase }) => phase === 'ended')).toMatchObject([{ message: 'Der Server hat die Eingabe abgelehnt.' }]);
    expect(app.dialogCount()).toBe(1);
    expect(attempts.join()).toBe('none,keyboard-interactive,keyboard-interactive,keyboard-interactive,none,keyboard-interactive');
  });

  it('gives the user three tries for each of two codes', async () => {
    const app = startApp(replies(typed('1'), typed('2'), typed('erster'), typed('3'), typed('4'), typed('zweiter')));
    const factors = ['erster', 'zweiter'].map((answer) => question({ prompt: 'Code: ', answer }));
    expect(await app.login(await startServer(inTurn(factors)))).toBe(WITH_USER);
    expect(app.refusals()).toEqual([undefined, 'input', 'input', undefined, 'input', 'input']);
  });

  it('mentions a refusal only in the next question', async () => {
    const { auth } = secondFactor({ steps: [{ prompt: 'PIN: ', answer: '1' }, codeStep] });
    const app = startApp(replies(typed('1'), typed('falsch'), typed('1'), typed(CODE)));
    expect(await app.login(await startServer(auth))).toBe(WITH_USER);
    expect(app.refusals()).toEqual([undefined, undefined, 'input', undefined]);
  });

  it('leaves open whether the code or the stored password was wrong', async () => {
    const { auth, answers } = secondFactor({ steps: [passwordStep, codeStep] });
    const host = await startServer(auth);
    const mistyped = startApp(replies(typed('falsch'), typed(CODE)));
    expect(await mistyped.login(host)).toBe(WITH_USER);
    expect(mistyped.refusals()).toEqual([undefined, 'passwordOrInput']);

    const outdated = startApp(replies(typed(CODE), { kind: 'changePassword' }));
    expect(await outdated.login({ ...host, password: 'alt' })).toBe(LOGIN_REJECTED);
    expect(outdated.refusals()).toEqual([undefined, 'passwordOrInput']);
    expect(answers).toEqual([[TEST_PASSWORD, 'falsch'], [TEST_PASSWORD, CODE], ['alt', CODE], ['alt']]);
  });

  it('ignores a second click that arrives with the next question', async () => {
    const { auth, answers } = secondFactor({ steps: [{ prompt: 'PIN: ', answer: '1' }, codeStep] });
    const next = replies(typed('1'), typed(CODE));
    let former: LoginDialogState | undefined;
    const app = startApp((dialog) => {
      if (dialog.phase === 'question' && former) app.dialogs.answer(former.id, former.step, typed('1'));
      if (dialog.phase === 'question') former = dialog;
      return next(dialog);
    });
    expect(await app.login(await startServer(auth))).toBe(WITH_USER);
    expect(answers).toEqual([['1', CODE]]);
  });
});

describe('a password that is not stored', () => {
  it.each<[string, Partial<SSHHost>, Factor[], string, number]>([
    ['is missing before a password host is contacted', { password: undefined }, [password], PASSWORD_MISSING, 0],
    ['is missing after the key', keyHost, [key, password], PASSWORD_MISSING, 1],
    ['is missing if the server asks for it after the key', keyHost, [key, question(passwordStep)], PASSWORD_MISSING, 1],
    ['is needed because the server refuses the key', keyHost, [question(passwordStep)], LOGIN_REJECTED, 1],
  ])('%s', async (_case, host, factors, message, count) => {
    const server = await startServer(inTurn(factors));
    const app = startApp();
    expect(await app.login({ ...server, ...host })).toBe(message);
    expect(connections).toHaveLength(count);
    // The password has a dialog of its own.
    expect(app.shown).toEqual([]);
  });

  it.each<[string, Auth, string]>([
    ['as another answer', secondFactor({ steps: [codeStep, passwordStep] }).auth, 'Password'],
    ['by the method "password"', inTurn([key, question(codeStep), password]), 'Passwort'],
  ])('is asked for in the open dialog if the server wants it after a code, %s', async (_case, auth, label) => {
    const server = await startServer(auth);
    const app = startApp(replies(typed(CODE), typed(TEST_PASSWORD)));
    expect(await app.login({ ...server, ...keyHost })).toBe(WITH_USER);
    expect(app.labels()).toEqual(['Verification code', label]);
    expect(app.dialogCount()).toBe(1);
  });
});

describe('a server that waits for something else', () => {
  it('has its text shown, unless it goes on soon', async () => {
    let isWaiting = false;
    const host = await startServer(interactive((ctx) => {
      ctx.prompt([], 'Duo', 'Bestätige die Anmeldung.', () => (isWaiting ? waitForConfirmation(ctx) : setTimeout(() => ctx.accept(), 50)));
    }));
    const quick = startApp();
    expect(await quick.login(host)).toBe(ALONE);
    expect(quick.shown).toEqual([]);

    isWaiting = true;
    const app = startApp(undefined, { textMs: 50 });
    const result = app.login(host);
    await vi.waitFor(() => expect(app.shown).toMatchObject([{ phase: 'waiting', question: { serverText: 'Duo\nBestätige die Anmeldung.', prompts: [] } }]));
    confirmation.resolve();
    expect(await result).toBe(WITH_USER);
  });

  it('has its text shown once, however often it repeats it', async () => {
    const app = startApp(undefined, { textMs: 10 });
    expect(await app.login(await startServer(interactive(repeatText(5))))).toBe(WITH_USER);
    expect(app.shown).toMatchObject([{ phase: 'waiting', question: { serverText: 'Duo\nBestätige die Anmeldung.', prompts: [] } }]);
  });

  it('has the end of its texts shown if there are too many', async () => {
    const app = startApp(undefined, { textMs: 50 });
    const host = await startServer(interactive((ctx) => {
      const tell = (count: number): void => ctx.prompt([], '', `${count} ${'.'.repeat(500)}`, () => (count < 20 ? tell(count + 1) : waitForConfirmation(ctx)));
      tell(1);
    }));
    const result = app.login(host);
    await vi.waitFor(() => expect(app.shown).toHaveLength(1));
    expect(app.shown[0].question.serverText).toMatch(/^\.+\n18 \.+\n19 \.+\n20 \.+$/);
    expect(app.shown[0].question.serverText).toHaveLength(2000);
    confirmation.resolve();
    expect(await result).toBe(WITH_USER);
  });

  it.each<[string, AuthContext['method'], string, number | undefined, boolean]>([
    ['has a banner with a link shown', 'none', 'Bitte öffne https://login.example/1', 50, true],
    ['has a banner with a link shown that comes after the password', 'password', 'Bitte öffne https://login.example/1', 50, true],
    ['has no other banner shown', 'none', 'Zutritt nur für Mitarbeiter', 50, false],
    ['has no banner shown if it goes on soon', 'none', 'Regeln: https://intranet.example', undefined, false],
  ])('%s', async (_case, method, text, personMs, isShown) => {
    const host = await startServer((ctx, client) => {
      if (ctx.method !== method) return ctx.reject([method]);
      sendBanner(client, text);
      waitForConfirmation(ctx);
    });
    const app = startApp(undefined, personMs ? { personMs } : {});
    const result = app.login(host);
    if (isShown) await vi.waitFor(() => expect(app.shown).toMatchObject([{ phase: 'waiting', question: { serverText: text, prompts: [] } }]));
    else await sleep(200);
    confirmation.resolve();
    expect(await result).toBe(isShown ? WITH_USER : ALONE);
    expect(app.shown).toHaveLength(isShown ? 1 : 0);
  });

  it.each<[string, Auth, string, (string | undefined)[]]>([
    ['the password', (ctx) => (ctx.method === 'password' ? waitForConfirmation(ctx) : ctx.reject(['password'])), ALONE, []],
    ['the password as an answer', interactive((ctx) => askFor(passwordStep, ctx, () => waitForConfirmation(ctx))), WITH_USER, []],
    ['a code', interactive((ctx) => askFor(codeStep, ctx, () => waitForConfirmation(ctx))), WITH_USER, [undefined, undefined, CONFIRM_HINT]],
  ])('leads to a hint if it is silent after %s', async (_case, auth, outcome, messages) => {
    const app = startApp(replies(typed(CODE)), { personMs: 150 });
    const result = app.login(await startServer(auth));
    await vi.waitFor(() => expect(app.hints).toContain(CONFIRM_HINT));
    confirmation.resolve();
    expect(await result).toBe(outcome);
    expect(app.shown.map(({ message }) => message)).toEqual(messages);
  });

  it('does not lead to the question for another password if the user denies the login', async () => {
    let text = '';
    let isConfirmed = false;
    const push: Factor = {
      method: 'keyboard-interactive',
      check: (ctx, done) => (ctx as KeyboardAuthContext).prompt([], '', text, () => setTimeout(() => done(isConfirmed), 100)),
    };
    const host = { ...await startServer(inTurn([key, push])), ...keyHost };
    const app = startApp(({ phase }) => {
      if (phase !== 'ended') return undefined;
      isConfirmed = true;
      return RETRY;
    }, { textMs: 50, personMs: 50 });
    // Without a text there is no dialog that could stay open.
    expect(await app.login(host)).toBe(DENIED);
    text = 'Bestätige die Anmeldung.';
    expect(await app.login(host)).toBe(WITH_USER);
    expect(app.shown.filter(({ phase }) => phase === 'ended')).toMatchObject([{ message: DENIED }]);
    expect(app.dialogCount()).toBe(1);
  });
});

describe('the words of a server', () => {
  it('are cleaned and kept apart from the labels', async () => {
    const long = `${'Bitte gib '.repeat(15)}deine PIN ein:`;
    const host = await startServer(interactive((ctx) => {
      ctx.prompt([], '', 'Willkommen', () => ctx.prompt([
        { prompt: 'Noch 2 Versuche.\r\n\u202eCode\x07: ', echo: true },
        { prompt: long, echo: false },
      ], 'Firma\x1b', 'Nur für\nMitarbeiter', () => ctx.accept()));
    }));
    const app = startApp(replies(typed('a', 'b')));
    expect(await app.login(host)).toBe(WITH_USER);
    const [{ serverText, prompts }] = app.questions();
    expect(serverText).toBe(`Willkommen\nFirma\nNur für\nMitarbeiter\nNoch 2 Versuche.\n${long}`);
    expect(prompts[0]).toEqual({ label: 'Code', echo: true });
    expect(prompts[1].label).toMatch(/^Bitte gib Bitte gib .{70,85}…$/);
    expect(plain('x'.repeat(5000))).toHaveLength(2000);
  });

  it.each<[string, (ctx: KeyboardAuthContext, reject: () => void) => void]>([
    ['with the question for the password', (ctx, reject) => askFor({ ...passwordStep, prompt: 'Das Konto ist\r\nbis 12 Uhr gesperrt.\x07\r\nPassword: ' }, ctx, reject)],
    ['after it', (ctx, reject) => askFor(passwordStep, ctx, () => ctx.prompt([], '', 'Das Konto ist\nbis 12 Uhr gesperrt.\x07', reject))],
  ])('are part of the refusal if they come %s', async (_case, ask) => {
    const host = await startServer(interactive((ctx) => ask(ctx, () => ctx.reject(['keyboard-interactive']))));
    const app = startApp();
    expect(splitServerText(await app.login(host))).toEqual({ message: LOGIN_REJECTED, serverText: 'Das Konto ist bis 12 Uhr gesperrt.' });
    expect(app.shown).toEqual([]);
  });

  it('may contain sixteen questions at once, but not more', async () => {
    let count = 16;
    const host = await startServer(interactive((ctx) => ctx.prompt(Array(count).fill({ prompt: 'PIN: ' }), () => ctx.accept())));
    expect(await startApp(replies(typed(...Array(16).fill('1')))).login(host)).toBe(WITH_USER);
    count = 17;
    const app = startApp();
    expect(await app.login(host)).toBe('Der Server stellt zu viele Fragen auf einmal.');
    expect(app.shown).toEqual([]);
  });
});

describe('the end of a login', () => {
  it.each<[string, LoginReply | undefined, (client: Connection, text: string, ctx: AuthContext) => void, string, string]>([
    ['hangs up while the user looks for the code', undefined, hangUp, 'Zeit abgelaufen', ENDED_WHILE_ASKING],
    ['hangs up after an answer', typed('falsch'), hangUp, 'Zeit abgelaufen', ENDED],
    ['hangs up after too many wrong codes', typed('falsch'), hangUp, 'Too many authentication failures', TOO_MANY_TRIES],
    ['hangs up without a word', undefined, hangUp, '', ENDED_WHILE_ASKING],
    ['refuses the login before there is an answer', undefined, (_client, _text, ctx) => ctx.reject(['keyboard-interactive']), '', ENDED_WHILE_ASKING],
    ['refuses the account after the login', typed(CODE), refuseAccount, 'Das Konto ist abgelaufen.', ENDED],
  ])('leaves the dialog open for another try if the server %s', async (_case, firstReply, end, serverText, message) => {
    // The stored password is sent as well, but the dialog for it must not take over.
    const host = await startServer(interactive((ctx, client) => askFor(passwordStep, ctx, () => {
      if (connections.length > 1) return askFor(codeStep, ctx, () => ctx.accept());
      askFor(codeStep, ctx, () => end(client, serverText, ctx));
      if (!firstReply) setTimeout(() => end(client, serverText, ctx), 50);
    })));
    const app = startApp(replies(firstReply, RETRY, typed(CODE)));
    expect(await app.login(host)).toBe(WITH_USER);
    expect(app.shown.filter((dialog) => dialog.message)).toMatchObject([{ phase: 'ended', message, question: { serverText, prompts: [] } }]);
    expect(app.shown.map(({ phase }) => phase).slice(-4)).toEqual(['ended', 'waiting', 'question', 'waiting']);
    expect(app.dialogCount()).toBe(1);
    expect(connections).toHaveLength(2);
  });

  it.each([
    ['Wartungsarbeiten', hangUp, ENDED],
    // Another password may help.
    ['Too many authentication failures', hangUp, LOGIN_REJECTED],
    ['Das Konto ist abgelaufen.', refuseAccount, ENDED],
  ])('is reported with the last words of the server if there is no dialog: "%s"', async (serverText, end, message) => {
    const host = await startServer((ctx, client) => (ctx.method === 'none' ? ctx.reject(['password']) : end(client, serverText)));
    const app = startApp();
    expect(splitServerText(await app.login(host))).toEqual({ message, serverText });
    expect(app.shown).toEqual([]);
  });

  it('comes for good if the server does not react in time, however long the user has thought before', async () => {
    let askTooLate = () => {};
    const host = await startServer(interactive((ctx) => askFor(codeStep, ctx, () => {
      askTooLate = () => askFor(codeStep, ctx, () => {});
    })));
    const app = startApp(({ phase }) => {
      if (phase === 'ended') askTooLate();
      return undefined;
    }, { answerMs: 300 });
    void app.login(host);
    await vi.waitFor(() => expect(app.shown).toHaveLength(1));
    await sleep(400);
    expect(app.shown).toHaveLength(1);
    app.dialogs.answer(app.shown[0].id, app.shown[0].step, typed(CODE));
    await vi.waitFor(() => expect(app.shown.at(-1)).toMatchObject({ phase: 'ended', message: `Zeitüberschreitung bei der Anmeldung an 127.0.0.1:${host.port}.` }));
    await sleep(50);
    expect(app.shown.at(-1)).toMatchObject({ phase: 'ended' });
  });

  it('is final, even if a question is still on its way', async () => {
    const tab = new AbortController();
    const host = await startServer(interactive((ctx) => {
      if (connections.length === 1) tab.abort();
      askFor(codeStep, ctx, () => ctx.accept());
    }));
    const app = startApp(replies(typed(CODE)));
    expect(await app.login(host, { signal: tab.signal })).toBe(ABORT_MESSAGE);
    await vi.waitFor(() => expect(connections).toEqual([{ isOpen: false }]));
    expect(app.shown).toEqual([]);
    expect(await app.login(host)).toBe(WITH_USER);
  });

  it('is explained if the server wants a new password', async () => {
    const host = await startServer((ctx) => {
      if (ctx.method === 'password') ctx.requestChange('Your password has expired.', () => {});
      else ctx.reject(['password']);
    });
    expect(await startApp().login(host)).toBe('Der Server verlangt ein neues Passwort. Wayterm kann es nicht ändern.');
  });

  it.each(['question', 'waiting', 'ended'] as const)('comes when the user closes the dialog in the phase "%s"', async (phase) => {
    const host = await startServer(interactive((ctx, client) => askFor(codeStep, ctx, () => setTimeout(() => client.end(), 50))));
    const next = replies(typed(CODE));
    const app = startApp((dialog) => (dialog.phase === phase ? { kind: 'cancel' } : next(dialog)));
    expect(await app.login(host)).toBe(LOGIN_CANCELLED);
    expect(app.shown.at(-1)).toMatchObject({ phase });
    await vi.waitFor(() => expect(connections).toEqual([{ isOpen: false }]));
  });

  it.each([
    ['the first question', 0],
    ['the reason why it has failed', 1],
  ])('comes at once if there is no window for %s, and does not hold up the next one', async (_case, count) => {
    const host = await startServer(interactive((ctx, client) => {
      askFor(codeStep, ctx, () => {});
      if (count > 0) setTimeout(() => client.end(), 50);
    }));
    let shown = 0;
    const dialogs = new LoginDialogs(() => ++shown <= count);
    const links = new SshLinks({ hostKeyVerifier: trustAllHostKeys, resolveHosts: () => [], dialogs, onLogin: () => {} });
    await expect(links.connect(host)).rejects.toThrow(LOGIN_CANCELLED);
    await expect(links.connect(host)).rejects.toThrow(LOGIN_CANCELLED);
    await vi.waitFor(() => expect(connections).toEqual([{ isOpen: false }, { isOpen: false }]));
  });
});

describe('an automatic login', () => {
  it.each<[string, Auth]>([
    ['a question', secondFactor({ steps: [passwordStep, codeStep] }).auth],
    ['a text without a question', interactive((ctx) => ctx.prompt([], '', 'Bestätige die Anmeldung.', () => {}))],
    ['a text that is repeated again and again', interactive(repeatText(Infinity))],
    ['a link', (_ctx, client) => sendBanner(client, 'Bitte öffne https://login.example/1')],
    ['silence after an answer', interactive((ctx) => askFor(passwordStep, ctx, () => {}))],
    ['silence after the password', (ctx) => { if (ctx.method !== 'password') ctx.reject(['password']); }],
    ['the end of the connection after the password', (ctx, client) => { if (ctx.method === 'password') client.end(); else ctx.reject(['password']); }],
  ])('gives up at %s, shows nothing and is not repeated', async (_case, auth) => {
    const host = await startServer(auth);
    const app = startApp(replies(typed(CODE)), { textMs: 50, personMs: 100, automaticAnswerMs: 300 });
    expect(await app.login(host, { automatic: true })).toBe(LOGIN_REQUIRED);
    expect(await app.login(host, { automatic: true })).toBe(LOGIN_REQUIRED);
    expect(connections).toHaveLength(1);
    expect(app.shown).toEqual([]);
  });

  it.each<[string, (client: Connection) => void, boolean]>([
    // As sshd does while the server boots.
    ['goes on as long as the server says why nobody gets in', (client) => refuseAccount(client, 'Der Server startet noch.'), true],
    // Perhaps the password is wrong by now, and each attempt brings the account closer to being locked.
    ['goes on only once if the server hangs up without a word', (client) => client.end(), false],
    ['goes on only once if the server just says goodbye', (client) => hangUp(client, 'Auf Wiedersehen'), false],
  ])('%s', async (_case, end, isRepeated) => {
    let isBooting = false;
    const host = await startServer((ctx, client) => {
      if (ctx.method !== 'password') ctx.reject(['password']);
      else if (isBooting) end(client);
      else ctx.accept();
    });
    const app = startApp();
    expect(await app.login(host)).toBe(ALONE);
    isBooting = true;
    const results = [await app.login(host, { automatic: true }), await app.login(host, { automatic: true })];
    expect(results.map((result) => splitServerText(result).message)).toEqual([ENDED, isRepeated ? ENDED : LOGIN_REQUIRED]);
    isBooting = false;
    expect(await app.login(host, { automatic: true })).toBe(isRepeated ? ALONE : LOGIN_REQUIRED);
  });
});

describe('a handshake that fails', () => {
  it('is explained if there is no common method', async () => {
    const server = new Server({ hostKeys: [ownKey], algorithms: { kex: ['diffie-hellman-group1-sha1'] } }, (client) => void client.on('error', () => {}));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => server.close());
    expect(await startApp().login(testHost((server.address() as AddressInfo).port))).toBe(
      'Der Server und Wayterm finden kein gemeinsames Verfahren für die Verschlüsselung (key exchange algorithm).');
  });

  // The signature proves that the server owns its key. ssh2 checks it at the next message, before or after our own check of the key.
  describe.each([['at once', 0], ['later', 60]])('if somebody in the network changes the reply with the key and the next message comes %s', (_when, pause) => {
    const ED25519 = 'ssh-ed25519', ECDSA = 'ecdsa-sha2-nistp256';
    it.each<[string, string, (reply: Buffer, signature: number) => void, string?]>([
      ['another type of signature', ED25519, (reply, signature) => reply.write('\x1b[2JFalsch!', signature), 'Falsch!'],
      ['another signature', ED25519, (reply, signature) => { reply[signature + ED25519.length + 4] ^= 1; }],
      ['half a signature', ED25519, (reply, signature) => reply.writeUInt32BE(1e6, signature - 4)],
      ['an unreadable signature', ECDSA, (reply, signature) => reply.writeUInt32BE(1e6, signature + ECDSA.length + 4)],
      ['another type of key', ED25519, (reply) => reply.write('ssh-ed44444', reply.indexOf(ED25519))],
    ])('refuses %s and does not try again', async (_forgery, keyType, forge, serverText) => {
      const hostKey = keyType === ECDSA ? utils.generateKeyPairSync('ecdsa', { bits: 256 }).private : ownKey;
      const { port, stop } = await startSshServer({ hostKeys: [hostKey], auth: (ctx) => ctx.accept() });
      cleanups.push(stop);
      const attacker = net.createServer((victim) => {
        const server = net.connect(port, '127.0.0.1');
        victim.on('error', () => {}).pipe(server).on('error', () => {});
        let waiting: Buffer[] = [];
        server.on('data', (data) => {
          waiting.push(data);
          if (waiting.length > 1) return;
          setTimeout(() => {
            const all = Buffer.concat(waiting);
            waiting = [];
            // The reply with the key of the server names its type twice, at last for the signature.
            const signature = all.lastIndexOf(keyType);
            if (signature === all.indexOf(keyType)) return void victim.write(all);
            // Whatever else the server sends must not overtake the second part.
            server.pause();
            const end = 4 + all.readUInt32BE(0);
            forge(all, signature);
            victim.write(all.subarray(0, pause ? end : undefined));
            if (pause) setTimeout(() => victim.write(all.subarray(end)), pause);
          }, 30);
        });
      });
      await new Promise<void>((resolve) => attacker.listen(0, '127.0.0.1', resolve));
      cleanups.push(() => attacker.close());
      const error = await startApp().login(testHost((attacker.address() as AddressInfo).port));
      expect(splitServerText(error)).toEqual({
        message: 'Die Gegenstelle konnte nicht beweisen, dass ihr der Host-Schlüssel gehört. Die Verbindung wurde aus Sicherheitsgründen abgelehnt.',
        serverText,
      });
      expect(isHostKeyError(error)).toBe(true);
    });
  });
});
