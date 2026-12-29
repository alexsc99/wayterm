import fs from 'fs';
import os from 'os';
import path from 'path';
import type { BrowserWindow } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackupService } from '../electron/services/BackupService';
import { HostStore, type ImportedLogin } from '../electron/services/HostStore';
import { atomicWrite, encryptSecret, isSecureStorageAvailable } from '../electron/services/secretStorage';
import type { AssignmentLoss, LoginEdit, LoginSecret, SavedLogin, SSHHost, SSHKeyFile } from '../src/types';
import { applyHostEdit } from '../src/utils/hostEdit';
import {
  assignLogin, chooseLogin, describeLogin, findLogin, hostsWithSameData, keyName, sortLogins, type LoginDraft,
} from '../src/utils/logins';

/** This computer: the folder of the app, its keychain and the dialogs. */
const mac = vi.hoisted(() => ({ dir: '', key: 'this-mac', isUnlocked: true, backend: 'gnome_libsecret', askUser: vi.fn(() => 0), backup: '' }));
vi.mock('electron', () => ({
  app: { getPath: () => mac.dir, getVersion: () => '1.17.0' },
  dialog: {
    showMessageBoxSync: mac.askUser,
    showSaveDialog: async () => ({ canceled: false, filePath: mac.backup }),
    showOpenDialog: async () => ({ canceled: false, filePaths: [mac.backup] }),
  },
  safeStorage: {
    isEncryptionAvailable: () => mac.isUnlocked,
    getSelectedStorageBackend: () => mac.backend,
    encryptString: (text: string) => Buffer.from(`${mac.key}|${[...text].reverse().join('')}`),
    decryptString: (data: Buffer) => {
      const text = data.toString();
      if (!text.startsWith(`${mac.key}|`)) throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.');
      return [...text.slice(mac.key.length + 1)].reverse().join('');
    },
  },
}));

type FileName = 'hosts.json' | 'logins.json';
type LoginData = Pick<SSHHost, 'username' | 'authType' | 'password' | 'keyPath' | 'passphrase'>;

let root: string;
let store: HostStore;

/** Lets everything after it happen on another computer, where nothing is saved yet. */
function newMac(): void {
  mac.dir = fs.mkdtempSync(path.join(root, 'mac-'));
  mac.backup = path.join(mac.dir, 'sicherung.json');
  store = new HostStore();
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wayterm-logins-'));
  Object.assign(mac, { key: 'this-mac', isUnlocked: true, backend: 'gnome_libsecret' });
  mac.askUser.mockClear();
  newMac();
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

const fileOf = (name: FileName): string => path.join(mac.dir, name);
const read = (name: FileName): string => fs.readFileSync(fileOf(name), 'utf8');
const bothFiles = (): string[] => [read('hosts.json'), read('logins.json')];
const savedHosts = (): Record<string, unknown>[] => JSON.parse(read('hosts.json'));

const host = (id: string, details: Partial<SSHHost> = {}): SSHHost => ({
  id, label: id, hostname: `${id}.example`, port: 22, username: 'root', authType: 'password', createdAt: 1000, ...details,
});

// Every secret begins with the same word, by which it would be found in a file.
const ADMIN_LOGIN: LoginEdit = { name: 'Admin', username: 'admin', authType: 'password', secret: 'geheim-admin' };
const DEPLOY_LOGIN: LoginEdit = { name: 'Deploy', username: 'deploy', authType: 'key', keyPath: '/keys/deploy', secret: 'geheim-deploy' };

const ADMIN: LoginData = { username: 'admin', authType: 'password', password: 'geheim-admin' };
const DEPLOY: LoginData = { username: 'deploy', authType: 'key', keyPath: '/keys/deploy', passphrase: 'geheim-deploy' };
const OWN: LoginData = { username: 'root', authType: 'password', password: 'geheim-eigen' };
const ALL_DATA = { web: ADMIN, db: ADMIN, ci: DEPLOY, own: OWN };
/** What is left of it without the logins. */
const WITHOUT_LOGINS = { web: { ...ADMIN, password: undefined }, db: { ...ADMIN, password: undefined }, ci: { ...DEPLOY, passphrase: undefined }, own: OWN };

interface Ids {
  admin: string;
  deploy: string;
}

/** Two hosts with the password login, one with the key login and one with data of its own. */
function setUp(): Ids {
  const admin = store.saveLogin(ADMIN_LOGIN).id;
  const deploy = store.saveLogin(DEPLOY_LOGIN).id;
  store.saveHosts([host('web', { loginId: admin }), host('db', { loginId: admin, jumpHostId: 'web' }), host('ci', { loginId: deploy }), host('own', OWN)]);
  return { admin, deploy };
}

/** As it is after a restart. */
const reload = (): SSHHost[] => new HostStore().getHosts();
const find = (id: string, hosts = reload()): SSHHost => hosts.find((other) => other.id === id)!;

const loginData = ({ username, authType, password, keyPath, passphrase }: SSHHost): LoginData => ({ username, authType, password, keyPath, passphrase });
const dataById = (hosts = reload()): Record<string, LoginData> => Object.fromEntries(hosts.map((other) => [other.id, loginData(other)]));

/** Changes a saved login. Without a `secret` that stays as it is. */
const edit = (id: string, change: Partial<LoginEdit>, login = ADMIN_LOGIN) => store.saveLogin({ ...login, secret: undefined, id, ...change });

/** Lets `rename` decide about every file that is about to get its final name. */
function onWrite(rename: (name: string, temporary: string) => void): void {
  const { renameSync } = fs;
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    rename(path.basename(String(to)), String(from));
    renameSync(from, to);
  });
}

function failWriting(name: FileName): void {
  onWrite((other) => {
    if (other === name) throw new Error('kein Platz');
  });
}

/** What a version before 1.17 makes of the hosts when it saves one of them: it drops what it does not know, here the login. */
function saveInOlderVersion({ id, password, passphrase, ...change }: Partial<SSHHost>): void {
  const secrets = { ...(password ? { password: encryptSecret(password) } : {}), ...(passphrase ? { passphrase: encryptSecret(passphrase) } : {}) };
  const hosts = savedHosts().map(({ loginId: _loginId, ...known }) => (known.id === id ? { ...known, ...change, ...secrets } : known));
  fs.writeFileSync(fileOf('hosts.json'), JSON.stringify(hosts));
}

const imported = (id: string, login: LoginEdit = ADMIN_LOGIN): ImportedLogin => ({ ...login, id, createdAt: 5 });

describe('hosts with a login', () => {
  it.each<[string, (ids: Ids) => SSHHost[]]>([
    ['getHosts', () => store.getHosts()],
    ['saveHost', () => store.saveHost(host('own', OWN))],
    ['saveHosts', ({ admin }) => store.saveHosts([host('web', { loginId: admin, password: 'geheim-alt', keyPath: '/keys/alt', passphrase: 'geheim-alt' })])],
    ['saveHosts without a change', () => store.saveHosts([])],
    ['deleteHost', () => store.deleteHost('other')],
    ['deleteHost without an id', () => store.deleteHost('')],
    ['migrateHosts', () => store.migrateHosts([])],
    ['saveLogin', ({ admin }) => edit(admin, { name: 'Neu' }).hosts],
    ['saveLogin for a new one', () => store.saveLogin(ADMIN_LOGIN).hosts],
    ['saveLoginSecret', ({ admin }) => store.saveLoginSecret({ id: admin, username: 'admin', authType: 'password', secret: 'geheim-admin' }).hosts],
    ['saveLoginSecret for another account', ({ admin }) => store.saveLoginSecret({ id: admin, username: 'x', authType: 'password', secret: 'geheim' }).hosts],
    ['deleteLogin', () => store.deleteLogin(store.saveLogin(ADMIN_LOGIN).id).hosts],
    ['importAll', () => store.importAll([], [host('own', OWN)]).hosts],
    ['importAll with logins', () => store.importAll([imported('new')], []).hosts],
    ['importAll with both', () => store.importAll([imported('new')], [host('own', OWN)]).hosts],
  ])('have its data and nothing else in the list of %s', (_, call) => {
    const hosts = call(setUp());
    expect(dataById(hosts)).toEqual(ALL_DATA);
    expect(hosts).toEqual(reload());
  });

  it('have it whatever is saved in themselves', () => {
    setUp();
    const own = { username: 'alt', authType: 'key', keyPath: '/keys/alt', password: encryptSecret('geheim-alt'), passphrase: encryptSecret('geheim-alt') };
    fs.writeFileSync(fileOf('hosts.json'), JSON.stringify(savedHosts().map((other) => (other.loginId ? { ...other, ...own } : other))));
    expect(dataById()).toEqual(ALL_DATA);
    store.saveHost(host('new'));
    expect(read('hosts.json')).not.toContain('/keys/alt');
  });

  it('get only what the login has: no key, no passphrase and no password of their own shines through', () => {
    const { id: ask } = store.saveLogin({ ...ADMIN_LOGIN, secret: undefined });
    const { id: plainKey } = store.saveLogin({ ...DEPLOY_LOGIN, keyPath: undefined, secret: undefined });
    const leftovers = { password: 'geheim-alt', keyPath: '/keys/alt', passphrase: 'geheim-alt' };
    store.saveHosts([host('web', { loginId: ask, ...leftovers }), host('ci', { loginId: plainKey, ...leftovers })]);
    expect(dataById()).toEqual({ web: { username: 'admin', authType: 'password' }, ci: { username: 'deploy', authType: 'key' } });
  });

  it('are saved with user, kind and key, but without a secret, also after a change of the login', () => {
    const { admin, deploy } = setUp();
    // The interface sends whole hosts, with the secret of their login in them.
    store.saveHosts(reload());
    expect(savedHosts().slice(0, 3)).toEqual([
      host('web', { loginId: admin, username: 'admin' }),
      host('db', { loginId: admin, username: 'admin', jumpHostId: 'web' }),
      host('ci', { loginId: deploy, username: 'deploy', authType: 'key', keyPath: '/keys/deploy' }),
    ]);
    edit(admin, { username: 'boss', authType: 'key', keyPath: '/keys/boss', secret: 'geheim-boss' });
    expect(savedHosts()[0]).toEqual(host('web', { loginId: admin, username: 'boss', authType: 'key', keyPath: '/keys/boss' }));
    store.importAll([imported(deploy, { ...DEPLOY_LOGIN, keyPath: '/keys/datei' })], []);
    expect(savedHosts()[2].keyPath).toBe('/keys/datei');
  });

  it('keep everything that is not about the login', () => {
    const { admin } = setUp();
    const details: Partial<SSHHost> = {
      label: 'Webserver', port: 2222, jumpHostId: 'db', group: 'Kunde', color: 'violet', favorite: true, isProduction: true, agentForwarding: true,
      startupCommand: 'tmux', portForwards: [{ id: 'f', type: 'dynamic', bindPort: 1080 }],
    };
    store.saveHost(host('web', { ...details, loginId: admin }));
    expect(find('web')).toEqual(host('web', { ...details, loginId: admin, ...ADMIN }));
  });
});

describe('the files', () => {
  it('are private from the start and never hold a secret in clear text', () => {
    const contents: string[] = [];
    const modes = new Set<number>();
    onWrite((_, temporary) => {
      contents.push(fs.readFileSync(temporary, 'utf8'));
      modes.add(fs.statSync(temporary).mode & 0o777);
    });
    const { admin, deploy } = setUp();
    edit(admin, { secret: 'geheim-neu' });
    store.saveLoginSecret({ id: admin, username: 'admin', authType: 'password', secret: 'geheim-getippt' });
    store.saveHosts(assignLogin(reload(), ['web'], undefined));
    store.importAll([imported('new')], [host('new', { loginId: 'new', password: 'geheim-datei' })]);
    store.deleteLogin(deploy);
    expect(contents.length).toBeGreaterThan(6);
    // In base64 it would be no better.
    expect(contents.join('\n')).not.toMatch(/geheim|Z2VoZWlt/);
    // Windows has no such modes.
    if (process.platform !== 'win32') expect([...modes]).toEqual([0o600]);
    expect(fs.readdirSync(mac.dir).sort()).toEqual(['hosts.json', 'logins.json']);
  });

  it('are only there when there is something to save', () => {
    store.saveHost(host('own', OWN));
    expect(store.getLogins()).toEqual([]);
    expect(fs.readdirSync(mac.dir)).toEqual(['hosts.json']);
    newMac();
    store.saveLogin(ADMIN_LOGIN);
    expect(fs.readdirSync(mac.dir)).toEqual(['logins.json']);
  });

  it('do not have to be there, whatever is asked for', () => {
    expect(store.getLogins()).toEqual([]);
    expect(store.getLoginsWithSecrets()).toEqual([]);
    expect(() => store.assignmentLosses('gone', [])).toThrow('Diese Zugangsdaten gibt es nicht mehr.');
    expect(store.saveLoginSecret({ id: 'gone', username: 'admin', authType: 'password', secret: 'geheim' })).toEqual({ logins: [], hosts: [], affected: [] });
    expect(fs.readdirSync(mac.dir)).toEqual([]);
  });
});

describe('the interface', () => {
  it('gets the logins without their secrets and without the hosts that are noted there', () => {
    const { admin, deploy } = setUp();
    const { id: empty } = store.saveLogin({ name: 'Leer', username: 'root', authType: 'password', isDefault: true });
    expect(store.getLogins()).toEqual([
      { id: admin, name: 'Admin', username: 'admin', authType: 'password', hasSecret: true, createdAt: expect.any(Number) },
      { id: deploy, name: 'Deploy', username: 'deploy', authType: 'key', keyPath: '/keys/deploy', hasSecret: true, createdAt: expect.any(Number) },
      { id: empty, name: 'Leer', username: 'root', authType: 'password', hasSecret: false, isDefault: true, createdAt: expect.any(Number) },
    ]);
  });

  it('gets no secret as the answer to a change either', () => {
    const { admin, deploy } = setUp();
    const answers = [
      edit(admin, { secret: 'geheim-neu' }),
      store.saveLoginSecret({ id: admin, username: 'admin', authType: 'password', secret: 'geheim-neuer' }),
      store.deleteLogin(deploy),
    ];
    for (const { logins } of answers) expect(JSON.stringify(logins)).not.toMatch(/geheim|enc:|"secret"|hostIds|"web"/);
    expect(answers[2].logins).toEqual(store.getLogins());
  });

  it('leaves the secrets to the backup', () => {
    const { admin } = setUp();
    edit(admin, { secret: '' });
    expect(store.getLoginsWithSecrets().map(({ name, secret, hasSecret }) => [name, secret, hasSecret])).toEqual([
      ['Admin', undefined, false], ['Deploy', 'geheim-deploy', true],
    ]);
  });
});

describe('creating a login', () => {
  it('cleans its name and user, and does not take over a key for a password', () => {
    store.saveLogin({ ...ADMIN_LOGIN, name: '  Admin \n Web ', username: ' admin ', keyPath: '/keys/alt' });
    store.saveLogin({ ...DEPLOY_LOGIN, name: 'x'.repeat(100), keyPath: ' /keys/deploy ' });
    expect(store.getLogins()).toMatchObject([{ name: 'Admin Web', username: 'admin' }, { name: 'x'.repeat(60), keyPath: '/keys/deploy' }]);
    expect(store.getLogins()[0].keyPath).toBeUndefined();
  });

  it.each([{ name: ' \t' }, { username: ' ' }])('fails without a name or user: %j', (missing) => {
    const { admin } = setUp();
    const before = bothFiles();
    expect(() => store.saveLogin({ ...ADMIN_LOGIN, ...missing })).toThrow('Name und Benutzername dürfen nicht leer sein.');
    expect(() => edit(admin, missing)).toThrow('Name und Benutzername dürfen nicht leer sein.');
    expect(bothFiles()).toEqual(before);
  });

  it.each([' mit Leerzeichen ', 'enc:v1:kein Geheimtext', 'äöü€😀"\\\n', '0'])('gives its hosts exactly the password %j', (secret) => {
    const { id } = store.saveLogin({ ...ADMIN_LOGIN, secret });
    store.saveHost(host('web', { loginId: id }));
    expect(find('web').password).toBe(secret);
    expect(store.getLoginsWithSecrets()[0].secret).toBe(secret);
  });

  it('changes no host', () => {
    setUp();
    const { id, affected } = store.saveLogin({ ...ADMIN_LOGIN, username: 'root', secret: 'geheim-eigen' });
    expect(affected).toEqual([]);
    expect(dataById()).toEqual(ALL_DATA);
    expect(reload().filter(({ loginId }) => loginId === id)).toEqual([]);
  });
});

describe('changing a login', () => {
  const users = ['web', 'db'];

  it.each<{ what: string; change: Partial<LoginEdit>; data: LoginData; affected: string[] }>([
    { what: 'another name', change: { name: 'Neu' }, data: ADMIN, affected: [] },
    { what: 'the mark as default', change: { isDefault: true }, data: ADMIN, affected: [] },
    { what: 'the same password once more', change: { secret: 'geheim-admin' }, data: ADMIN, affected: [] },
    { what: 'another password', change: { secret: 'geheim-neu' }, data: { ...ADMIN, password: 'geheim-neu' }, affected: users },
    { what: 'no password', change: { secret: '' }, data: { username: 'admin', authType: 'password' }, affected: users },
    // The form says that the password is still there.
    { what: 'another user', change: { username: 'boss' }, data: { ...ADMIN, username: 'boss' }, affected: users },
    // It would be taken for the passphrase.
    { what: 'a key', change: { authType: 'key', keyPath: '/keys/a' }, data: { username: 'admin', authType: 'key', keyPath: '/keys/a' }, affected: users },
    {
      what: 'a key with a passphrase', change: { authType: 'key', keyPath: '/keys/a', secret: 'geheim-neu' },
      data: { username: 'admin', authType: 'key', keyPath: '/keys/a', passphrase: 'geheim-neu' }, affected: users,
    },
  ])('gives its hosts what it has by now: $what', ({ change, data, affected }) => {
    const { admin } = setUp();
    const [{ createdAt }] = store.getLogins();
    const result = edit(admin, change);
    expect(dataById()).toEqual({ ...ALL_DATA, web: data, db: data });
    expect(result).toEqual({ id: admin, logins: store.getLogins(), hosts: reload(), affected });
    expect(result.logins[0]).toMatchObject({ id: admin, createdAt, hasSecret: !!(data.password || data.passphrase) });
  });

  it.each<{ what: string; change: Partial<LoginEdit>; data: LoginData }>([
    { what: 'another user', change: { username: 'boss' }, data: { ...DEPLOY, username: 'boss' } },
    { what: 'another key', change: { keyPath: '/keys/neu' }, data: { username: 'deploy', authType: 'key', keyPath: '/keys/neu' } },
    {
      what: 'another key with its passphrase', change: { keyPath: '/keys/neu', secret: 'geheim-neu' },
      data: { ...DEPLOY, keyPath: '/keys/neu', passphrase: 'geheim-neu' },
    },
    { what: 'no key file', change: { keyPath: undefined }, data: { username: 'deploy', authType: 'key' } },
    { what: 'a password that is asked for', change: { authType: 'password' }, data: { username: 'deploy', authType: 'password' } },
    { what: 'a password', change: { authType: 'password', secret: 'geheim-neu' }, data: { username: 'deploy', authType: 'password', password: 'geheim-neu' } },
  ])('keeps a passphrase only for its own key: $what', ({ change, data }) => {
    const { deploy } = setUp();
    expect(edit(deploy, change, DEPLOY_LOGIN).affected).toEqual(['ci']);
    expect(dataById()).toEqual({ ...ALL_DATA, ci: data });
  });

  it('fails for one that was deleted meanwhile', () => {
    const { admin } = setUp();
    store.deleteLogin(admin);
    const before = bothFiles();
    expect(() => edit(admin, { secret: 'geheim-neu' })).toThrow('Diese Zugangsdaten gibt es nicht mehr.');
    expect(bothFiles()).toEqual(before);
  });
});

describe('the default for new hosts', () => {
  const defaults = (): string[] => store.getLogins().filter(({ isDefault }) => isDefault).map(({ name }) => name);

  it('is one login at most, and the former one loses nothing else', () => {
    const { admin, deploy } = setUp();
    edit(admin, { isDefault: true });
    expect(defaults()).toEqual(['Admin']);
    edit(deploy, { isDefault: true }, DEPLOY_LOGIN);
    expect(defaults()).toEqual(['Deploy']);
    store.saveLogin({ ...ADMIN_LOGIN, name: 'Neu', isDefault: true });
    expect(defaults()).toEqual(['Neu']);
    expect(dataById()).toEqual(ALL_DATA);
  });

  it('stays when another login or its secret is saved', () => {
    const { admin, deploy } = setUp();
    edit(admin, { isDefault: true });
    edit(deploy, { name: 'Neu' }, DEPLOY_LOGIN);
    store.saveLoginSecret({ id: admin, username: 'admin', authType: 'password', secret: 'geheim-neu' });
    expect(defaults()).toEqual(['Admin']);
  });

  it('is none if it is switched off or its login is deleted', () => {
    const { admin } = setUp();
    edit(admin, { isDefault: true });
    edit(admin, { isDefault: false });
    expect(defaults()).toEqual([]);
    edit(admin, { isDefault: true });
    store.deleteLogin(admin);
    expect(defaults()).toEqual([]);
  });
});

describe('hosts that are affected by a change', () => {
  it('are those with the login and all behind them, no matter how many hosts are in between', () => {
    const { id: admin } = store.saveLogin(ADMIN_LOGIN);
    const { id: deploy } = store.saveLogin(DEPLOY_LOGIN);
    store.saveHosts([
      host('gateway', { loginId: admin }),
      host('behind', { jumpHostId: 'gateway' }),
      host('far-behind', { jumpHostId: 'behind', loginId: deploy }),
      host('direct', { loginId: admin, jumpHostId: 'alone' }),
      host('alone', { loginId: deploy }),
      host('lost-gateway', { jumpHostId: 'deleted' }),
    ]);
    expect(edit(admin, { secret: 'geheim-neu' }).affected).toEqual(['gateway', 'behind', 'far-behind', 'direct']);
    expect(edit(deploy, { secret: 'geheim-neu' }, DEPLOY_LOGIN).affected).toEqual(['far-behind', 'direct', 'alone']);
  });

  it('are found although jump hosts lead in a circle', () => {
    const { id } = store.saveLogin(ADMIN_LOGIN);
    store.saveHosts([
      host('a', { jumpHostId: 'b' }), host('b', { jumpHostId: 'c' }), host('c', { jumpHostId: 'b' }),
      host('d', { jumpHostId: 'e' }), host('e', { jumpHostId: 'd', loginId: id }),
    ]);
    expect(edit(id, { secret: 'geheim-neu' }).affected).toEqual(['d', 'e']);
  });

  it('are named after an import as well', () => {
    const { admin } = setUp();
    const logins = [imported(admin, { ...ADMIN_LOGIN, secret: 'geheim-datei' }), imported('new', DEPLOY_LOGIN)];
    const { hosts, affected } = store.importAll(logins, [host('new', { loginId: 'new' })]);
    const changed = { ...ADMIN, password: 'geheim-datei' };
    expect(dataById(hosts)).toEqual({ ...ALL_DATA, web: changed, db: changed, new: DEPLOY });
    expect(affected.sort()).toEqual(['db', 'new', 'web']);
  });
});

describe('a secret that has worked', () => {
  const typed = (id: string, expected: Partial<LoginSecret> = {}): LoginSecret => ({
    id, username: 'admin', authType: 'password', secret: 'geheim-getippt', ...expected,
  });

  it('is saved for all hosts of the login', () => {
    const { admin, deploy } = setUp();
    edit(admin, { isDefault: true, secret: '' });
    const { logins, hosts, affected } = store.saveLoginSecret(typed(admin));
    expect(affected).toEqual(['web', 'db']);
    expect(logins[0]).toMatchObject({ id: admin, name: 'Admin', isDefault: true, hasSecret: true });
    store.saveLoginSecret(typed(deploy, { username: 'deploy', authType: 'key', keyPath: '/keys/deploy' }));
    const passwordData = { ...ADMIN, password: 'geheim-getippt' };
    expect(dataById(hosts)).toEqual({ ...ALL_DATA, web: passwordData, db: passwordData });
    expect(dataById()).toEqual({ ...dataById(hosts), ci: { ...DEPLOY, passphrase: 'geheim-getippt' } });
  });

  it('affects nobody if it is saved already', () => {
    expect(store.saveLoginSecret(typed(setUp().admin, { secret: 'geheim-admin' })).affected).toEqual([]);
  });

  it.each<[string, (ids: Ids) => string]>([
    ['another account', ({ admin }) => edit(admin, { username: 'boss' }).id],
    ['a key', ({ admin }) => edit(admin, { authType: 'key', keyPath: '/keys/a' }).id],
    ['nobody', ({ admin }) => {
      store.deleteLogin(admin);
      return admin;
    }],
  ])('does not get into a login that is for %s by now', (_, change) => {
    const id = change(setUp());
    const before = bothFiles();
    expect(store.saveLoginSecret(typed(id))).toEqual({ logins: store.getLogins(), hosts: reload(), affected: [] });
    expect(bothFiles()).toEqual(before);
  });

  it('does not get into a login with another key', () => {
    const { deploy } = setUp();
    edit(deploy, { keyPath: '/keys/neu' }, DEPLOY_LOGIN);
    store.saveLoginSecret(typed(deploy, { username: 'deploy', authType: 'key', keyPath: '/keys/deploy' }));
    expect(loginData(find('ci'))).toEqual({ username: 'deploy', authType: 'key', keyPath: '/keys/neu' });
  });
});

describe('deleting a login', () => {
  it('leaves its hosts all of its data as their own', () => {
    const { admin, deploy } = setUp();
    store.deleteLogin(admin);
    const { logins, hosts } = store.deleteLogin(deploy);
    expect(logins).toEqual([]);
    expect(hosts).toEqual([host('web', ADMIN), host('db', { ...ADMIN, jumpHostId: 'web' }), host('ci', DEPLOY), host('own', OWN)]);
    expect(reload()).toEqual(hosts);
  });

  it('does not touch hosts with another login, nor their file if nobody uses it', () => {
    const { admin } = setUp();
    store.deleteLogin(admin);
    expect(store.getLogins().map(({ name }) => name)).toEqual(['Deploy']);
    expect(find('ci').loginId).toBeDefined();
    const { id } = store.saveLogin(ADMIN_LOGIN);
    const before = read('hosts.json');
    store.deleteLogin(id);
    expect(read('hosts.json')).toBe(before);
  });

  it('works for one without a secret and for one that is gone already', () => {
    const { id } = store.saveLogin({ ...ADMIN_LOGIN, secret: undefined });
    store.saveHost(host('web', { loginId: id }));
    expect(store.deleteLogin(id)).toEqual({ logins: [], hosts: [host('web', { username: 'admin' })] });
    expect(store.deleteLogin(id)).toEqual({ logins: [], hosts: [host('web', { username: 'admin' })] });
  });
});

describe('what hosts would lose with a login', () => {
  const username = 'root';

  const secret = { losesSecret: true };
  const key = { authType: 'key', keyPath: '/keys/a' } as const;

  // What a host with the user `admin` would lose with a login with a password, and with one with a key.
  it.each<[string, Partial<SSHHost>, Partial<AssignmentLoss> | null, Partial<AssignmentLoss> | null]>([
    ['nothing of their own', {}, null, null],
    ['the same password', ADMIN, null, secret],
    ['another password', { password: 'geheim' }, secret, secret],
    ['the same password and a passphrase', { ...ADMIN, passphrase: 'geheim' }, secret, secret],
    ['another key without a passphrase', key, { losesSecret: false, keyPath: '/keys/a' }, { losesSecret: false, keyPath: '/keys/a' }],
    ['another key with its passphrase', { ...key, passphrase: 'geheim' }, { ...secret, keyPath: '/keys/a' }, { ...secret, keyPath: '/keys/a' }],
    ['the same key', { ...DEPLOY, username: 'admin' }, { ...secret, keyPath: '/keys/deploy' }, null],
    ['a password beside the same key', { ...DEPLOY, username: 'admin', password: 'geheim' }, { ...secret, keyPath: '/keys/deploy' }, secret],
    ['a key beside the same password', { ...ADMIN, keyPath: '/keys/a' }, { losesSecret: false, keyPath: '/keys/a' }, { ...secret, keyPath: '/keys/a' }],
    ['another user', { username }, { losesSecret: false, username }, { losesSecret: false, username }],
    ['another user with the same password', { ...ADMIN, username }, { losesSecret: false, username }, { losesSecret: true, username }],
    ['another user and password', { username, password: 'geheim' }, { losesSecret: true, username }, { losesSecret: true, username }],
  ])('with %s', (_, own, ...losses) => {
    const ids = [ADMIN_LOGIN, { ...DEPLOY_LOGIN, username: 'admin' }].map((login) => store.saveLogin(login).id);
    store.saveHost(host('web', { username: 'admin', ...own }));
    const expected = losses.map((loss) => (loss ? [{ hostId: 'web', ...loss }] : []));
    expect(ids.map((id) => store.assignmentLosses(id, ['web']))).toEqual(expected);
  });

  it('is not the secret of another login, only its user', () => {
    const { deploy } = setUp();
    const { id: other } = store.saveLogin({ ...ADMIN_LOGIN, name: 'Anderer', secret: 'geheim-anderer' });
    expect(store.assignmentLosses(other, ['web', 'ci'])).toEqual([{ hostId: 'ci', losesSecret: false, username: 'deploy' }]);
    expect(store.assignmentLosses(deploy, ['web', 'ci'])).toEqual([{ hostId: 'web', losesSecret: false, username: 'admin' }]);
  });

  it('is their own secret if their former login is gone', () => {
    const { admin } = setUp();
    store.saveHost(host('web', { ...ADMIN, loginId: 'gone', password: 'geheim' }));
    expect(store.assignmentLosses(admin, ['web'])).toEqual([{ hostId: 'web', losesSecret: true }]);
  });

  it('is every password if the login has none', () => {
    setUp();
    const { id } = store.saveLogin({ ...ADMIN_LOGIN, username: 'root', secret: undefined });
    expect(store.assignmentLosses(id, ['own'])).toEqual([{ hostId: 'own', losesSecret: true }]);
  });

  it('is only told for the hosts in question, without changing anything', () => {
    const { admin } = setUp();
    const before = bothFiles();
    expect(store.assignmentLosses(admin, ['web', 'own', 'deleted'])).toEqual([{ hostId: 'own', losesSecret: true, username: 'root' }]);
    expect(store.assignmentLosses(admin, [])).toEqual([]);
    expect(() => store.assignmentLosses('gone', ['own'])).toThrow('Diese Zugangsdaten gibt es nicht mehr.');
    expect(bothFiles()).toEqual(before);
  });
});

describe('a change that is interrupted', () => {
  /** The login data of all hosts after `change`, during which the app stops as soon as it has written `count` files. */
  function dataAfter(change: (ids: Ids) => unknown, count = Infinity): Record<string, LoginData> {
    newMac();
    const ids = setUp();
    let left = count;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    onWrite(() => {
      if (left-- <= 0) throw new Error('Absturz');
    });
    try {
      change(ids);
    } catch {
      // It is gone, and so is whatever it would have done next.
    }
    vi.restoreAllMocks();
    return dataById();
  }

  it.each<[string, (ids: Ids) => unknown]>([
    ['another password', ({ admin }) => edit(admin, { secret: 'geheim-neu' })],
    ['another user', ({ admin }) => edit(admin, { username: 'boss' })],
    ['a key instead of the password', ({ admin }) => edit(admin, { authType: 'key', keyPath: '/keys/a', secret: 'geheim-neu' })],
    ['deleting a login', ({ admin }) => store.deleteLogin(admin)],
    ['deleting one with a key', ({ deploy }) => store.deleteLogin(deploy)],
    ['a login for a host with data of its own', ({ admin }) => store.saveHosts(assignLogin(reload(), ['own'], admin))],
    ['another login', ({ deploy }) => store.saveHosts(assignLogin(reload(), ['web', 'db'], deploy))],
    ['data of their own', () => store.saveHosts(assignLogin(reload(), ['web', 'db', 'ci'], undefined))],
    ['an import', ({ admin }) => store.importAll(
      [imported(admin, { ...ADMIN_LOGIN, username: 'boss', secret: 'geheim-datei' }), imported('new', DEPLOY_LOGIN)], [host('own', { loginId: 'new' })]
    )],
  ])('leaves every host with all of its former or all of its new data: %s', (_, change) => {
    const [former, changed] = [dataAfter(change, 0), dataAfter(change)];
    expect(former).toEqual(ALL_DATA);
    for (const count of [1, 2, 3]) {
      for (const [id, data] of Object.entries(dataAfter(change, count))) {
        expect([former[id], changed[id]], `${id} after ${count} files`).toContainEqual(data);
      }
      expect(() => store.getLogins()).not.toThrow();
    }
  });

  it.each<[string, (ids: Ids) => unknown]>([
    ['changing a login', ({ admin }) => edit(admin, { username: 'boss', secret: 'geheim-neu', isDefault: true })],
    ['saving a secret', ({ admin }) => store.saveLoginSecret({ id: admin, username: 'admin', authType: 'password', secret: 'geheim-neu' })],
    ['deleting a login', ({ admin }) => store.deleteLogin(admin)],
    ['creating a login', () => store.saveLogin(ADMIN_LOGIN)],
    ['an import', ({ admin }) => store.importAll([imported(admin, DEPLOY_LOGIN), imported('new')], [host('new', { loginId: 'new' })])],
  ])('changes nothing at all if the hosts cannot be written: %s', (_, change) => {
    const ids = setUp();
    const before = [store.getLoginsWithSecrets(), reload()];
    failWriting('hosts.json');
    expect(() => change(ids)).toThrow('kein Platz');
    vi.restoreAllMocks();
    expect([store.getLoginsWithSecrets(), reload()]).toEqual(before);
    expect(fs.readdirSync(mac.dir).sort()).toEqual(['hosts.json', 'logins.json']);
  });

  it('is an error if the logins cannot be written, and the hosts stay usable', () => {
    const { admin } = setUp();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    failWriting('logins.json');
    expect(() => edit(admin, { secret: 'geheim-neu' })).toThrow('kein Platz');
    expect(() => store.saveLogin(ADMIN_LOGIN)).toThrow('kein Platz');
    expect(find('web').loginId).toBe(admin);
    expect(() => store.deleteLogin(admin)).toThrow('kein Platz');
    vi.restoreAllMocks();
    // It is still there, so they still belong to it.
    expect(find('web').loginId).toBe(admin);
    expect(dataById()).toEqual(ALL_DATA);
    expect(store.deleteLogin(admin).logins.map(({ name }) => name)).toEqual(['Deploy']);
    expect(dataById()).toEqual(ALL_DATA);
  });

  it.each<[string, SSHHost]>([['without an address', host('x', { hostname: ' ' })], ['that is none', null as unknown as SSHHost]])(
    'is also an import with a host %s: it brings no logins either', (_, invalid) => {
      const { admin } = setUp();
      const before = bothFiles();
      const logins = [imported('new'), imported(admin, DEPLOY_LOGIN)];
      expect(() => store.importAll(logins, [host('new', { loginId: 'new' }), invalid])).toThrow('Es wurde nichts gespeichert.');
      expect(bothFiles()).toEqual(before);
    }
  );

  it('does not harm the logins if the file of the hosts is damaged', () => {
    const { admin } = setUp();
    const logins = read('logins.json');
    fs.writeFileSync(fileOf('hosts.json'), '[{"id":');
    for (const change of [() => edit(admin, { secret: 'geheim-neu' }), () => store.saveLogin(ADMIN_LOGIN), () => store.deleteLogin(admin)]) {
      expect(change).toThrow('Die Hostdatei ist beschädigt');
    }
    expect(bothFiles()).toEqual(['[{"id":', logins]);
  });
});

describe('a damaged file with the logins', () => {
  const callsForLogins = ({ admin }: Ids): (() => unknown)[] => [
    () => store.getLogins(),
    () => store.getLoginsWithSecrets(),
    () => store.saveLogin(ADMIN_LOGIN),
    () => edit(admin, { secret: 'geheim-neu' }),
    () => store.saveLoginSecret({ id: admin, username: 'admin', authType: 'password', secret: 'geheim-neu' }),
    () => store.deleteLogin(admin),
    () => store.assignmentLosses(admin, ['own']),
    () => store.importAll([imported('new')], [host('new')]),
  ];
  /** `content` with one more login that lacks something. */
  const besideGoodOnes = (content: string, login: object): string =>
    JSON.stringify([...JSON.parse(content), { id: 'x', name: 'X', createdAt: 1, ...login }]);

  it.each<[string, (content: string) => string]>([
    ['that is empty', () => ''],
    ['that is cut off', (content) => content.slice(0, -10)],
    ['without a list', () => '{}'],
    ['with something else in the list', () => '[null]'],
    ['with a login without a user beside good ones', (content) => besideGoodOnes(content, { authType: 'password' })],
    ['with a login of an unknown kind beside good ones', (content) => besideGoodOnes(content, { username: 'x', authType: 'token' })],
  ])('%s is never overwritten, and the hosts go on without it', (_, damage) => {
    const ids = setUp();
    const good = read('logins.json');
    const damaged = damage(good);
    fs.writeFileSync(fileOf('logins.json'), damaged);
    const hosts = read('hosts.json');
    const message = `Die Datei mit den Zugangsdaten (${fileOf('logins.json')}) ist beschädigt und wurde nicht überschrieben.`;
    for (const call of callsForLogins(ids)) expect(call).toThrow(message);
    expect(read('hosts.json')).toBe(hosts);

    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(dataById()).toEqual(WITHOUT_LOGINS);
    store.saveHosts(reload().map((other) => ({ ...other, group: 'Neu' })));
    store.importAll([], [host('new', OWN)]);
    store.deleteHost('new');
    expect(dataById()).toEqual(WITHOUT_LOGINS);
    expect(read('logins.json')).toBe(damaged);

    // As soon as it is replaced by a good one, everything is as it was.
    fs.writeFileSync(fileOf('logins.json'), good);
    expect(dataById()).toEqual(ALL_DATA);
    expect(find('web')).toMatchObject({ loginId: ids.admin, group: 'Neu' });
  });

  it('is also one that cannot be opened', () => {
    const ids = setUp();
    const { readFileSync } = fs;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((name: fs.PathOrFileDescriptor, options?: BufferEncoding) => {
      if (name === fileOf('logins.json')) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return readFileSync(name, options);
    }) as typeof fs.readFileSync);
    for (const call of callsForLogins(ids)) expect(call).toThrow('nicht überschrieben');
    expect(dataById()).toEqual(WITHOUT_LOGINS);
    vi.restoreAllMocks();
    expect(dataById()).toEqual(ALL_DATA);
  });

  it('does not take a secret in clear text for one, and does not keep it', () => {
    const { admin } = setUp();
    const [first, ...others] = JSON.parse(read('logins.json'));
    fs.writeFileSync(fileOf('logins.json'), JSON.stringify([{ ...first, secret: 'geheim-klartext' }, ...others]));
    expect(store.getLogins()[0]).toMatchObject({ id: admin, hasSecret: false });
    expect(find('web').password).toBeUndefined();
    edit(admin, { name: 'Neu' });
    expect(read('logins.json')).not.toContain('geheim');
  });
});

describe('a secret that cannot be read', () => {
  const comesFromAnotherMac = (): void => void (mac.key = 'other-mac');
  const isLocked = (): void => void (mac.isUnlocked = false);
  const readableAgain = (): void => void Object.assign(mac, { key: 'this-mac', isUnlocked: true });

  let id: string;

  beforeEach(() => {
    ({ id } = store.saveLogin(ADMIN_LOGIN));
    store.saveHosts([host('web', { loginId: id }), host('db', { loginId: id })]);
  });

  describe.each([['from another computer', comesFromAnotherMac], ['in a locked keychain', isLocked]])('%s', (_, happens) => {
    it('is shown as such, and its hosts have none, without a dialog', () => {
      happens();
      expect(store.getLogins()).toMatchObject([{ id, username: 'admin', hasSecret: true, isUnreadable: true }]);
      expect(dataById()).toEqual({ web: WITHOUT_LOGINS.web, db: WITHOUT_LOGINS.db });
      expect(store.getLoginsWithSecrets()[0].secret).toBeUndefined();
      expect(mac.askUser).not.toHaveBeenCalled();
    });

    it('survives everything that is not about it', () => {
      happens();
      edit(id, { name: 'Neu', isDefault: true });
      expect(edit(id, { username: 'boss' }).affected).toEqual(['web', 'db']);
      store.saveLogin({ ...ADMIN_LOGIN, secret: undefined, isDefault: true });
      store.saveHosts([host('new'), host('web', { loginId: id, group: 'Neu' })]);
      store.saveHosts(assignLogin(reload(), ['db'], undefined));
      store.deleteHost('db');
      readableAgain();
      expect(loginData(find('web'))).toEqual({ ...ADMIN, username: 'boss' });
    });
  });

  it('is none for a host that has the same one, which would lose it', () => {
    store.saveHost(host('own', ADMIN));
    const [login] = JSON.parse(read('logins.json'));
    fs.writeFileSync(fileOf('logins.json'), JSON.stringify([{ ...login, secret: 'enc:v1:AAAA' }]));
    expect(store.assignmentLosses(id, ['own'])).toEqual([{ hostId: 'own', losesSecret: true }]);
  });

  it('can be replaced or deleted', () => {
    comesFromAnotherMac();
    expect(edit(id, { secret: 'geheim-neu' }).affected).toEqual(['web', 'db']);
    expect(store.getLogins()[0].isUnreadable).toBeUndefined();
    expect(loginData(find('web'))).toEqual({ ...ADMIN, password: 'geheim-neu' });
    readableAgain();
    edit(id, { secret: '' });
    expect(store.getLogins()[0]).toMatchObject({ hasSecret: false });
  });

  it('does not keep its login from being deleted if it will never be readable', () => {
    comesFromAnotherMac();
    expect(store.deleteLogin(id)).toEqual({ logins: [], hosts: [host('web', { username: 'admin' }), host('db', { username: 'admin' })] });
  });

  it('is not replaced while the keychain is locked, but logins without one can be saved', () => {
    isLocked();
    const before = bothFiles();
    for (const save of [
      () => edit(id, { secret: 'geheim-neu' }),
      () => store.saveLogin(ADMIN_LOGIN),
      () => store.saveLoginSecret({ id, username: 'admin', authType: 'password', secret: 'geheim-neu' }),
      () => store.importAll([imported('new')], []),
    ]) expect(save).toThrow('Sichere Speicherung ist nicht verfügbar. Zugangsdaten wurden nicht gespeichert.');
    expect(bothFiles()).toEqual(before);
    expect(store.saveLogin({ ...ADMIN_LOGIN, secret: undefined }).logins).toHaveLength(2);
  });

  it('is not lost if its login is deleted while the keychain is locked', () => {
    isLocked();
    try {
      store.deleteLogin(id);
    } catch {
      // To refuse it would be fine.
    }
    readableAgain();
    expect(dataById()).toEqual({ web: ADMIN, db: ADMIN });
  });

  it('is not missing in a backup without a word', async () => {
    comesFromAnotherMac();
    const exported = new BackupService(store).export({ settings: {}, password: 'Sicher genug 1' }, {} as BrowserWindow);
    expect(await exported.catch((error: Error) => error)).not.toEqual({ filePath: mac.backup, hostCount: 2 });
  });

  it('is not deleted by an import that only changes the name of its login', async () => {
    const logins = [{ ...store.getLogins()[0], name: 'Anderer Name' }];
    fs.writeFileSync(mac.backup, JSON.stringify({ format: 'wayterm-backup', version: 1, hosts: [], logins, settings: {} }));
    isLocked();
    const service = new BackupService(store);
    const preview = (await service.open({} as BrowserWindow))!;
    service.apply({ id: preview.id, onConflict: 'replace' });
    readableAgain();
    expect(dataById()).toEqual({ web: ADMIN, db: ADMIN });
  });
});

describe('hosts whose login is gone', () => {
  it('go on with its user and key, and with a secret that they get themselves', () => {
    setUp();
    fs.rmSync(fileOf('logins.json'));
    expect(store.getLogins()).toEqual([]);
    expect(dataById()).toEqual(WITHOUT_LOGINS);
    store.saveHosts([{ ...find('web'), password: 'geheim-getippt' }, { ...find('ci'), passphrase: 'geheim-getippt' }]);
    store.saveHost(host('new'));
    expect(loginData(find('web'))).toEqual({ ...ADMIN, password: 'geheim-getippt' });
    expect(loginData(find('ci'))).toEqual({ ...DEPLOY, passphrase: 'geheim-getippt' });
  });

  it('lose nothing if an old list with it is saved once more', () => {
    const { admin } = setUp();
    const former = reload();
    store.deleteLogin(admin);
    store.saveHosts(former.map((other) => ({ ...other, group: 'Neu' })));
    expect(dataById()).toEqual(ALL_DATA);
  });

  it('belong to it again as soon as it is back', () => {
    const { admin } = setUp();
    const logins = read('logins.json');
    fs.rmSync(fileOf('logins.json'));
    store.saveHosts(reload().map((other) => ({ ...other, group: 'Neu' })));
    fs.writeFileSync(fileOf('logins.json'), logins);
    expect(dataById()).toEqual(ALL_DATA);
    expect(find('web')).toMatchObject({ loginId: admin, group: 'Neu' });
  });

  it('keep a password that was typed since if a backup without passwords brings the login back', async () => {
    setUp();
    await new BackupService(store).export({ settings: {} }, {} as BrowserWindow);
    fs.rmSync(fileOf('logins.json'));
    const opened = find('web');
    store.saveHost(applyHostEdit(opened, opened, { ...opened, password: 'geheim-getippt' }));
    const service = new BackupService(store);
    const preview = (await service.open({} as BrowserWindow))!;
    service.apply({ id: preview.id, onConflict: 'keep' });
    expect(find('web').password).toBe('geheim-getippt');
  });
});

describe('after a version before 1.17 has saved the hosts', () => {
  it('nothing changes as long as there are no logins', () => {
    const hosts = [host('web', ADMIN), host('ci', { ...DEPLOY, password: 'geheim-sudo' }), host('ask')];
    store.saveHosts(hosts);
    saveInOlderVersion({ id: 'ask', group: 'Neu' });
    const before = read('hosts.json');
    expect(reload()).toEqual([hosts[0], hosts[1], { ...hosts[2], group: 'Neu' }]);
    expect(store.getLogins()).toEqual([]);
    expect(read('hosts.json')).toBe(before);
    expect(fs.readdirSync(mac.dir)).toEqual(['hosts.json']);
  });

  it('they belong to their logins again', () => {
    const { admin, deploy } = setUp();
    const before = reload();
    saveInOlderVersion({ id: 'own', group: 'Neu' });
    expect(savedHosts().filter(({ loginId }) => loginId)).toEqual([]);
    expect(reload()).toEqual(before.map((other) => (other.id === 'own' ? { ...other, group: 'Neu' } : other)));
    // And with the next change this is in the file again.
    store.saveHost(host('new'));
    expect(savedHosts().slice(0, 3).map(({ loginId }) => loginId)).toEqual([admin, admin, deploy]);
    expect(find('own').loginId).toBeUndefined();
  });

  it('get another password of the login, and keep it if the login is deleted', () => {
    const { admin, deploy } = setUp();
    saveInOlderVersion({ id: 'web', group: 'Neu' });
    expect(edit(admin, { secret: 'geheim-neu' }).affected).toEqual(['web', 'db']);
    saveInOlderVersion({ id: 'web', group: 'Neuer' });
    store.deleteLogin(admin);
    store.deleteLogin(deploy);
    const changed = { ...ADMIN, password: 'geheim-neu' };
    expect(dataById()).toEqual({ ...ALL_DATA, web: changed, db: changed });
  });

  it.each<Partial<SSHHost>>([
    { id: 'web', password: 'geheim-getippt' },
    { id: 'web', username: 'boss' },
    { id: 'web', authType: 'key', keyPath: '/keys/web' },
    { id: 'ci', passphrase: 'geheim-getippt' },
    { id: 'ci', authType: 'password', keyPath: undefined },
  ])('a host keeps what it was given there: %j', (change) => {
    setUp();
    const { password: _password, passphrase: _passphrase, loginId: _loginId, ...former } = find(change.id!);
    saveInOlderVersion(change);
    expect(find(change.id!)).toEqual({ ...former, ...change });
  });

  it('no login gets to a host that never had it', () => {
    setUp();
    // The user that the login has, but no password: that is to be asked for.
    store.saveHost(host('alone', { username: 'admin' }));
    saveInOlderVersion({ id: 'alone', group: 'Neu' });
    expect(find('alone')).toEqual(host('alone', { username: 'admin', group: 'Neu' }));
  });

  it('they get another user of their login', () => {
    const { admin } = setUp();
    saveInOlderVersion({ id: 'own', group: 'Neu' });
    // The app starts, and the user sees the hosts with their login.
    expect(find('web').loginId).toBe(admin);
    const { hosts, affected } = edit(admin, { username: 'boss' });
    expect(loginData(find('web', hosts))).toEqual({ ...ADMIN, username: 'boss' });
    expect(affected).toEqual(['web', 'db']);
  });

  it('a host belongs to its login again although its password was typed there', () => {
    const { admin } = setUp();
    saveInOlderVersion({ id: 'web', password: 'geheim-admin' });
    expect(find('web').loginId).toBe(admin);
  });

  it('a host keeps another key that was chosen for it there', () => {
    setUp();
    saveInOlderVersion({ id: 'ci', keyPath: '/keys/ci' });
    expect(loginData(find('ci'))).toEqual({ username: 'deploy', authType: 'key', keyPath: '/keys/ci' });
  });

  it('the password of a login does not get to another server', () => {
    setUp();
    saveInOlderVersion({ id: 'web', hostname: 'fremd.example' });
    expect(find('web').password).toBeUndefined();
  });
});

describe('a host that has left its login', () => {
  /** With the user of the login, but it is to be asked for the password every time. */
  const alone = host('web', { username: 'admin' });

  it('does not get it back, whatever is saved next', () => {
    const { admin } = setUp();
    store.saveHost(alone);
    expect(find('web')).toEqual(alone);
    store.saveHost(host('db', { loginId: admin }));
    edit(admin, { secret: 'geheim-neu' });
    saveInOlderVersion({ id: 'db', group: 'Neu' });
    expect(edit(admin, { secret: 'geheim-neuer' }).affected).toEqual(['db']);
    expect(find('web')).toEqual(alone);
  });

  it('does not get it back after it was deleted and imported again', () => {
    setUp();
    store.deleteHost('web');
    store.importAll([], [alone]);
    expect(find('web')).toEqual(alone);
  });

  it('has the data it was sent with, or that of its new login', () => {
    const { deploy } = setUp();
    store.saveHosts(assignLogin(reload(), ['web'], undefined));
    store.saveHosts(assignLogin(reload(), ['db'], deploy));
    expect(find('web')).toEqual(host('web', ADMIN));
    expect(find('db')).toEqual(host('db', { ...DEPLOY, loginId: deploy, jumpHostId: 'web' }));
  });

  it('does not get it back if that could not be noted', () => {
    setUp();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    failWriting('logins.json');
    store.saveHost(alone);
    expect(find('web')).toEqual(alone);
  });
});

describe('hosts from the time before the secure store', () => {
  it('are added beside those with a login, with data of their own', () => {
    setUp();
    const hosts = store.migrateHosts([host('old', { password: 'geheim-alt' })]);
    expect(dataById(hosts)).toEqual({ ...ALL_DATA, old: { ...OWN, password: 'geheim-alt' } });
    expect(hosts).toEqual(reload());
  });

  it('are the same as those with a login if nothing contradicts that', () => {
    setUp();
    const before = reload();
    expect(store.migrateHosts([host('web', ADMIN), host('db', { username: 'admin' })])).toEqual(before);
  });

  it('stay hosts of their own with another password or user, and the login does not change', () => {
    const { admin } = setUp();
    const legacy = [host('web', { ...ADMIN, password: 'geheim-alt' }), host('db', OWN)];
    const hosts = store.migrateHosts(legacy);
    expect(hosts.slice(0, 4)).toEqual(reload().slice(0, 4));
    expect(dataById(hosts)).toMatchObject(ALL_DATA);
    expect(hosts.slice(4)).toEqual(legacy.map((other) => ({ ...other, id: expect.any(String) })));
    expect(store.assignmentLosses(admin, hosts.slice(4).map(({ id }) => id))).toHaveLength(2);
    // Once more, because the browser cache could not be deleted.
    expect(store.migrateHosts(legacy)).toEqual(hosts);
  });

  it('get their passwords encrypted, while a host with a login loses a leftover', () => {
    const { admin } = setUp();
    fs.writeFileSync(fileOf('hosts.json'), JSON.stringify([host('web', { loginId: admin, password: 'geheim-alt' }), host('own', OWN)]));
    expect(dataById(store.getHosts())).toEqual({ web: ADMIN, own: OWN });
    expect(read('hosts.json')).not.toContain('geheim');
    expect(savedHosts()[0]).not.toHaveProperty('password');
  });

  it('keep a password that the login of the saved host lacks', () => {
    const { id } = store.saveLogin({ ...ADMIN_LOGIN, secret: undefined });
    store.saveHost(host('web', { loginId: id }));
    const hosts = store.migrateHosts([host('web', { ...ADMIN, password: 'geheim-alt' })]);
    expect(hosts.map(({ password }) => password)).toContain('geheim-alt');
  });
});

describe('logins in the interface', () => {
  const login = (id: string, details: Partial<SavedLogin> = {}): SavedLogin => ({
    id, name: id, username: 'admin', authType: 'password', hasSecret: true, createdAt: 1, ...details,
  });
  const key = (filePath: string, name: string): SSHKeyFile => ({ name, path: filePath, type: 'ed25519', hasPublic: true, isEncrypted: false });
  const keys = [key('/home/me/.ssh/id_work', 'Arbeit')];

  it('are sorted by name like people do it, and the list itself stays as it is', () => {
    const logins = ['web 10', 'Zeta', 'äpfel', 'Web 2', 'beta'].map((name) => login(name));
    expect(sortLogins(logins).map(({ name }) => name)).toEqual(['äpfel', 'beta', 'Web 2', 'web 10', 'Zeta']);
    expect(logins[0].name).toBe('web 10');
  });

  it('are found for a host, unless it has none or one that is gone', () => {
    const logins = [login('a'), login('b')];
    expect(findLogin(logins, host('web', { loginId: 'b' }))).toBe(logins[1]);
    for (const loginId of [undefined, 'gone', '']) expect(findLogin(logins, host('web', { loginId }))).toBeUndefined();
    expect(findLogin([], {})).toBeUndefined();
  });

  it.each<[Partial<SavedLogin>, string]>([
    [{}, 'Passwort gespeichert'],
    [{ hasSecret: false }, 'Passwortabfrage bei Verbindung'],
    [{ isUnreadable: true }, 'Passwort nicht lesbar, gib es neu ein'],
    [{ authType: 'key', keyPath: '/home/me/.ssh/id_work' }, 'Key: Arbeit'],
    [{ authType: 'key', keyPath: '/keys/other', hasSecret: false }, 'Key: other'],
    [{ authType: 'key' }, 'Key: SSH-Key'],
    [{ authType: 'key', isUnreadable: true }, expect.stringContaining('Passphrase nicht lesbar')],
  ])('are described in a few words: %j', (details, text) => {
    expect(describeLogin(login('a', details), keys)).toEqual(text);
  });

  it('are described in correct German: it is „die“ Passphrase', () => {
    expect(describeLogin(login('a', { authType: 'key', isUnreadable: true }), keys)).toBe('Passphrase nicht lesbar, gib sie neu ein');
  });

  it('show the name of a key, from the list or its file', () => {
    expect(['/home/me/.ssh/id_work', '~/.ssh/id_home', 'C:\\Users\\me\\.ssh\\id_pc', '', undefined].map((keyPath) => keyName(keyPath, keys)))
      .toEqual(['Arbeit', 'id_home', 'id_pc', 'SSH-Key', 'SSH-Key']);
  });

  describe('offer themselves to hosts', () => {
    const passwordDraft: LoginDraft = { username: ' admin ', authType: 'password', password: 'geheim' };
    const keyDraft: LoginDraft = { username: 'admin', authType: 'key', keyPath: '/keys/a' };
    const passwordHost = host('web', { username: 'admin', password: 'geheim' });
    const keyHost = host('web', { username: 'admin', authType: 'key', keyPath: '/keys/a' });
    const isOffered = (other: SSHHost, draft: LoginDraft): boolean => hostsWithSameData([other], [login('mine')], draft).length === 1;

    it.each<[string, SSHHost, LoginDraft, boolean]>([
      ['the same password', passwordHost, passwordDraft, true],
      ['another password', { ...passwordHost, password: 'geheim2' }, passwordDraft, false],
      ['another user', { ...passwordHost, username: 'Admin' }, passwordDraft, false],
      ['no password', { ...passwordHost, password: undefined }, passwordDraft, false],
      ['no password while none is typed', { ...passwordHost, password: undefined }, { ...passwordDraft, password: '' }, false],
      ['a passphrase beside the password', { ...passwordHost, passphrase: 'x' }, passwordDraft, false],
      ['the same key', keyHost, keyDraft, true],
      ['the same key and an empty passphrase', { ...keyHost, passphrase: undefined }, { ...keyDraft, passphrase: '' }, true],
      ['the same key and passphrase', { ...keyHost, passphrase: 'x' }, { ...keyDraft, passphrase: 'x' }, true],
      ['a passphrase that is not typed', { ...keyHost, passphrase: 'x' }, keyDraft, false],
      ['another key', { ...keyHost, keyPath: '/keys/b' }, keyDraft, false],
      ['a password beside the key', { ...keyHost, password: 'x' }, keyDraft, false],
      ['a password instead of the key', { ...passwordHost, keyPath: '/keys/a' }, keyDraft, false],
      ['a login already', { ...passwordHost, loginId: 'mine' }, passwordDraft, false],
      ['a login that is gone', { ...passwordHost, loginId: 'gone' }, passwordDraft, true],
    ])('with %s', (_, other, draft, expected) => {
      expect(isOffered(other, draft)).toBe(expected);
    });

    it('that lose nothing by it', () => {
      const drafts: LoginDraft[] = [passwordDraft, keyDraft, { ...keyDraft, passphrase: 'geheim' }];
      store.saveHosts(drafts.map((draft, index) => host(`h${index}`, { ...draft, username: 'admin' })));
      for (const { password, passphrase, ...draft } of drafts) {
        const twins = hostsWithSameData(reload(), store.getLogins(), { ...draft, password, passphrase });
        expect(twins).toHaveLength(1);
        const { id } = store.saveLogin({ name: 'Neu', ...draft, secret: password ?? passphrase });
        expect(store.assignmentLosses(id, twins.map((twin) => twin.id))).toEqual([]);
        store.saveHosts(assignLogin(reload(), twins.map((twin) => twin.id), id));
        expect(loginData(find(twins[0].id))).toEqual(loginData(twins[0]));
      }
    });

    it('but not to one that can also get in with a key', () => {
      expect(isOffered({ ...passwordHost, keyPath: '/keys/a' }, passwordDraft)).toBe(false);
    });
  });

  it('are given to hosts and taken from them, and whoever has them already is left out', () => {
    const hosts = [host('own', { password: 'x' }), host('a', { loginId: 'a' }), host('b', { loginId: 'b' }), host('other')];
    expect(assignLogin(hosts, ['own', 'a', 'b', 'deleted'], 'a')).toEqual([{ ...hosts[0], loginId: 'a' }, { ...hosts[2], loginId: 'a' }]);
    expect(assignLogin(hosts, ['own', 'a'], undefined)).toEqual([host('a')]);
    expect(hosts[1].loginId).toBe('a');
  });

  describe('chosen in the form of a host', () => {
    const logins = ['a', 'b'].map((id): SavedLogin => ({ id, name: id, username: id, authType: 'password', hasSecret: true, createdAt: 1 }));
    /** The host after these choices, one after the other, as it would be saved. */
    const choose = (opened: SSHHost, ...choices: (string | undefined | Partial<SSHHost>)[]): SSHHost => {
      const form = choices.reduce<SSHHost>(
        (value, choice) => ({ ...value, ...(typeof choice === 'object' ? choice : chooseLogin(value, opened, choice, logins)) }), opened
      );
      return applyHostEdit(opened, opened, form);
    };
    const shared = host('web', { ...ADMIN, loginId: 'a' });
    const own = host('web', OWN);

    it('do not leave their secret behind', () => {
      expect(choose(shared, undefined)).toEqual(host('web', { username: 'admin', password: '' }));
      expect(choose(shared, 'b', undefined).password).toBeFalsy();
      expect(choose(host('web', { ...DEPLOY, loginId: 'a' }), undefined).passphrase).toBeFalsy();
    });

    it('leave alone what was typed or saved for the host itself', () => {
      expect(choose(own, 'a', undefined)).toEqual(own);
      expect(choose(own, 'a', 'b', undefined)).toEqual(own);
      expect(choose(shared, undefined, { password: 'getippt' }).password).toBe('getippt');
      expect(choose(shared, undefined, { password: 'getippt' }, 'b', undefined).password).toBe('getippt');
    });

    it('can be chosen for a new host and changed again', () => {
      expect(chooseLogin({ loginId: 'a' }, null, undefined, logins)).toEqual({ loginId: undefined });
      expect(chooseLogin({}, null, 'a', logins)).toEqual({ loginId: 'a' });
    });

    it('leave a host its password if its former login is gone', () => {
      const opened = host('web', { ...OWN, loginId: 'gone' });
      expect(choose(opened, 'a', undefined).password).toBe(OWN.password);
    });
  });
});

describe('the secure storage', () => {
  it.each([['linux', 'gnome_libsecret', true], ['linux', 'basic_text', false], ['darwin', 'basic_text', true], ['win32', 'basic_text', true]] as const)(
    'counts on %s with %s: %s', (platform, backend, isSecure) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
      mac.backend = backend;
      expect(isSecureStorageAvailable()).toBe(isSecure);
      mac.isUnlocked = false;
      expect(isSecureStorageAvailable()).toBe(false);
    }
  );

  it('is on the disk before the file gets its name, so that the next one cannot overtake it', () => {
    const steps: string[] = [];
    const { fsyncSync, renameSync } = fs;
    vi.spyOn(fs, 'fsyncSync').mockImplementation((descriptor) => {
      steps.push('flush');
      fsyncSync(descriptor);
    });
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      steps.push('rename');
      renameSync(from, to);
    });
    atomicWrite(path.join(mac.dir, 'a.json'), 'ä');
    expect(steps).toEqual(['flush', 'rename']);
    expect(fs.readFileSync(path.join(mac.dir, 'a.json'), 'utf8')).toBe('ä');
  });

  it('writes a file as a whole, private and without remains, also into a new folder', () => {
    const file = path.join(mac.dir, 'neu', 'a.json');
    atomicWrite(file, 'eins');
    fs.chmodSync(file, 0o644);
    atomicWrite(file, 'zwei');
    expect(fs.readFileSync(file, 'utf8')).toBe('zwei');
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.dirname(file))).toEqual(['a.json']);
  });

  it.each(['writeFileSync', 'renameSync'] as const)('leaves the former file and nothing else if %s fails', (step) => {
    const file = path.join(mac.dir, 'a.json');
    atomicWrite(file, 'eins');
    vi.spyOn(fs, step).mockImplementation(() => {
      throw new Error('kein Platz');
    });
    expect(() => atomicWrite(file, 'zwei')).toThrow('kein Platz');
    vi.restoreAllMocks();
    expect(fs.readFileSync(file, 'utf8')).toBe('eins');
    expect(fs.readdirSync(mac.dir)).toEqual(['a.json']);
  });
});
