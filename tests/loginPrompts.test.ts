import fs from 'fs';
import os from 'os';
import path from 'path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { utils } from 'ssh2';
import type { ParsedKey } from 'ssh2';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { HostStore, type ImportedLogin } from '../electron/services/HostStore';
import { SharedPasswords } from '../electron/services/SharedPasswords';
import { resolveJumpChain } from '../electron/services/SshConnection';
import type { SshLinks } from '../electron/services/SshLinks';
import { TunnelService } from '../electron/services/TunnelService';
import { CredentialPromptModal } from '../src/components/CredentialPromptModal';
import { useLoginDialogs, type WithCredentials } from '../src/hooks/useLoginDialogs';
import type { LoginChange, LoginEdit, LoginSecret, SavedLogin, SSHHost, TunnelState } from '../src/types';
import type { HostCommandRequest, HostCommandResult } from '../src/types/hostCommand';
import {
  connectWithCredentials, jumpHostErrorPrefix, LOGIN_REJECTED, PASSPHRASE_NEEDED, PASSWORD_MISSING, hostOfTab, hostToRetry, loginChain, needsSharedLogin, withCurrentLogin, withJumpSecrets,
  type SecretAnswer, type SecretKind, type SecretRequest,
} from '../src/utils/credentials';
import { executeOnHost, HostCommandRun, MAX_PARALLEL } from '../src/utils/hostCommandRun';
import { hostWithKey, keyTestHost, testKeyLogin } from '../src/utils/keyDeployment';
import { pickDialog, SecretRequests } from '../src/utils/loginDialogs';
import { savedVersion } from '../src/utils/savedHost';
import { startFakeAgent } from './helpers/fakeAgent';
import { freePort, local, startEcho, startForwardServer } from './helpers/forwards';
import { testLinks } from './helpers/links';
import { newEd25519Key, testHost } from './helpers/sshTestServer';

const fake = vi.hoisted(() => ({ dir: '', isReadable: true }));
vi.mock('electron', () => ({
  app: { getPath: () => fake.dir },
  dialog: {},
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'keychain',
    encryptString: (text: string) => Buffer.from([...text].reverse().join('')),
    decryptString: (data: Buffer) => {
      if (!fake.isReadable) throw new Error('von einem anderen Rechner');
      return [...data.toString()].reverse().join('');
    },
  },
}));
delete process.env.SSH_AUTH_SOCK;

beforeEach(() => {
  fake.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayterm-prompts-'));
  fake.isReadable = true;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(fake.dir, { recursive: true, force: true });
});

const LOGIN: ImportedLogin = { id: 'L', name: 'Web', username: 'anna', authType: 'password', secret: 'alt', createdAt: 1 };
const MAIL_LOGIN: ImportedLogin = { ...LOGIN, id: 'M', name: 'Mail', secret: 'mail' };
const KEY_LOGIN: ImportedLogin = { id: 'K', name: 'Key', username: 'anna', authType: 'key', keyPath: '/keys/a', createdAt: 1 };
const LOCKED_LOGIN: ImportedLogin = { ...KEY_LOGIN, keyPath: '/keys/locked' };
/** The other keys have no passphrase. */
const PASSPHRASES: Readonly<Record<string, string>> = { '/keys/locked': 'satz', '/keys/other': 'anderer Satz' };

/** Host with data of its own. */
const own = (id: string, changes: Partial<SSHHost> = {}): SSHHost =>
  ({ id, label: id, hostname: `${id}.test`, port: 22, username: 'anna', authType: 'password', createdAt: 1, ...changes });
const using = (loginId: string, id: string, changes: Partial<SSHHost> = {}): SSHHost => own(id, { loginId, ...changes });

const later = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
/** Long enough for everything that waits for nothing but promises and `later`. */
const settle = async (): Promise<void> => {
  for (let round = 0; round < 200; round++) await later();
};

/** For real servers, on slow machines as well. */
const soon = <T>(check: () => T): Promise<T> => vi.waitFor(check, { timeout: 5000 });

/** The real dialog as text: what it says and offers, and what is chosen if the user only presses Return. */
function readDialog(request: SecretRequest, isLoginWrong = request.isLoginWrong): { text: string; places: string[]; chosen: SecretAnswer['save'] } {
  const html = renderToStaticMarkup(createElement(CredentialPromptModal, { request, isLoginWrong, onAnswer: () => {} }));
  const plain = (part: string): string => part.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  const choices = [...html.matchAll(/<label[^>]*><input type="(radio|checkbox)"([^>]*)>(.*?)<\/label>/g)]
    // Without the note that the chosen place has.
    .map(([, type, attributes, label]) => ({ type, isChecked: attributes.includes('checked'), label: plain(label.replace(/<span class="block.*?<\/span>/, '')) }));
  const checked = choices.find(({ isChecked }) => isChecked);
  const chosen = checked !== undefined && checked.label !== 'Nicht speichern' &&
    (checked.type === 'checkbox' || checked.label.startsWith('Nur für diesen Host') || 'login');
  return { text: plain(html), places: choices.map(({ label }) => label), chosen };
}

interface FakeServer {
  password?: string;
  /** Path of the key it knows. */
  key?: string;
  /** It wants the password in addition to the key. */
  wantsBoth?: boolean;
}

interface Tab {
  /** How the connection has ended: `connected`, `given up` or the error. */
  end: string;
  /** With everything that has worked. */
  readonly host: SSHHost;
  close: () => void;
}

/**
 * What App.tsx, useLoginDialogs.tsx and main.ts do with hosts and logins, with the same names and around the real store.
 * Only the servers are fake: `anna@web` is that user at web.test. They note who has got which secret.
 */
class TestApp {
  readonly store = new HostStore();
  hosts: SSHHost[];
  logins: SavedLogin[];
  /** What lets in, by account. A plain text is a password. */
  readonly servers: Record<string, string | FakeServer>;
  /** They hear of everything that is saved. */
  tunnels?: Pick<TunnelService, 'hostSaved'>;
  /** What main.ts asks about a password. */
  main: Pick<SshLinks, 'isPasswordProven' | 'isWrongPassword'> = {
    isPasswordProven: (account, time) => this.guard.isProven(account, time), isWrongPassword: (account) => this.guard.isWrong(account),
  };
  /** Whether commands have a connection that was made with just these secrets. */
  isConnected: (host: SSHHost) => boolean = () => false;
  readonly toasts: string[] = [];
  /** Every secret that a server has got, in order. */
  readonly sent: string[] = [];
  /** Every question that was opened, in order. */
  readonly asked: string[] = [];
  private readonly tabs = new Map<number, SSHHost>();
  private readonly connected = new Set<number>();
  private questions: { id: number; request: SecretRequest }[] = [];
  private shownKey?: string;
  private readonly requests = new SecretRequests((open) => { this.questions = open; });
  private readonly guard = new SharedPasswords(() => setImmediate(() => this.requests.loginReleased()));
  private readonly pauses = new Map<string, Promise<void>>();
  private readonly loginCounts = new Map<string, number>();
  private readonly loginListeners = new Set<() => void>();

  constructor({ hosts, logins = [], servers }: { hosts: SSHHost[]; logins?: ImportedLogin[]; servers: TestApp['servers'] }) {
    this.store.importAll(logins, hosts);
    this.hosts = this.store.getHosts();
    this.logins = this.store.getLogins();
    this.servers = servers;
  }

  // ── App.tsx ────────────────────────────────────────────────────────────

  readonly save = vi.fn(async (host: SSHHost): Promise<boolean> => {
    await later();
    try {
      const hosts = this.store.saveHost(structuredClone(host));
      this.tunnels?.hostSaved(host.id);
      this.updateHosts(hosts);
      return true;
    } catch (error) {
      this.toasts.push(`Host konnte nicht gespeichert werden: ${(error as Error).message}`);
      return false;
    }
  });

  readonly saveLogin = vi.fn(async ({ typedAt, ...secret }: LoginSecret & { typedAt: number }): Promise<void> => {
    try {
      const { id, username, authType, secret: password } = secret;
      const isProven = authType !== 'password' || this.main.isPasswordProven({ username, password }, typedAt);
      if (!isProven) this.toasts.push('Das Passwort wurde nicht gespeichert.');
      await this.changeLogins(
        () => (isProven ? this.store.saveLoginSecret(secret) : { logins: this.store.getLogins(), hosts: this.store.getHosts() }), isProven ? id : undefined,
      );
    } catch (error) {
      this.toasts.push(`Zugangsdaten konnten nicht gespeichert werden: ${(error as Error).message}`);
    }
  });

  updateHosts(updated: SSHHost[], provenLoginId?: string): void {
    // Electron hands over copies.
    this.hosts = structuredClone(updated);
    for (const [id, host] of this.tabs) this.tabs.set(id, hostOfTab(host, this.hosts, this.connected.has(id)));
    this.requests.hostsChanged(this.hosts, provenLoginId);
  }

  private async changeLogins(change: () => LoginChange & { affected?: string[] }, provenLoginId?: string): Promise<void> {
    await later();
    const result = change();
    for (const id of result.affected ?? []) this.tunnels?.hostSaved(id);
    this.logins = structuredClone(result.logins);
    this.updateHosts(result.hosts, provenLoginId);
  }

  readonly withCredentials: WithCredentials = (target, connect, signal) => connectWithCredentials(target, connect, {
    getHosts: () => this.hosts,
    ask: (request) => {
      const answer = this.requests.ask(request, signal);
      const { host, kind, isHeldBack, rejected } = request;
      this.asked.push(`${host.username}@${host.id} ${kind} ${isHeldBack ? 'held back' : rejected ? 'refused' : 'missing'}`);
      return answer;
    },
    save: this.save,
    findLogin: (id) => this.logins.find((login) => login.id === id),
    saveLogin: this.saveLogin,
    isLoginWrong: async (id) => {
      const { username, secret } = this.store.getLoginsWithSecrets().find((login) => login.id === id) ?? {};
      return username !== undefined && this.main.isWrongPassword({ username, password: secret });
    },
    hold: (id) => this.requests.hold(id),
    getLoginProof: async (host) => ({ count: this.loginCounts.get(this.secretsFor(host)) ?? 0, isConnected: this.isConnected(host) }),
    onLogin: (listener) => {
      this.loginListeners.add(listener);
      return () => this.loginListeners.delete(listener);
    },
  });

  private secretsFor(target: SSHHost): string {
    return JSON.stringify(loginChain(target, this.hosts).map(({ id, password, passphrase }) => [id, password, passphrase]));
  }

  /** Like `connectTab`. `isOneOfMany`: opened together with others. */
  async openTab(target: SSHHost | string, isOneOfMany = false): Promise<Tab> {
    const host = typeof target === 'string' ? this.host(target) : target;
    const id = this.tabs.size;
    const { tabs } = this;
    tabs.set(id, host);
    const controller = new AbortController();
    const { signal } = controller;
    const tab: Tab = { end: 'open', close: () => controller.abort(), get host() { return tabs.get(id)!; } };
    this.withCredentials(host, async (current) => {
      if (signal.aborted) return null;
      await this.logIn(current, isOneOfMany);
      if (signal.aborted) return null;
      this.connected.add(id);
      tabs.set(id, hostOfTab(current, this.hosts, true));
      return true;
    }, signal).then(
      (isConnected) => { tab.end = isConnected ? 'connected' : 'given up'; },
      ({ message }: Error) => { tab.end = message; },
    );
    await settle();
    return tab;
  }

  openTogether(ids: string[]): Promise<Tab[]> {
    return Promise.all(ids.map((id) => this.openTab(id, true)));
  }

  // ── The user ───────────────────────────────────────────────────────────

  host(id: string): SSHHost {
    return this.hosts.find((host) => host.id === id)!;
  }

  /** What is on the disk. */
  secretOf(loginId: string): string | undefined {
    return new HostStore().getLoginsWithSecrets().find(({ id }) => id === loginId)?.secret;
  }

  editHost(id: string, changes: Partial<SSHHost>): void {
    const hosts = this.store.saveHost({ ...this.host(id), ...changes });
    this.tunnels?.hostSaved(id);
    this.updateHosts(hosts);
  }

  editLogin(id: string, changes: Partial<LoginEdit>): Promise<void> {
    const { name, username, authType, keyPath, isDefault } = this.logins.find((login) => login.id === id)!;
    return this.changeLogins(() => this.store.saveLogin({ id, name, username, authType, keyPath, isDefault, ...changes }));
  }

  deleteLogin(id: string): Promise<void> {
    return this.changeLogins(() => this.store.deleteLogin(id));
  }

  /** Hosts whose questions are open, in the order in which they have come. */
  openQuestions(): string[] {
    return this.questions.map(({ request }) => request.host.id);
  }

  /** The question in front, as `useLoginDialogs` shows it. */
  shown() {
    const question = pickDialog(this.shownKey, this.questions.map((other) => ({ ...other, key: String(other.id), needsAnswer: true })));
    this.shownKey = question?.key;
    if (!question) return undefined;
    const { id, request } = question;
    const isLoginWrong = this.questions.some((other) => other.request.isLoginWrong && other.request.login?.id === request.login?.id);
    return { id, request, host: request.host.id, ...readDialog(request, isLoginWrong) };
  }

  /** Null: the user closes the question. Without `save` they leave the choice as it is. */
  async answer(secret: string | null, save?: SecretAnswer['save']): Promise<void> {
    const { id, chosen } = this.shown()!;
    this.requests.answer(id, secret === null ? null : { secret, save: save ?? chosen });
    await settle();
  }

  // ── The main process and the servers ───────────────────────────────────

  /** Like `SshLinks`: the way comes from the saved hosts, and every hop has to let us in. */
  async logIn(target: SSHHost, isOneOfMany = false): Promise<void> {
    const hops = resolveJumpChain(target, this.hosts).map((hop) => (hop === target ? hop : withJumpSecrets(hop, target)));
    const fail = (hop: SSHHost, message: string): never => {
      throw new Error(hop === target ? message : jumpHostErrorPrefix(hop) + message);
    };
    const missing = hops.find(({ authType, password }) => authType === 'password' && !password);
    if (missing) fail(missing, PASSWORD_MISSING);
    const attempt = (hop: SSHHost, action: () => Promise<void>): Promise<void> => action().catch((error: Error) => fail(hop, error.message));
    if (isOneOfMany) {
      for (const hop of [...hops].reverse()) {
        await attempt(hop, async () => {
          const veto = this.guard.veto(hop, hop.hostname);
          if (veto) throw veto;
        });
      }
    }
    for (const hop of hops) await attempt(hop, () => this.enter(hop, isOneOfMany));
    const secrets = this.secretsFor(target);
    this.loginCounts.set(secrets, (this.loginCounts.get(secrets) ?? 0) + 1);
    setImmediate(() => this.loginListeners.forEach((listener) => listener()));
  }

  /** The server does not answer until the returned function is called. */
  pause(account: string): () => Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.pauses.set(account, promise);
    return () => {
      this.pauses.delete(account);
      resolve();
      return settle();
    };
  }

  private async enter(hop: SSHHost, isPatient: boolean): Promise<void> {
    const account = `${hop.username}@${hop.hostname.replace('.test', '')}`;
    const known = this.servers[account];
    const server: FakeServer = typeof known === 'string' ? { password: known } : known ?? {};
    const send = async (secret: string): Promise<void> => {
      this.sent.push(`${account} ${secret}`);
      await later();
      await this.pauses.get(account);
    };
    if (hop.authType === 'key') {
      const passphrase = PASSPHRASES[hop.keyPath!];
      if (passphrase && hop.passphrase !== passphrase) throw new Error(PASSPHRASE_NEEDED);
      await send(hop.keyPath!);
      const isKeyRight = server.key === hop.keyPath;
      if (isKeyRight && !server.wantsBoth) return;
      if (!hop.password) throw new Error(isKeyRight ? PASSWORD_MISSING : LOGIN_REJECTED);
    }
    const report = SharedPasswords.concerns(hop)
      ? await this.guard.waitForTurn(hop, hop.hostname, isPatient ? new AbortController().signal : AbortSignal.abort())
      : this.guard.observe(hop, hop.hostname);
    await send(hop.password!);
    const isRight = hop.password === server.password;
    report(isRight);
    if (!isRight) throw new Error(LOGIN_REJECTED);
  }
}

const ends = (tabs: Tab[]): string[] => tabs.map(({ end }) => end);

describe('the dialog', () => {
  const password: SavedLogin = { id: 'L', name: 'Web', username: 'anna', authType: 'password', hasSecret: true, createdAt: 1 };
  const key: SavedLogin = { ...password, id: 'K', name: 'Key', authType: 'key', keyPath: '/keys/a' };
  /** About a host that carries the data of its login. */
  const request = ({ login, ...changes }: Partial<SecretRequest>): SecretRequest => {
    const host = own('web', login && { loginId: login.id, authType: login.authType, keyPath: login.keyPath });
    return { host, target: host, kind: 'password', rejected: true, login, loginHostCount: 3, ...changes };
  };

  it.each<[string, Partial<SecretRequest>, boolean, SecretAnswer['save']]>([
    ['saves for a host with data of its own', {}, false, true],
    ['saves in a login that has no password yet', { login: { ...password, hasSecret: false }, rejected: false }, false, 'login'],
    ['saves in a key login that has no passphrase yet', { login: { ...key, hasSecret: false }, kind: 'passphrase' }, false, 'login'],
    ['does not replace the password of a login, because it may only be wrong here', { login: password }, false, false],
    ['does not replace the passphrase of a key login', { login: key, kind: 'passphrase' }, false, false],
    ['replaces a password that is wrong everywhere', { login: password, isHeldBack: true }, true, 'login'],
    ['does not replace a password that some servers have refused, but others accept', { login: password, isHeldBack: true }, false, false],
    ['keeps a password out of a key login', { login: { ...key, hasSecret: false } }, true, false],
  ])('by default %s', (_name, changes, isLoginWrong, expected) => {
    expect(readDialog(request(changes), isLoginWrong).chosen).toBe(expected);
  });

  it.each<[SecretAnswer['save']]>([['login'], [true], [false]])('keeps the choice %s after a typing error, although other servers have refused the password as well', async (save) => {
    const app = new TestApp({
      logins: [LOGIN], hosts: ['web', 'a', 'b'].map((id) => using('L', id)), servers: { 'anna@web': 'neu', 'anna@a': 'x', 'anna@b': 'y' },
    });
    await app.openTogether(['web', 'a', 'b']);
    const { host } = app.shown()!;
    expect(app.shown()?.chosen).toBe('login');
    await app.answer('vertippt', save);
    expect(app.shown()).toMatchObject({ host, chosen: save });
  });

  it('keeps an unticked box as well', async () => {
    const app = new TestApp({ hosts: [own('web')], servers: { 'anna@web': 'neu' } });
    await app.openTab('web');
    await app.answer('vertippt', false);
    expect(app.shown()?.chosen).toBe(false);
  });

  it('offers only places that can take the secret', () => {
    expect(readDialog(request({ login: password })).places).toEqual(['Für alle 3 Hosts mit „Web“', 'Nur für diesen Host', 'Nicht speichern']);
    expect(readDialog(request({ login: password, loginHostCount: 1 })).places[0]).toBe('In den Zugangsdaten „Web“');
    expect(readDialog(request({ login: key })).places).toEqual(['Nur für diesen Host', 'Nicht speichern']);
    expect(readDialog(request({})).places).toEqual(['Passwort nach erfolgreicher Anmeldung für diesen Host speichern']);
  });

  it('says why a password was not even tried', () => {
    expect(readDialog(request({ login: password, isHeldBack: true })).text).toContain('Andere Server haben das Passwort der Zugangsdaten „Web“ abgelehnt.');
  });

  it('saves in a login whose password cannot be read', async () => {
    const app = new TestApp({ logins: [LOGIN], hosts: [using('L', 'web')], servers: { 'anna@web': 'alt' } });
    fake.isReadable = false;
    app.logins = app.store.getLogins();
    app.updateHosts(app.store.getHosts());
    await app.openTab('web');
    expect(app.asked).toEqual(['anna@web password missing']);
    expect(app.shown()?.chosen).toBe('login');
  });

  it.each([
    ['of its own', { hosts: [own('web', { authType: 'key', keyPath: '/keys/locked' })] }],
    ['of a login', { logins: [LOCKED_LOGIN], hosts: [using('K', 'web')] }],
  ])('does not take a right passphrase for a refused password if the server does not know the key (key %s)', async (_whose, data) => {
    const app = new TestApp({ ...data, servers: { 'anna@web': 'gut' } });
    await app.openTab('web');
    await app.answer('satz');
    expect(app.shown()?.request.kind).toBe('password');
    expect(app.shown()?.text).toContain('Der Server hat den SSH-Schlüssel abgelehnt.');
    await app.answer('falsch');
    expect(app.shown()?.text).toContain('Der Server hat auch das eingegebene Passwort abgelehnt.');
  });
});

describe('a typed secret that has worked is saved', () => {
  /** `gate` needs it, which is the target itself or the jump host on the way to `ziel`. */
  const start = (kind: SecretKind, role: 'target' | 'jump host', loginId?: string) => {
    const isKey = kind === 'passphrase';
    const app = new TestApp({
      logins: [LOGIN, LOCKED_LOGIN],
      hosts: [
        own('gate', { ...(isKey ? { authType: 'key', keyPath: '/keys/locked' } : {}), loginId }),
        own('ziel', { password: 'z', jumpHostId: 'gate' }), using('L', 'web'), using('K', 'db'),
      ],
      servers: { 'anna@gate': isKey ? { key: '/keys/locked' } : 'neu', 'anna@ziel': 'z' },
    });
    return { app, stored: app.host('gate'), secret: isKey ? 'satz' : 'neu', open: () => app.openTab(role === 'target' ? 'gate' : 'ziel') };
  };

  describe.each<[SecretKind, 'target' | 'jump host', string]>([
    ['password', 'target', 'L'], ['password', 'jump host', 'L'], ['passphrase', 'target', 'K'], ['passphrase', 'jump host', 'K'],
  ])('as %s of a %s', (kind, role, loginId) => {
    it('to a host with data of its own', async () => {
      const { app, stored, secret, open } = start(kind, role);
      const tab = await open();
      await app.answer(secret, true);
      expect(tab.end).toBe('connected');
      expect(app.save.mock.calls).toEqual([[{ ...stored, [kind]: secret }]]);
      expect(app.saveLogin).not.toHaveBeenCalled();
    });

    it('to the host alone, which leaves its login for that', async () => {
      const { app, stored, secret, open } = start(kind, role, loginId);
      const former = app.secretOf(loginId);
      const tab = await open();
      await app.answer(secret, true);
      expect(tab.end).toBe('connected');
      expect(app.save.mock.calls).toEqual([[{ ...stored, loginId: undefined, [kind]: secret }]]);
      expect(app.saveLogin).not.toHaveBeenCalled();
      expect(app.host('gate')).toEqual({ ...stored, loginId: undefined, [kind]: secret });
      expect(app.secretOf(loginId)).toBe(former);
    });

    it('to the login, for all hosts with it', async () => {
      const { app, stored, secret, open } = start(kind, role, loginId);
      const tab = await open();
      await app.answer(secret, 'login');
      expect(tab.end).toBe('connected');
      const { username, authType, keyPath } = stored;
      expect(app.saveLogin.mock.calls).toEqual([[{ id: loginId, username, authType, keyPath, secret, typedAt: expect.any(Number) }]]);
      expect(app.save).not.toHaveBeenCalled();
      expect(app.host('gate')).toEqual({ ...stored, [kind]: secret });
      expect(app.host(loginId === 'L' ? 'web' : 'db')).toMatchObject({ loginId, [kind]: secret });
    });

    it('nowhere if the user does not want that', async () => {
      const { app, stored, secret, open } = start(kind, role, loginId);
      const tab = await open();
      await app.answer(secret, false);
      expect(tab.end).toBe('connected');
      expect([app.save.mock.calls, app.saveLogin.mock.calls]).toEqual([[], []]);
      expect(app.host('gate')).toEqual(stored);
      // The tab knows it for the next time, and asks for nothing.
      expect((await app.openTab(tab.host)).end).toBe('connected');
      expect(app.asked).toHaveLength(1);
    });
  });

  it('but none that was refused before, no matter how often', async () => {
    const app = new TestApp({ logins: [LOGIN], hosts: [using('L', 'web')], servers: { 'anna@web': 'neu' } });
    const tab = await app.openTab('web');
    await app.answer('falsch', 'login');
    await app.answer('falsch', 'login');
    expect(app.saveLogin).not.toHaveBeenCalled();
    await app.answer('neu', 'login');
    expect(tab.end).toBe('connected');
    expect(app.saveLogin.mock.calls.map(([{ secret }]) => secret)).toEqual(['neu']);
    expect(app.asked).toHaveLength(3);
  });

  it('only for the one host if it is a password in place of the shared key', async () => {
    const app = new TestApp({
      logins: [KEY_LOGIN], hosts: [using('K', 'web'), using('K', 'db')], servers: { 'anna@web': 'pw', 'anna@db': { key: '/keys/a' } },
    });
    const tab = await app.openTab('web');
    expect(app.shown()?.places).toEqual(['Nur für diesen Host', 'Nicht speichern']);
    await app.answer('pw', true);
    expect(tab.end).toBe('connected');
    expect(app.host('web')).toEqual(own('web', { authType: 'key', keyPath: '/keys/a', password: 'pw' }));
    expect(app.host('db')).toEqual(using('K', 'db', { authType: 'key', keyPath: '/keys/a' }));
    expect(app.saveLogin).not.toHaveBeenCalled();
  });

  it('even if the server wants another one afterwards that is not to be saved', async () => {
    const app = new TestApp({
      logins: [LOCKED_LOGIN], hosts: [using('K', 'web')], servers: { 'anna@web': { key: '/keys/locked', password: 'pw', wantsBoth: true } },
    });
    const tab = await app.openTab('web');
    expect(app.shown()?.chosen).toBe('login');
    await app.answer('satz');
    expect(app.shown()?.chosen).toBe(false);
    await app.answer('pw');
    expect(tab.end).toBe('connected');
    expect(app.secretOf('K')).toBe('satz');
  });
});

describe('while a question is open or a connection under way', () => {
  /** `web` has another password than the login. */
  const start = () => new TestApp({
    logins: [LOGIN, MAIL_LOGIN],
    hosts: [using('L', 'web'), using('L', 'db'), own('ziel', { password: 'z', jumpHostId: 'web' })],
    servers: { 'anna@web': 'neu', 'anna@ziel': 'z' },
  });

  it('a deleted host does not come back', async () => {
    const app = start();
    const tab = await app.openTab('web');
    app.updateHosts(app.store.deleteHost('web'));
    await app.answer('neu', 'login');
    expect(tab.end).toBe('connected');
    expect(app.hosts.map(({ id }) => id)).toEqual(['db', 'ziel']);
    expect(app.save).not.toHaveBeenCalled();
  });

  it('a host whose login is deleted gets the password itself', async () => {
    const app = start();
    const tab = await app.openTab('web');
    await app.deleteLogin('L');
    await app.answer('neu', 'login');
    expect(tab.end).toBe('connected');
    expect(app.host('web')).toEqual(own('web', { password: 'neu' }));
    expect(app.host('db')).toEqual(own('db', { password: 'alt' }));
  });

  it.each<[string, (app: TestApp) => unknown]>([
    ['the login is for another account', (app) => app.editLogin('L', { username: 'root' })],
    ['the host has another address', (app) => app.editHost('web', { hostname: 'neu.test' })],
    ['the host has another login', (app) => app.editHost('web', { loginId: 'M' })],
  ])('nothing is saved if by the end %s', async (_name, change) => {
    const app = start();
    const tab = await app.openTab('web');
    const resume = app.pause('anna@web');
    await app.answer('neu', 'login');
    await change(app);
    await resume();
    expect(tab.end).toBe('connected');
    expect([app.secretOf('L'), app.secretOf('M')]).toEqual(['alt', 'mail']);
    expect(app.save).not.toHaveBeenCalled();
  });

  it('everything else that changes at the host stays', async () => {
    const app = start();
    await app.openTab('web');
    const resume = app.pause('anna@web');
    await app.answer('neu', true);
    app.editHost('web', { label: 'Umbenannt', favorite: true });
    await resume();
    expect(app.host('web')).toEqual(own('web', { label: 'Umbenannt', favorite: true, password: 'neu' }));
  });

  it.each(['web', 'ziel'])('a new password of the login is tried before anybody is asked (%s)', async (target) => {
    const app = start();
    const resume = app.pause('anna@web');
    const tab = await app.openTab(target);
    await app.editLogin('L', { secret: 'neu' });
    await resume();
    expect(tab.end).toBe('connected');
    expect(app.asked).toEqual([]);
  });

  it('a key that the login gets in place of the password is tried as well', async () => {
    const app = start();
    app.servers['anna@web'] = { key: '/keys/a' };
    const resume = app.pause('anna@web');
    const tab = await app.openTab('web');
    await app.editLogin('L', { authType: 'key', keyPath: '/keys/a' });
    await resume();
    expect(tab.end).toBe('connected');
    expect(app.asked).toEqual([]);
  });

  it.each<[string, ImportedLogin, Partial<LoginEdit>, Record<string, string | FakeServer>]>([
    ['user', LOGIN, { username: 'root' }, { 'root@web': 'alt' }],
    ['key', KEY_LOGIN, { keyPath: '/keys/b' }, { 'anna@web': { key: '/keys/b' } }],
  ])('another %s of the login is tried as well', async (_name, login, change, servers) => {
    const app = new TestApp({ logins: [login], hosts: [using(login.id, 'web')], servers });
    const resume = app.pause('anna@web');
    const tab = await app.openTab('web');
    await app.editLogin(login.id, change);
    await resume();
    expect(app.asked).toEqual([]);
    expect(tab.end).toBe('connected');
  });

  it('a new password of the login is tried as well if a typed one is refused', async () => {
    const app = start();
    const tab = await app.openTab('web');
    const resume = app.pause('anna@web');
    await app.answer('vertippt');
    await app.editLogin('L', { secret: 'neu' });
    await resume();
    expect(app.asked).toHaveLength(1);
    expect(tab.end).toBe('connected');
  });

  it('the password for a jump host does not get to a server that takes its place', async () => {
    const app = new TestApp({
      hosts: [own('tor'), own('ziel', { password: 'z', jumpHostId: 'tor' })], servers: { 'anna@tor': 'geheim', 'anna@ziel': 'z' },
    });
    await app.openTab('ziel');
    app.editHost('tor', { hostname: 'fremd.test' });
    await app.answer('geheim');
    expect(app.sent).not.toContain('anna@fremd geheim');
  });

  it('the passphrase of a key is not saved for the next one', async () => {
    const app = new TestApp({
      logins: [LOCKED_LOGIN], hosts: [using('K', 'web')], servers: { 'anna@web': { key: '/keys/locked' } },
    });
    await app.openTab('web');
    const resume = app.pause('anna@web');
    await app.answer('satz', 'login');
    await app.editLogin('K', { keyPath: '/keys/other', secret: 'anderer Satz' });
    await resume();
    expect(app.secretOf('K')).toBe('anderer Satz');
  });

  it('a login that is assigned stays', async () => {
    const app = new TestApp({ logins: [LOGIN], hosts: [own('web')], servers: { 'anna@web': 'eigen' } });
    await app.openTab('web');
    const resume = app.pause('anna@web');
    await app.answer('eigen');
    app.editHost('web', { loginId: 'L' });
    await resume();
    expect(app.host('web').loginId).toBe('L');
  });
});

describe('a password for a host behind a jump host with the same login, while that is held back', () => {
  /** The jump host is let in with the password of the login if `isRightThere`. Two others refuse it. */
  async function start(isRightThere: boolean) {
    const app = new TestApp({
      logins: [{ ...LOGIN, secret: 'gut' }],
      hosts: [using('L', 'tor'), using('L', 'ziel', { jumpHostId: 'tor' }), using('L', 'a'), using('L', 'b')],
      servers: { 'anna@tor': isRightThere ? 'gut' : 'eigen', 'anna@ziel': 'eigen', 'anna@a': 'x', 'anna@b': 'y' },
    });
    if (isRightThere) await app.openTab('tor');
    await app.openTogether(['a', 'b']);
    await app.answer(null);
    await app.answer(null);
    const tab = await app.openTab('ziel', true);
    expect(app.shown()?.request).toMatchObject({ host: { id: 'ziel' }, isHeldBack: true, isLoginWrong: !isRightThere });
    app.sent.length = 0;
    await app.answer('eigen', false);
    return { app, tab };
  }

  it('does not get to the jump host if the one of the login works there', async () => {
    const { app, tab } = await start(true);
    expect([tab.end, app.sent]).toEqual(['connected', ['anna@tor gut', 'anna@ziel eigen']]);
  });

  it('is for both if the one of the login works nowhere', async () => {
    const { app, tab } = await start(false);
    expect([tab.end, app.sent]).toEqual(['connected', ['anna@tor eigen', 'anna@ziel eigen']]);
    expect(app.secretOf('L')).toBe('gut');
  });
});

describe('a password that was typed some time ago', () => {
  const start = (secret: string, server: string) => new TestApp({
    logins: [{ ...LOGIN, secret }], hosts: [using('L', 'web')], servers: { 'anna@web': server },
  });
  /** Copy in a tab. The user has typed its password and has not saved it. */
  const typed = (app: TestApp, password: string): SSHHost => ({ ...app.host('web'), loginId: undefined, password });

  it('gives way to that of the login before anybody is asked', async () => {
    const app = start('neu', 'neu');
    const tab = await app.openTab(typed(app, 'alt'));
    expect([tab.end, app.asked, app.sent]).toEqual(['connected', [], ['anna@web alt', 'anna@web neu']]);
    expect(tab.host.loginId).toBe('L');
  });

  it('is asked for if the login does not get in either, and that is tried only once', async () => {
    const app = start('gemeinsam', 'eigen');
    await app.openTab(typed(app, 'vertippt'));
    expect([app.asked, app.sent]).toEqual([['anna@web password refused'], ['anna@web vertippt', 'anna@web gemeinsam']]);
    await app.answer('auch falsch');
    expect(app.sent.slice(2)).toEqual(['anna@web auch falsch']);
    expect(app.openQuestions()).toEqual(['web']);
  });

  it('stays with a tab whose server wants just that', async () => {
    const app = start('gemeinsam', 'eigen');
    const tab = await app.openTab(typed(app, 'eigen'));
    expect([tab.end, app.asked, app.sent]).toEqual(['connected', [], ['anna@web eigen']]);
    app.editHost('web', { favorite: true });
    expect(tab.host).toMatchObject({ password: 'eigen', loginId: undefined });
  });
});

describe('a host that is another server by now, while a tab is still open', () => {
  const start = () => new TestApp({
    logins: [LOGIN, { ...LOGIN, id: 'M', name: 'Mail', secret: 'mail' }], hosts: [using('L', 'web')], servers: { 'anna@web': 'alt', 'anna@neu': 'mail' },
  });

  it.each<[string, (app: TestApp) => unknown]>([
    ['another login', (app) => app.editHost('web', { hostname: 'neu.test', loginId: 'M' })],
    ['another jump host and another login', (app) => {
      app.editHost('tor', own('tor'));
      app.editHost('web', { jumpHostId: 'tor', loginId: 'M' });
    }],
    ['the same login, which changes', (app) => {
      app.editHost('web', { hostname: 'neu.test' });
      return app.editLogin('L', { secret: 'neu' });
    }],
  ])('does not send its new password to the former one (%s)', async (_name, change) => {
    const app = start();
    const tab = await app.openTab('web');
    await change(app);
    expect(tab.host).toMatchObject({ hostname: 'web.test', loginId: 'L', password: 'alt' });
    app.servers['anna@web'] = 'inzwischen anders';
    app.sent.length = 0;
    const again = await app.openTab(tab.host);
    expect(app.sent).toEqual(['anna@web alt']);
    // Nothing can be saved for a server that is not there any more.
    expect(app.shown()?.request).toMatchObject({ isUnsaved: true, login: undefined, storedSecret: undefined });
    await app.answer('inzwischen anders', false);
    expect(again.end).toBe('connected');
    expect([app.secretOf('L'), app.secretOf('M')]).toEqual([expect.not.stringContaining('inzwischen'), 'mail']);
  });

  it('can still get a typed password if it has data of its own and only the way there is another one', async () => {
    const app = new TestApp({ hosts: [own('web', { password: 'alt' }), own('tor')], servers: { 'anna@web': 'neu', 'anna@tor': 'geheim' } });
    const copy = app.host('web');
    app.editHost('web', { jumpHostId: 'tor' });
    await app.openTab(copy);
    expect(app.shown()?.request.isUnsaved).toBe(false);
    await app.answer('neu');
    expect(app.host('web').password).toBe('neu');
  });

  it('is still the same one without its jump host, if that was deleted', () => {
    const copy = using('L', 'web', { password: 'alt', jumpHostId: 'tor' });
    expect(withCurrentLogin(copy, [using('L', 'web', { password: 'neu' })]).password).toBe('neu');
    expect(withCurrentLogin(copy, [using('L', 'web', { password: 'neu' }), own('tor')])).toBe(copy);
  });
});

describe('a host whose login cannot be read at the moment', () => {
  it('can have its password saved, and has its login again when that is back', async () => {
    const app = new TestApp({ logins: [{ ...LOGIN, secret: 'gut' }], hosts: [using('L', 'web')], servers: { 'anna@web': 'gut' } });
    const file = path.join(fake.dir, 'logins.json');
    const intact = fs.readFileSync(file);
    fs.writeFileSync(file, '[{');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    app.logins = [];
    app.updateHosts(app.store.getHosts());
    const tab = await app.openTab('web');
    expect(app.shown()?.places).toEqual(['Passwort nach erfolgreicher Anmeldung für diesen Host speichern']);
    await app.answer('gut');
    expect(tab.end).toBe('connected');
    expect(app.store.getHosts()[0]).toMatchObject({ loginId: 'L', password: 'gut' });
    fs.writeFileSync(file, intact);
    expect(app.store.saveLogin({ ...LOGIN, secret: 'neu' }).hosts[0]).toMatchObject({ loginId: 'L', password: 'neu' });
  });
});

describe('a question that waits while other hosts are saved', () => {
  it('knows how many hosts still use the login', async () => {
    const app = new TestApp({ logins: [LOGIN], hosts: ['a', 'b', 'c'].map((id) => using('L', id)), servers: { 'anna@a': 'x', 'anna@b': 'y', 'anna@c': 'z' } });
    await app.openTogether(['a', 'b', 'c']);
    expect(app.shown()?.places[0]).toBe('Für alle 3 Hosts mit „Web“');
    await app.answer('x', true);
    expect(app.shown()?.places[0]).toBe('Für alle 2 Hosts mit „Web“');
  });
});

describe('a question that suggests to replace the password of the login', () => {
  it('does not do that any more once a server has accepted it after all', async () => {
    const app = new TestApp({
      logins: [{ ...LOGIN, secret: 'gut' }], hosts: ['a', 'b', 'c'].map((id) => using('L', id)), servers: { 'anna@a': 'x', 'anna@b': 'y', 'anna@c': 'gut' },
    });
    await app.openTogether(['a', 'b']);
    expect(app.shown()?.chosen).toBe('login');
    expect((await app.openTab('c')).end).toBe('connected');
    expect(app.shown()?.chosen).toBe(false);
  });
});

describe('a password that was typed for all, but that nobody has checked', () => {
  it('is not saved, because a key was enough and it may be wrong', async () => {
    const app = new TestApp({ logins: [{ ...LOGIN, secret: undefined }], hosts: [using('L', 'web')], servers: { 'anna@web': 'neu' } });
    const run = app.withCredentials(app.host('web'), async ({ password }) => {
      if (!password) throw new Error(PASSWORD_MISSING);
      return 'da';
    });
    await settle();
    await app.answer('vertippt', 'login');
    expect(await run).toBe('da');
    expect(app.secretOf('L')).toBeUndefined();
    expect(app.toasts).toEqual(['Das Passwort wurde nicht gespeichert.']);
  });
});

describe('ten hosts at once with the same login', () => {
  const ids = Array.from({ length: 10 }, (_, index) => `web${index + 1}`);
  /** The login has `secret`, and the servers want `password`, apart from the odd ones. */
  const start = (secret: string | undefined, password: string, odd: Record<string, string> = {}) => new TestApp({
    logins: [{ ...LOGIN, secret }],
    hosts: ids.map((id) => using('L', id)),
    servers: { ...Object.fromEntries(ids.map((id) => [`anna@${id}`, password])), ...odd },
  });
  const all = (end: string): string[] => ids.map(() => end);

  it.each([
    ['is missing', undefined, 0],
    // Two refusals are enough to hold it back from the others.
    ['is wrong', 'alt', 2],
  ])('take one answer if the password %s', async (_name, stored, refusals) => {
    const app = start(stored, 'neu');
    const tabs = await app.openTogether(ids);
    expect(app.openQuestions()).toHaveLength(10);
    expect(app.sent).toHaveLength(refusals);
    expect(app.shown()).toMatchObject({ chosen: 'login', places: expect.arrayContaining(['Für alle 10 Hosts mit „Web“']) as string[] });
    await app.answer('neu');
    expect(ends(tabs)).toEqual(all('connected'));
    // Nobody was asked twice, and every server has got the right one once.
    expect(app.asked).toHaveLength(10);
    expect(app.sent.slice(refusals).sort()).toEqual(ids.map((id) => `anna@${id} neu`).sort());
    expect(app.secretOf('L')).toBe('neu');
  });

  it('get the password as soon as it has worked for one, however long the command takes there', async () => {
    const app = start(undefined, 'neu');
    const { promise: end, resolve: endCommands } = Promise.withResolvers<void>();
    const running: string[] = [];
    const runs = ids.map((id) => app.withCredentials(app.host(id), async (current) => {
      await app.logIn(current);
      running.push(id);
      await end;
      return true;
    }));
    await settle();
    await app.answer('neu');
    expect(running.sort()).toEqual([...ids].sort());
    expect([app.secretOf('L'), app.openQuestions()]).toEqual(['neu', []]);
    endCommands();
    expect(await Promise.all(runs)).toEqual(ids.map(() => true));
    expect(app.saveLogin).toHaveBeenCalledTimes(1);
  });

  it('get the password at once if one of them does without a login, because it is still connected with it', async () => {
    const app = start('neu', 'neu');
    expect((await app.openTab('web1')).end).toBe('connected');
    await app.editLogin('L', { secret: 'alt' });
    app.isConnected = ({ id, password }) => id === 'web1' && password === 'neu';
    const { promise: end, resolve: endCommands } = Promise.withResolvers<void>();
    const running: string[] = [];
    const runs = ids.slice(0, 4).map((id) => app.withCredentials(app.host(id), async (current) => {
      if (!app.isConnected(current)) await app.logIn(current, true);
      running.push(id);
      await end;
      return true;
    }));
    await settle();
    expect(app.shown()?.host).toBe('web1');
    await app.answer('neu', 'login');
    expect([app.secretOf('L'), app.toasts, running.sort()]).toEqual(['neu', [], ids.slice(0, 4)]);
    endCommands();
    expect(await Promise.all(runs)).toEqual([true, true, true, true]);
  });

  it('get the password even if the server has nothing to say after the login, like a switch', async () => {
    const app = start(undefined, 'neu');
    const run = app.withCredentials(app.host('web1'), async (current) => {
      await app.logIn(current);
      throw new Error('Keine Unix-Shell');
    });
    const failed = expect(run).rejects.toThrow('Keine Unix-Shell');
    await settle();
    await app.answer('neu');
    await failed;
    expect(app.secretOf('L')).toBe('neu');
    expect(app.saveLogin).toHaveBeenCalledTimes(1);
  });

  it('do not get a password that is still being tried because the user has logged in elsewhere', async () => {
    const app = new TestApp({
      logins: [{ ...LOGIN, secret: undefined }], hosts: [using('L', 'web'), own('db', { password: 'x' })], servers: { 'anna@web': 'neu', 'anna@db': 'x' },
    });
    const tab = await app.openTab('web');
    const resume = app.pause('anna@web');
    await app.answer('vertippt', 'login');
    expect((await app.openTab('db')).end).toBe('connected');
    expect(app.secretOf('L')).toBeUndefined();
    await resume();
    await app.answer('neu', 'login');
    expect([tab.end, app.secretOf('L')]).toEqual(['connected', 'neu']);
    expect(app.saveLogin).toHaveBeenCalledTimes(1);
  });

  it('take one answer if the password was held back and is right after all', async () => {
    const app = start('alt', 'alt', { 'anna@web1': 'eins', 'anna@web2': 'zwei' });
    const tabs = await app.openTogether(ids);
    await app.answer('eins', false);
    await app.answer('zwei', false);
    expect(app.shown()?.text).toContain('Andere Server haben das Passwort');
    await app.answer('alt');
    expect(ends(tabs)).toEqual(all('connected'));
    expect(app.asked).toHaveLength(10);
    expect(app.sent).toHaveLength(2 + 2 + 8);
  });

  it('go on without the one whose question was closed', async () => {
    const app = start(undefined, 'neu');
    const tabs = await app.openTogether(ids);
    await app.answer(null);
    expect(app.openQuestions()).toEqual(ids.slice(1));
    await app.answer('neu');
    expect(ends(tabs)).toEqual(['given up', ...all('connected').slice(1)]);
  });

  it('take their question with them when their tab is closed', async () => {
    const app = start(undefined, 'neu');
    const tabs = await app.openTogether(ids);
    tabs[0].close();
    tabs[4].close();
    await settle();
    expect(app.openQuestions()).toEqual(['web2', 'web3', 'web4', 'web6', 'web7', 'web8', 'web9', 'web10']);
    // Closed while the answer is being tried.
    const resume = app.pause('anna@web2');
    await app.answer('neu', 'login');
    tabs[1].close();
    await resume();
    expect([tabs[0].end, tabs[1].end, tabs[2].end]).toEqual(['given up', 'given up', 'open']);
    expect(app.saveLogin).not.toHaveBeenCalled();
    expect(app.openQuestions()).toHaveLength(7);
  });

  it('do not learn the password of an odd server among them', async () => {
    const app = start('alt', 'alt', { 'anna@web3': 'eigen' });
    const tabs = await app.openTogether(ids);
    expect(app.asked).toEqual(['anna@web3 password refused']);
    await app.answer('eigen');
    expect(ends(tabs)).toEqual(all('connected'));
    expect(app.sent.filter((entry) => entry.endsWith(' eigen'))).toEqual(['anna@web3 eigen']);
    expect([app.save.mock.calls, app.saveLogin.mock.calls]).toEqual([[], []]);
    expect(app.secretOf('L')).toBe('alt');
  });

  it('let the odd one go if it is to keep its password', async () => {
    const app = start('alt', 'alt', { 'anna@web3': 'eigen' });
    await app.openTogether(ids);
    await app.answer('eigen', true);
    expect(app.host('web3')).toEqual(own('web3', { password: 'eigen' }));
    expect(app.hosts.filter(({ loginId, password }) => loginId === 'L' && password === 'alt')).toHaveLength(9);
  });

  it('take one answer in a collective command as well', async () => {
    const app = start(undefined, 'neu');
    const result: HostCommandResult = { stdout: '', stderr: '', code: 0, isTimedOut: false, isTruncated: false, durationMs: 1 };
    const api = {
      runHostCommand: async (host: SSHHost, { isOneOfMany }: HostCommandRequest) => {
        await app.logIn(host, isOneOfMany);
        return result;
      },
      cancelHostCommand: () => {},
    };
    const run = new HostCommandRun(app.hosts, (host, signal) =>
      executeOnHost(api, app.withCredentials, host, { command: 'uptime', isOneOfMany: true }, signal));
    await settle();
    expect(app.openQuestions()).toHaveLength(MAX_PARALLEL);
    await app.answer('neu');
    expect(run.state.runs.map(({ phase }) => phase)).toEqual(all('ok'));
    // Those that have waited for their turn know it already.
    expect(app.asked).toHaveLength(MAX_PARALLEL);
  });

  it('do not lose the right password to a typo', async () => {
    const app = start('alt', 'neu');
    const tabs = await app.openTogether(['web1', 'web2']);
    await app.answer('vertippt');
    await app.answer('neu');
    expect(ends(tabs)).toEqual(['connected', 'connected']);
    expect(app.secretOf('L')).toBe('neu');
  });

  it('do not leave the login with a typo', async () => {
    const app = start('alt', 'neu');
    const tabs = await app.openTogether(['web1', 'web2']);
    await app.answer('vertippt', true);
    await app.answer('neu', 'login');
    expect(ends(tabs)).toEqual(['connected', 'connected']);
    expect(app.host('web1')).toMatchObject({ loginId: 'L', password: 'neu' });
  });

  it('do not repeat a refused password when other hosts are saved', async () => {
    const app = new TestApp({
      logins: [LOGIN],
      hosts: [using('L', 'web'), own('nas1', { password: 'alt' }), own('nas2', { password: 'alt' })],
      servers: { 'anna@web': 'neu', 'anna@nas1': 'eins', 'anna@nas2': 'zwei' },
    });
    const resumes = ['anna@nas1', 'anna@nas2'].map((account) => app.pause(account));
    await app.openTogether(['web', 'nas1', 'nas2']);
    for (const resume of resumes) await resume();
    expect(app.openQuestions()).toEqual(['web', 'nas1', 'nas2']);
    await app.answer('vertippt', false);
    await app.answer('eins');
    await app.answer('zwei');
    expect(app.sent.filter((entry) => entry === 'anna@web alt')).toHaveLength(1);
  });

  it('do not ask for the next one while an answer for the login is being tried', async () => {
    const app = start(undefined, 'neu');
    await app.openTogether(ids);
    app.pause('anna@web1');
    await app.answer('neu');
    expect(app.shown()).toBeUndefined();
  });

  it('take one answer if the held back password was right, also if it is not to be saved', async () => {
    const app = start('alt', 'alt', { 'anna@web1': 'eins', 'anna@web2': 'zwei' });
    const tabs = await app.openTogether(ids);
    await app.answer('eins', false);
    await app.answer('zwei', false);
    await app.answer('alt', false);
    expect(ends(tabs)).toEqual(all('connected'));
  });
});

describe('a jump host with the login of its target', () => {
  /** The login has `secret`; `tor` and `ziel` want these passwords. */
  const start = (secret: string | undefined, tor: string, ziel: string) => new TestApp({
    logins: [{ ...LOGIN, secret }],
    hosts: [using('L', 'tor'), using('L', 'ziel', { jumpHostId: 'tor' }), using('L', 'web1'), using('L', 'web2')],
    servers: { 'anna@tor': tor, 'anna@ziel': ziel },
  });

  it.each([['missing', undefined], ['outdated', 'alt']])('takes one answer if the password is %s', async (_name, stored) => {
    const app = start(stored, 'neu', 'neu');
    const tab = await app.openTab('ziel');
    expect(app.shown()?.text).toContain('Jump-Host „tor“ für „ziel“');
    await app.answer('neu', 'login');
    expect(tab.end).toBe('connected');
    expect(app.asked).toHaveLength(1);
    expect(app.saveLogin).toHaveBeenCalledOnce();
    expect(app.secretOf('L')).toBe('neu');
  });

  it('takes one answer if the passphrase of their key is missing', async () => {
    const app = new TestApp({
      logins: [LOCKED_LOGIN], hosts: [using('K', 'tor'), using('K', 'ziel', { jumpHostId: 'tor' })],
      servers: { 'anna@tor': { key: '/keys/locked' }, 'anna@ziel': { key: '/keys/locked' } },
    });
    const tab = await app.openTab('ziel');
    await app.answer('satz');
    expect(tab.end).toBe('connected');
    expect(app.asked).toEqual(['anna@tor passphrase refused']);
    expect(app.saveLogin).toHaveBeenCalledOnce();
  });

  it('keeps a password to itself that its server wants in place of their key', async () => {
    const app = new TestApp({
      logins: [KEY_LOGIN], hosts: [using('K', 'tor'), using('K', 'ziel', { jumpHostId: 'tor' })],
      servers: { 'anna@tor': 'pw', 'anna@ziel': { key: '/keys/a' } },
    });
    const tab = await app.openTab('ziel');
    await app.answer('pw');
    expect(tab.end).toBe('connected');
    expect(tab.host).toMatchObject({ loginId: 'K', jumpSecrets: { tor: { password: 'pw' } } });
    expect(tab.host.password).toBeUndefined();
  });

  it('shares nothing with a target that has another login', async () => {
    const app = new TestApp({
      logins: [LOGIN, MAIL_LOGIN], hosts: [using('L', 'tor'), using('M', 'ziel', { jumpHostId: 'tor' })], servers: { 'anna@tor': 'neu', 'anna@ziel': 'mail' },
    });
    const tab = await app.openTab('ziel');
    await app.answer('neu', 'login');
    expect(tab.end).toBe('connected');
    expect(app.sent).toEqual(['anna@tor alt', 'anna@tor neu', 'anna@ziel mail']);
    expect([app.secretOf('L'), app.secretOf('M')]).toEqual(['neu', 'mail']);
  });

  it('takes one answer if the password was held back from both', async () => {
    const app = start('alt', 'neu', 'neu');
    await app.openTogether(['web1', 'web2']);
    await app.answer(null);
    await app.answer(null);
    app.sent.length = 0;
    const [tab] = await app.openTogether(['ziel']);
    expect(app.asked.at(-1)).toBe('anna@ziel password held back');
    await app.answer('neu');
    expect(tab.end).toBe('connected');
    expect(app.sent).toEqual(['anna@tor neu', 'anna@ziel neu']);
  });

  it('is named if only its password was held back', async () => {
    const app = start('alt', 'neu', 'z');
    app.editHost('ziel', { loginId: undefined, password: 'z' });
    await app.openTogether(['web1', 'web2']);
    await app.answer(null);
    await app.answer(null);
    app.sent.length = 0;
    const [tab] = await app.openTogether(['ziel']);
    expect(app.asked.at(-1)).toBe('anna@tor password held back');
    expect(app.shown()).toMatchObject({ host: 'tor', chosen: 'login' });
    await app.answer('neu');
    expect(tab.end).toBe('connected');
    expect(app.sent).toEqual(['anna@tor neu', 'anna@ziel z']);
    expect(app.host('ziel')).toEqual(own('ziel', { password: 'z', jumpHostId: 'tor' }));
  });

  it('keeps its own password if the target has another one', async () => {
    const app = start('alt', 'a', 'b');
    const tab = await app.openTab('ziel');
    await app.answer('a', false);
    await app.answer('b', false);
    expect(tab.end).toBe('connected');
    expect(app.asked).toEqual(['anna@tor password refused', 'anna@ziel password refused']);
    expect(app.sent.filter((entry) => entry.startsWith('anna@tor'))).toEqual(['anna@tor alt', 'anna@tor a', 'anna@tor a']);
    expect(app.secretOf('L')).toBe('alt');
  });

  it('does not get the password of a target that alone has refused the shared one', async () => {
    const app = start('alt', 'alt', 'eigen');
    const tab = await app.openTab('ziel');
    await app.answer('eigen');
    expect(app.sent).not.toContain('anna@tor eigen');
    expect(app.asked).toEqual(['anna@ziel password refused']);
    expect(tab.end).toBe('connected');
  });

  it('does not hand on a password that is only for itself', async () => {
    const app = start('alt', 'eigen', 'alt');
    const tab = await app.openTab('ziel');
    await app.answer('eigen', true);
    expect(app.sent).not.toContain('anna@ziel eigen');
    expect(app.asked).toEqual(['anna@tor password refused']);
    expect(tab.end).toBe('connected');
  });

  it('does not take turns with the target in the login', async () => {
    const app = start(undefined, 't', 'z');
    await app.openTab('ziel');
    await app.answer('t');
    await app.answer('z');
    expect(app.saveLogin.mock.calls.map(([{ secret }]) => secret)).toHaveLength(1);
  });
});

describe('copies of a host', () => {
  it('get what the login has by now, and lose what it does not have any more', () => {
    const copy = using('L', 'web', { password: 'alt', label: 'Im Tab', agentForwarding: true });
    const saved = using('L', 'web', { password: 'neu', username: 'root', label: 'Umbenannt' });
    expect(withCurrentLogin(copy, [saved])).toEqual({ ...copy, password: 'neu', username: 'root' });
    const withKey = using('L', 'web', { authType: 'key', keyPath: '/keys/locked', passphrase: 'satz' });
    expect(withCurrentLogin(copy, [withKey])).toEqual({ ...copy, authType: 'key', keyPath: '/keys/locked', passphrase: 'satz', password: undefined });
    expect(withCurrentLogin(copy, [using('L', 'web')]).password).toBeUndefined();
  });

  it('stay the same objects if nothing is new', () => {
    const copy = using('L', 'web', { password: 'alt', passphrase: '' });
    const typed = own('web', { password: 'eigen' });
    expect(withCurrentLogin(copy, [using('L', 'web', { password: 'alt', label: 'Umbenannt' })])).toBe(copy);
    expect(withCurrentLogin(typed, [using('L', 'web', { password: 'alt' })])).toBe(typed);
    expect(withCurrentLogin(copy, [using('L', 'db')])).toBe(copy);
    expect(withCurrentLogin(typed, [own('web', { password: 'alt' })])).toBe(typed);
  });

  it.each<[string, (hosts: SSHHost[]) => SSHHost[], boolean]>([
    ['its login was changed', ([web, tor]) => [{ ...web, password: 'neu' }, tor], true],
    ['it got another login', ([web, tor]) => [{ ...web, loginId: 'M', password: 'mail' }, tor], true],
    ['the login of its jump host was changed', ([web, tor]) => [web, { ...tor, password: 'neu' }], true],
    ['it was only renamed', ([web, tor]) => [{ ...web, label: 'Umbenannt' }, tor], false],
    ['it is another server by now', ([web, tor]) => [{ ...web, hostname: 'neu.test', password: 'neu' }, tor], false],
    ['another host was changed', (hosts) => [...hosts, own('db', { password: 'x' })], false],
  ])('a tab that waits for the user tries again if %s: %s', (_case, change, isWorthIt) => {
    const hosts = [using('L', 'web', { password: 'alt', jumpHostId: 'tor' }), using('L', 'tor', { password: 'alt' })];
    const changed = change(hosts);
    const retried = hostToRetry(hosts[0], hosts, changed);
    expect(retried !== undefined).toBe(isWorthIt);
    if (retried) expect(retried).toEqual(changed[0]);
  });

  it('a tab that has nothing to do with a login is left alone', () => {
    const hosts = [own('web', { password: 'alt', jumpHostId: 'tor' }), own('tor', { password: 'alt' })];
    expect(hostToRetry(hosts[0], hosts, [hosts[0], { ...hosts[1], password: 'neu' }])).toBeUndefined();
    expect(needsSharedLogin(hosts[0], hosts)).toBe(false);
    expect(needsSharedLogin(hosts[0], [hosts[0], using('L', 'tor')])).toBe(true);
  });

  it('connect again with the new password of the login', async () => {
    const app = new TestApp({ logins: [LOGIN], hosts: [using('L', 'web')], servers: { 'anna@web': 'alt' } });
    const tab = await app.openTab('web');
    const formerCopy = tab.host;
    app.servers['anna@web'] = 'neu';
    await app.editLogin('L', { secret: 'neu' });
    app.sent.length = 0;
    for (const copy of [tab.host, formerCopy]) expect((await app.openTab(copy)).end).toBe('connected');
    expect(app.sent).toEqual(['anna@web neu', 'anna@web neu']);
    expect(app.asked).toEqual([]);
  });

  it('keep a password that was typed for an odd server, until it is that of the login', async () => {
    const app = new TestApp({ logins: [LOGIN], hosts: [using('L', 'odd')], servers: { 'anna@odd': 'eigen' } });
    const tab = await app.openTab('odd');
    await app.answer('eigen');
    await app.editLogin('L', { secret: 'neu' });
    app.sent.length = 0;
    expect((await app.openTab(tab.host)).end).toBe('connected');
    expect(app.sent).toEqual(['anna@odd eigen']);
    expect(tab.host.loginId).toBeUndefined();
    await app.editLogin('L', { secret: 'eigen' });
    expect(tab.host.loginId).toBe('L');
    await app.editLogin('L', { secret: 'noch neuer' });
    expect(tab.host.password).toBe('noch neuer');
  });

  it('follow a login in the file manager', () => {
    const saved = using('L', 'web', { password: 'neu' });
    expect(savedVersion(using('L', 'web', { password: 'alt' }), [saved])).toEqual(saved);
    const moved = using('M', 'web', { password: 'mail' });
    expect(savedVersion(using('L', 'web', { password: 'alt' }), [moved])).toEqual(moved);
  });

  /** Opens three folders one after the other. `SFTPExplorer` keeps the host that has got in for the next one. */
  const browse = async (app: TestApp, id: string, answer: () => Promise<void>): Promise<void> => {
    let chosen = app.host(id);
    for (let folder = 0; folder < 3; folder++) {
      const listing = app.withCredentials(savedVersion(chosen, app.hosts), async (current) => {
        await app.logIn(current);
        return current;
      });
      await settle();
      if (app.shown()) await answer();
      chosen = (await listing)!;
    }
  };

  it('keep a password in the file manager that was typed for an odd server', async () => {
    const app = new TestApp({ logins: [LOGIN], hosts: [using('L', 'odd')], servers: { 'anna@odd': 'eigen' } });
    await browse(app, 'odd', () => app.answer('eigen'));
    expect(app.asked).toHaveLength(1);
    expect(app.sent.filter((entry) => entry.endsWith(' alt'))).toHaveLength(1);
  });

  it('keep a password in the file manager that was typed for the jump host', async () => {
    const app = new TestApp({
      logins: [LOGIN], hosts: [own('tor'), using('L', 'web', { jumpHostId: 'tor' })], servers: { 'anna@tor': 't', 'anna@web': 'alt' },
    });
    await browse(app, 'web', () => app.answer('t', false));
    expect(app.asked).toHaveLength(1);
  });

  it('take over a new password of the login of their jump host', async () => {
    const app = new TestApp({
      logins: [LOGIN], hosts: [using('L', 'tor'), own('ziel', { password: 'z', jumpHostId: 'tor' })], servers: { 'anna@tor': 'neu', 'anna@ziel': 'z' },
    });
    const tab = await app.openTab('ziel');
    await app.answer('neu', 'login');
    app.servers['anna@tor'] = 'neuer';
    await app.editLogin('L', { secret: 'neuer' });
    app.sent.length = 0;
    await app.openTab(tab.host);
    expect(app.sent).toEqual(['anna@tor neuer', 'anna@ziel z']);
  });

  it.each([['another login', 'M'], ['none any more', undefined]])('follow a host that has %s', async (_name, loginId) => {
    const app = new TestApp({ logins: [LOGIN, MAIL_LOGIN], hosts: [using('L', 'web')], servers: { 'anna@web': 'alt' } });
    const tab = await app.openTab('web');
    app.servers['anna@web'] = 'mail';
    app.editHost('web', { loginId, password: 'mail' });
    app.sent.length = 0;
    await app.openTab(tab.host);
    expect(app.sent).toEqual(['anna@web mail']);
  });

  it('do not fall back when the login changes while they connect', async () => {
    const app = new TestApp({ logins: [LOGIN], hosts: [using('L', 'web')], servers: { 'anna@web': 'alt' } });
    const resume = app.pause('anna@web');
    const tab = await app.openTab('web');
    await app.editLogin('L', { secret: 'neu' });
    await resume();
    expect(tab).toMatchObject({ end: 'connected', host: { password: 'neu' } });
  });

  it('keep the account that their connection was made with', async () => {
    const app = new TestApp({ logins: [LOGIN], hosts: [using('L', 'web')], servers: { 'anna@web': 'alt' } });
    const tab = await app.openTab('web');
    await app.editLogin('L', { username: 'root', secret: 'von root' });
    expect(tab.host).toMatchObject({ username: 'anna', password: 'alt' });
  });
});

describe('a key for a host with a login', () => {
  const test = (app: TestApp, account: SSHHost, keyPath: string) => testKeyLogin(account, keyPath, {
    withCredentials: app.withCredentials, testLogin: (current) => app.logIn(current), signal: new AbortController().signal,
  });

  /** As `DeployKeyModal` does it: the key is put on the server, then the login with it is tested. */
  const deploy = async (app: TestApp, id: string, keyPath: string, answers: string[]) => {
    const answerAll = async (): Promise<void> => {
      await settle();
      while (app.shown() && answers.length > 0) await app.answer(answers.shift()!);
    };
    let account = app.host(id);
    const added = app.withCredentials(account, async (current) => {
      account = current;
      await app.logIn(current);
      return true;
    });
    await answerAll();
    await added;
    app.servers[`anna@${id}`] = { key: keyPath };
    const tested = test(app, account, keyPath);
    await answerAll();
    return tested;
  };

  it('is tested without the login, and under another name if the key is not that of the login', () => {
    const host = using('L', 'web', { password: 'alt' });
    expect(keyTestHost(host, '/keys/neu')).toEqual(own('web', { id: 'web:key-test', authType: 'key', keyPath: '/keys/neu', onlyOwnKey: true }));
    const withKey = using('K', 'web', { authType: 'key', keyPath: '/keys/locked', passphrase: 'satz' });
    expect(keyTestHost(withKey, '/keys/locked')).toEqual({ ...withKey, loginId: undefined, onlyOwnKey: true });
    expect(keyTestHost(withKey, '/keys/neu')).toMatchObject({ id: 'web:key-test', passphrase: undefined });
  });

  it('takes the host out of the login and leaves the others in it', async () => {
    const app = new TestApp({ logins: [LOGIN], hosts: [using('L', 'web'), using('L', 'db')], servers: { 'anna@web': 'alt' } });
    expect(await deploy(app, 'web', '/keys/neu', [])).toEqual({ check: { state: 'works' }, passphrase: undefined });
    await app.save(hostWithKey(app.host('web'), '/keys/neu'));
    // The password stays, for `sudo`.
    expect(app.host('web')).toEqual(own('web', { authType: 'key', keyPath: '/keys/neu', password: 'alt' }));
    expect(app.host('db')).toEqual(using('L', 'db', { password: 'alt' }));
    expect(app.asked).toEqual([]);
  });

  it('does not bring its passphrase to the other hosts', async () => {
    const app = new TestApp({ logins: [LOGIN], hosts: [using('L', 'web'), using('L', 'db')], servers: { 'anna@web': 'alt' } });
    const before = app.hosts;
    expect(await deploy(app, 'web', '/keys/locked', ['satz'])).toEqual({ check: { state: 'works' }, passphrase: 'satz' });
    expect([app.save.mock.calls, app.saveLogin.mock.calls]).toEqual([[], []]);
    expect(app.hosts).toEqual(before);
  });

  it('gets its passphrase into the login if it is the key of that', async () => {
    const app = new TestApp({
      logins: [LOCKED_LOGIN], hosts: [using('K', 'web'), using('K', 'db')], servers: { 'anna@web': { key: '/keys/locked' } },
    });
    const tested = test(app, app.host('web'), '/keys/locked');
    await settle();
    await app.answer('satz');
    expect((await tested).check).toEqual({ state: 'works' });
    expect(app.secretOf('K')).toBe('satz');
    expect(app.host('web').loginId).toBe('K');
  });

  it('does not bring its passphrase to the login after the password was typed', async () => {
    const app = new TestApp({ logins: [KEY_LOGIN], hosts: [using('K', 'web'), using('K', 'db')], servers: { 'anna@web': 'pw' } });
    expect((await deploy(app, 'web', '/keys/locked', ['pw', 'satz'])).check).toEqual({ state: 'works' });
    expect(app.secretOf('K')).toBeUndefined();
  });

  it('keeps the passphrase if the dialog has offered that', async () => {
    const app = new TestApp({ logins: [LOGIN], hosts: [using('L', 'web')], servers: { 'anna@web': { key: '/keys/locked' } } });
    const tested = test(app, app.host('web'), '/keys/locked');
    await settle();
    const { chosen } = app.shown()!;
    await app.answer('satz');
    await app.save(hostWithKey(app.host('web'), '/keys/locked', (await tested).passphrase));
    expect(app.host('web').passphrase).toBe(chosen === false ? undefined : 'satz');
  });
});

describe('a store that cannot write', () => {
  it('costs no connection, and the others can still be answered', async () => {
    const app = new TestApp({
      logins: [{ ...LOGIN, secret: undefined }], hosts: [using('L', 'web1'), using('L', 'web2'), own('nas')],
      servers: { 'anna@web1': 'neu', 'anna@web2': 'neu', 'anna@nas': 'n' },
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const writing = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('kein Platz'); });
    const tabs = await app.openTogether(['nas', 'web1', 'web2']);
    await app.answer('n');
    await app.answer('neu');
    expect(ends(tabs)).toEqual(['connected', 'connected', 'open']);
    expect(app.toasts).toEqual([
      'Host konnte nicht gespeichert werden: kein Platz', 'Zugangsdaten konnten nicht gespeichert werden: kein Platz',
    ]);
    expect(app.secretOf('L')).toBeUndefined();
    writing.mockRestore();
    await app.answer('neu', 'login');
    expect(ends(tabs)).toEqual(['connected', 'connected', 'connected']);
    expect(app.secretOf('L')).toBe('neu');
  });
});

describe('useLoginDialogs', () => {
  it('looks up hosts and logins at the moment of the question, and passes on what was saved', async () => {
    const login: SavedLogin = { id: 'L', name: 'Web', username: 'anna', authType: 'password', hasSecret: true, createdAt: 1 };
    const host = using('L', 'web', { password: 'alt' });
    const hostsRef = { current: [] as SSHHost[] };
    const loginsRef = { current: [] as SavedLogin[] };
    const saveHost = vi.fn(async () => {});
    const saveLoginSecret = vi.fn(async () => {});
    const isLoginWrong = vi.fn(async () => true);
    const [getLoginProof, onLogin] = [vi.fn(async () => ({ count: 0, isConnected: false })), vi.fn(() => () => {})];
    let dialogs!: ReturnType<typeof useLoginDialogs>;
    renderToStaticMarkup(createElement(() => {
      dialogs = useLoginDialogs({ hostsRef, loginsRef, saveHost, saveLoginSecret, isLoginWrong, getLoginProof, onLogin });
      return null;
    }));
    hostsRef.current = [host, using('L', 'db')];
    loginsRef.current = [login];
    const ask = vi.spyOn(SecretRequests.prototype, 'ask').mockResolvedValue({ secret: 'neu', save: 'login' });
    const { signal } = new AbortController();
    expect(await dialogs.withCredentials(host, async ({ password }) => {
      if (password !== 'neu') throw new Error(LOGIN_REJECTED);
      return 'da';
    }, signal)).toBe('da');
    expect(isLoginWrong.mock.calls).toEqual([['L']]);
    // Only what was typed for a login has to be confirmed early.
    expect([getLoginProof, onLogin].map(({ mock }) => mock.calls.length)).toEqual([1, 1]);
    expect(ask.mock.calls).toEqual([[expect.objectContaining({ host, kind: 'password', login, loginHostCount: 2, isLoginWrong: true }), signal]]);
    expect(saveLoginSecret.mock.calls).toEqual([[{ id: 'L', username: 'anna', authType: 'password', keyPath: undefined, secret: 'neu', typedAt: expect.any(Number) }]]);
    expect(saveHost).not.toHaveBeenCalled();
    const hostsChanged = vi.spyOn(SecretRequests.prototype, 'hostsChanged');
    dialogs.secretRequests.hostsChanged(hostsRef.current, 'L');
    expect(hostsChanged).toHaveBeenCalledWith(hostsRef.current, 'L');
  });
});

describe('over real connections', () => {
  /** Server that notes the passwords it gets. */
  const startServer = async (right: { password: string; key?: ParsedKey }) => {
    const passwords: string[] = [];
    const server = await startForwardServer({
      auth: (ctx) => {
        if (ctx.method === 'password') passwords.push(ctx.password);
        const isRight = ctx.method === 'password' ? ctx.password === right.password
          : ctx.method === 'publickey' && right.key?.getPublicSSH().equals(ctx.key.data) === true;
        if (isRight) ctx.accept();
        else ctx.reject(right.key ? ['publickey', 'password'] : ['password']);
      },
    });
    return { ...server, passwords };
  };
  /** The real main process in place of the fake one. */
  const start = (hosts: SSHHost[], secret: string | undefined, onLogin?: () => void) => {
    const app = new TestApp({ logins: [{ ...LOGIN, username: 'test', secret }], hosts, servers: {} });
    const { links } = testLinks(() => app.store.getHosts(), { onLogin });
    onTestFinished(() => links.closeAll());
    app.logIn = async (target, isOneOfMany) => (await links.connect(target, { isOneOfMany })).close();
    app.main = links;
    return { app, links };
  };
  const hostAt = (id: string, port: number, changes: Partial<SSHHost> = {}): SSHHost =>
    testHost(port, { id, label: id, loginId: 'L', password: undefined, ...changes });

  it('a wrong password of ten tabs reaches two servers, and one answer is enough', async () => {
    const servers = await Promise.all(Array.from({ length: 10 }, () => startServer({ password: 'neu' })));
    const { app } = start(servers.map(({ port }, index) => hostAt(`web${index}`, port)), 'alt');
    const tabs = await app.openTogether(app.hosts.map(({ id }) => id));
    await soon(() => expect(app.openQuestions()).toHaveLength(10));
    expect(servers.flatMap(({ passwords }) => passwords)).toEqual(['alt', 'alt']);
    await app.answer('neu');
    await soon(() => expect(ends(tabs)).toEqual(tabs.map(() => 'connected')));
    expect(servers.map(({ passwords }) => passwords.at(-1))).toEqual(servers.map(() => 'neu'));
    expect(app.asked).toHaveLength(10);
    expect(app.secretOf('L')).toBe('neu');
  });

  it('a refused password is not saved because the ssh-agent has let us in', async () => {
    const key = utils.parseKey(newEd25519Key()) as ParsedKey;
    const socketPath = path.join(fake.dir, 'agent');
    const agent = await startFakeAgent(socketPath, [key]);
    onTestFinished(agent.stop);
    vi.stubEnv('SSH_AUTH_SOCK', socketPath);
    const server = await startServer({ password: 'neu', key });
    const { app } = start([hostAt('web', server.port)], undefined);
    const tab = await app.openTab('web');
    await soon(() => expect(app.shown()).toBeDefined());
    await app.answer('vertippt');
    await soon(() => expect(tab.end).toBe('connected'));
    expect(server.passwords).toEqual(['vertippt']);
    expect(app.secretOf('L')).toBeUndefined();
  });

  describe('a tunnel', () => {
    /** `lose` cuts the connection and resolves with what becomes of the tunnel then. */
    const startTunnels = (hosts: SSHHost[], secret: string) => {
      const { app, links } = start(hosts, secret, () => tunnels.retryWaiting());
      let seen: TunnelState['status'][] = [];
      const tunnels = new TunnelService(links, () => app.store.getHosts(), (list) => {
        seen.push(...list.map(({ status }) => status));
      }, { retryDelaysMs: [20], remoteRetryMs: 20 });
      app.tunnels = tunnels;
      onTestFinished(() => tunnels.stopAll());
      const lose = async (cut: () => void): Promise<TunnelState['status']> => {
        seen = [];
        cut();
        return soon(() => {
          const outcome = seen.slice(seen.indexOf('retrying')).find((status) => status !== 'retrying');
          if (!seen.includes('retrying') || !outcome) throw new Error('still trying');
          return outcome;
        });
      };
      const run = async (id: string, ...answer: Parameters<TestApp['answer']>): Promise<void> => {
        const started = app.withCredentials(app.host(id), async (current) => {
          await tunnels.start(current);
          return true;
        });
        await soon(() => expect(app.shown()).toBeDefined());
        await app.answer(...answer);
        expect(await started).toBe(true);
      };
      return { app, links, tunnels, run, lose };
    };
    const forward = async () => [local('f', await freePort(), await startEcho())];

    it('comes back with the password that was typed for it, and takes over a new one of the login', async () => {
      const right = { password: 'eigen' };
      const server = await startServer(right);
      const { app, run, lose } = startTunnels([hostAt('web', server.port, { portForwards: await forward() })], 'alt');
      await run('web', 'eigen', false);
      expect(await lose(server.dropConnections)).toBe('active');
      expect(server.passwords).toEqual(['alt', 'eigen', 'eigen']);
      expect(app.secretOf('L')).toBe('alt');
      right.password = 'neu';
      await app.editLogin('L', { secret: 'neu' });
      expect(await lose(server.dropConnections)).toBe('active');
      expect(server.passwords.at(-1)).toBe('neu');
    });

    it('does not take a former password of the login from an old tab, and none at all once that has a key', async () => {
      const right = { password: 'neu' };
      const server = await startServer(right);
      const { app, links, tunnels, lose } = startTunnels([hostAt('web', server.port, { portForwards: await forward() })], 'neu');
      const formerCopy = { ...app.host('web'), password: 'alt' };
      // It has been connected since the time of the former password.
      tunnels.startWithTerminal(formerCopy, await links.connect(app.host('web')), false);
      expect(await lose(server.dropConnections)).toBe('active');
      expect(server.passwords).toEqual(['neu', 'neu']);
      await app.editLogin('L', { authType: 'key', keyPath: path.join(fake.dir, 'weg') });
      expect(await lose(server.dropConnections)).toBe('login');
      expect(server.passwords).toEqual(['neu', 'neu']);
    });

    it('comes back with the typed password after its host was saved for another reason', async () => {
      const server = await startServer({ password: 'eigen' });
      const { app, run, lose } = startTunnels([hostAt('web', server.port, { portForwards: await forward() })], 'alt');
      await run('web', 'eigen', false);
      app.editHost('web', { favorite: true });
      expect(await lose(server.dropConnections)).toBe('active');
    });

    it('is guarded like others although it still knows a passphrase of its own', async () => {
      const servers = await Promise.all(Array.from({ length: 4 }, () => startServer({ password: 'eigen' })));
      const forwards = await Promise.all(servers.map(forward));
      const { app, tunnels } = startTunnels(servers.map(({ port }, index) => hostAt(`web${index}`, port, {
        loginId: undefined, password: 'eigen', passphrase: 'alter Satz', portForwards: forwards[index],
      })), 'vertippt');
      for (const { id } of app.hosts) await tunnels.start(app.host(id));
      for (const { id } of app.hosts) app.editHost(id, { loginId: 'L' });
      for (const server of servers) server.dropConnections();
      await soon(() => expect(tunnels.list().map(({ status }) => status).sort()).toEqual(['failed', 'failed', 'login', 'login']));
      expect(servers.flatMap(({ passwords }) => passwords).filter((password) => password === 'vertippt')).toHaveLength(2);
    });

    it('takes over a new password of the login of its jump host', async () => {
      const right = { password: 'neu' };
      const [tor, ziel] = [await startServer(right), await startServer({ password: 'z' })];
      const { app, run, lose } = startTunnels([
        hostAt('tor', tor.port), testHost(ziel.port, { id: 'ziel', password: 'z', jumpHostId: 'tor', portForwards: await forward() }),
      ], 'alt');
      await run('ziel', 'neu', 'login');
      right.password = 'neuer';
      await app.editLogin('L', { secret: 'neuer' });
      expect(await lose(tor.dropConnections)).toBe('active');
    });
  });
});
