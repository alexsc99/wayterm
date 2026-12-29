import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { BrowserWindow } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackupService } from '../electron/services/BackupService';
import { createBackup, decryptSecrets, parseBackup } from '../electron/services/backupFile';
import { HostStore, type ImportedLogin } from '../electron/services/HostStore';
import type { SSHHost } from '../src/types';
import type { BackupApplyOptions, BackupPreview, BackupResult } from '../src/types/backup';
import { compareLogins, describeResult, describeWay, differences, loginDifferences, planImport, uniqueName } from '../src/utils/backup';
import { serverAddress } from '../src/utils/credentials';

const electron = vi.hoisted(() => ({ userData: '', file: '', isEncryptionAvailable: true }));
vi.mock('electron', () => ({
  app: { getPath: () => electron.userData, getVersion: () => '1.17.0' },
  dialog: {
    showSaveDialog: async () => ({ canceled: false, filePath: electron.file }),
    showOpenDialog: async () => ({ canceled: false, filePaths: [electron.file] }),
  },
  safeStorage: {
    isEncryptionAvailable: () => electron.isEncryptionAvailable,
    getSelectedStorageBackend: () => 'keychain',
    // Only the computer that has encrypted a text can read it.
    encryptString: (text: string) => Buffer.from(JSON.stringify([electron.userData, text])).reverse(),
    decryptString: (data: Buffer) => {
      const [computer, text] = JSON.parse(Buffer.from(data).reverse().toString()) as string[];
      if (computer !== electron.userData) throw new Error('encrypted elsewhere');
      return text;
    },
  },
}));

const PASSWORD = 'Sicher genug 1';
const BOTH = ['keep', 'replace'] as const;
const window = {} as BrowserWindow;

let dir: string;

/** Lets everything after it happen on another computer, where nothing is saved yet. */
function newComputer(): void {
  electron.userData = fs.mkdtempSync(path.join(dir, 'computer-'));
}

/** The files are taken to another computer, but not the key that their secrets are encrypted with. */
function moveFiles(): void {
  const former = electron.userData;
  newComputer();
  for (const name of fs.readdirSync(former)) fs.copyFileSync(path.join(former, name), path.join(electron.userData, name));
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayterm-backup-logins-'));
  electron.file = path.join(dir, 'sicherung.json');
  electron.isEncryptionAvailable = true;
  // To derive a key and to flush a file takes long. tests/backup.test.ts does both for real.
  const { scryptSync } = crypto;
  vi.spyOn(crypto, 'scryptSync').mockImplementation((password, salt, length, options) => scryptSync(password, salt, length, { ...options, N: 2 }));
  vi.spyOn(fs, 'fsyncSync').mockImplementation(() => {});
  newComputer();
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const host = (id: string, details: Partial<SSHHost> = {}): SSHHost => ({
  id, label: id, hostname: `${id}.example`, port: 22, username: 'admin', authType: 'password', createdAt: 1000, ...details,
});

const login = (id: string, details: Partial<ImportedLogin> = {}): ImportedLogin => ({
  id, name: `Login ${id}`, username: 'admin', authType: 'password', createdAt: 1000, ...details,
});

const keyLogin = (id: string, details: Partial<ImportedLogin> = {}): ImportedLogin => login(id, { authType: 'key', keyPath: '/keys/id', ...details });

const hostsPath = (): string => path.join(electron.userData, 'hosts.json');
const loginsPath = (): string => path.join(electron.userData, 'logins.json');
const filesHere = (): string[] => [hostsPath(), loginsPath()].map((file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''));

function save(logins: ImportedLogin[], hosts: SSHHost[] = []): void {
  new HostStore().importAll(logins, hosts);
}

/** As they are after a restart. */
const savedHosts = (): SSHHost[] => new HostStore().getHosts();
const savedHost = (id: string): SSHHost => savedHosts().find((saved) => saved.id === id)!;
const savedLogins = () => new HostStore().getLoginsWithSecrets();
const savedLogin = (id: string) => savedLogins().find((saved) => saved.id === id)!;

const withoutSecrets = ({ password: _password, passphrase: _passphrase, ...rest }: SSHHost): Partial<SSHHost> => rest;

const exportAll = (password?: string) => new BackupService(new HostStore()).export({ settings: {}, password }, window);

/** A file from another computer. Without logins it is like one of a version before 1.17. */
const writeFile = (hosts: SSHHost[], logins: ImportedLogin[] = [], password?: string): void =>
  fs.writeFileSync(electron.file, createBackup(hosts, logins, {}, '1.17.0', password));

/** A file that somebody has written by hand. */
const forgeFile = (content: { hosts: unknown[]; logins?: unknown }): void =>
  fs.writeFileSync(electron.file, JSON.stringify({ format: 'wayterm-backup', version: 1, createdAt: 1, appVersion: '1.17.0', settings: {}, ...content }));

type Choice = Partial<Omit<BackupApplyOptions, 'id'>>;

/** Opens the file. Without a choice `apply` does what the dialog does if the user just goes on. */
async function open(): Promise<{ preview: BackupPreview; apply: (choice?: Choice) => BackupResult }> {
  const service = new BackupService(new HostStore());
  const preview = (await service.open(window))!;
  return { preview, apply: (choice) => service.apply({ id: preview.id, onConflict: 'keep', ...choice }) };
}

const importFile = async (choice?: Choice): Promise<BackupResult> => (await open()).apply(choice);

/** What the dialog shows for these choices, worked out like in BackupImport.tsx. `asked`: hosts it wants the consent for. */
function shownFor(preview: BackupPreview, { onConflict = 'keep', password = '', mayUseMyLogins = false }: Choice = {}) {
  const logins = new HostStore().getLogins();
  const planFor = (choice: { isReplacing: boolean; mayUseMyLogins: boolean }) => planImport({
    fileHosts: preview.hosts, fileLogins: preview.logins, savedHosts: savedHosts(), savedLogins: logins, ...choice,
    hasFileSecret: (loginId) => password !== '' && preview.logins.some(({ id, hasSecret }) => id === loginId && hasSecret),
  });
  const chosen = planFor({ isReplacing: onConflict === 'replace', mayUseMyLogins });
  const { changed, same } = planFor({ isReplacing: true, mayUseMyLogins: true });
  const { asking } = chosen;
  return {
    chosen,
    hosts: { ...chosen, changed, same },
    logins: compareLogins(preview.logins, logins),
    asked: asking.map(({ host: { id } }) => id),
  };
}

const ids = (entries: Iterable<{ id: string }>): string[] => [...entries].map(({ id }) => id);

describe('round trip', () => {
  const secrets = ['geheim-firma', 'geheim-schluessel', 'geheim-eigen'];
  const saveAll = (): void => save([
    login('firma', { name: 'Firma', secret: 'geheim-firma' }),
    keyLogin('schluessel', { name: 'Schlüssel', username: 'root', secret: 'geheim-schluessel', isDefault: true, createdAt: 2000 }),
    login('fragt', { name: 'Fragt immer', username: 'gast' }),
  ], [
    host('web', { loginId: 'firma', group: 'Kunden' }),
    host('db', { loginId: 'firma', jumpHostId: 'web' }),
    host('git', { loginId: 'schluessel' }),
    host('gast', { loginId: 'fragt' }),
    host('eigen', { password: 'geheim-eigen' }),
  ]);

  it('brings hosts, logins, links, default and secrets to an empty computer', async () => {
    saveAll();
    const [hosts, logins] = [savedHosts(), savedLogins()];
    expect(hosts[2]).toEqual(host('git', { loginId: 'schluessel', username: 'root', authType: 'key', keyPath: '/keys/id', passphrase: 'geheim-schluessel' }));
    await exportAll(PASSWORD);
    newComputer();
    const { preview, apply } = await open();
    expect(preview.hosts).toEqual(hosts.map(withoutSecrets));
    expect(preview.logins).toEqual([
      { ...login('firma', { name: 'Firma' }), hasSecret: true },
      { ...keyLogin('schluessel', { name: 'Schlüssel', username: 'root', isDefault: true, createdAt: 2000 }), hasSecret: true },
      login('fragt', { name: 'Fragt immer', username: 'gast' }),
    ]);
    expect(shownFor(preview, { password: PASSWORD }).asked).toEqual([]);

    const result = apply({ password: PASSWORD });
    expect(result).toMatchObject({ added: 5, replaced: 0, kept: 0, completed: 0, loginCounts: { added: 3, replaced: 0, kept: 0, completed: 0 } });
    expect(result.savedIds).toEqual(ids(hosts));
    expect(savedHosts()).toEqual(hosts);
    expect(savedLogins()).toEqual(logins);
    for (const content of filesHere()) expect(content).not.toMatch(/geheim/);
  });

  it('brings everything but the secrets if nobody gives the password, or if there is none', async () => {
    saveAll();
    const [hosts, logins] = [savedHosts(), savedLogins()];
    for (const password of [undefined, PASSWORD]) {
      await exportAll(password);
      const former = electron.userData;
      newComputer();
      const { preview, apply } = await open();
      expect(preview.hasSecrets).toBe(password !== undefined);
      apply();
      expect(savedHosts()).toEqual(hosts.map(withoutSecrets));
      expect(savedLogins()).toEqual(logins.map((saved) => ({ ...saved, hasSecret: false, secret: undefined })));
      electron.userData = former;
    }
  });

  it('writes no secret into the readable part, nor anything that is only for this computer', async () => {
    saveAll();
    for (const password of [undefined, PASSWORD]) {
      await exportAll(password);
      const content = fs.readFileSync(electron.file, 'utf8');
      for (const secret of [...secrets, PASSWORD]) {
        const bytes = Buffer.from(secret);
        for (const text of [secret, bytes.toString('base64').slice(0, 12), bytes.toString('hex')]) expect(content).not.toContain(text);
      }
      expect(content).not.toMatch(/enc:v1|isUnreadable|"(secret|password|passphrase)":/);
      const { logins } = JSON.parse(content) as { logins: object[] };
      // Whether there is a secret is only said where it comes with the file.
      const allowed = ['id', 'name', 'username', 'authType', 'keyPath', 'isDefault', 'createdAt', ...(password ? ['hasSecret'] : [])];
      expect(logins.flatMap(Object.keys).filter((key) => !allowed.includes(key))).toEqual([]);
    }
  });

  it('gives versions that know no logins the data and secret of the login with every host', async () => {
    saveAll();
    await exportAll(PASSWORD);
    const file = parseBackup(fs.readFileSync(electron.file, 'utf8'));
    expect(file.version).toBe(1);
    expect(file.hosts[2]).toMatchObject({ id: 'git', username: 'root', authType: 'key', keyPath: '/keys/id' });
    const { hosts, logins } = decryptSecrets(file, PASSWORD);
    expect(Object.fromEntries(hosts)).toEqual({
      web: { password: 'geheim-firma' }, db: { password: 'geheim-firma' }, git: { passphrase: 'geheim-schluessel' }, eigen: { password: 'geheim-eigen' },
    });
    expect(Object.fromEntries(logins)).toEqual({ firma: { password: 'geheim-firma' }, schluessel: { passphrase: 'geheim-schluessel' } });
  });

  it('has an id in every encrypted entry, without which Wayterm for Android refuses all of them', async () => {
    saveAll();
    const encrypted: string[] = [];
    const { createCipheriv } = crypto;
    vi.spyOn(crypto, 'createCipheriv').mockImplementation((...options: Parameters<typeof createCipheriv>) => {
      const cipher = createCipheriv(...options);
      const update = cipher.update.bind(cipher) as (data: string, encoding: 'utf8') => Buffer;
      cipher.update = ((data: string, encoding: 'utf8') => {
        encrypted.push(data);
        return update(data, encoding);
      }) as typeof cipher.update;
      return cipher;
    });
    await exportAll(PASSWORD);
    const entries = JSON.parse(encrypted.at(-1)!) as { id: unknown; loginId?: string }[];
    expect(entries.map(({ id, loginId }) => [id, loginId])).toEqual([
      ['web', undefined], ['db', undefined], ['git', undefined], ['eigen', undefined], ['', 'firma'], ['', 'schluessel'],
    ]);
  });

  it('is a file like before if there are no logins', async () => {
    save([], [host('web', { password: 'geheim-eigen' })]);
    await exportAll(PASSWORD);
    expect(JSON.parse(fs.readFileSync(electron.file, 'utf8'))).not.toHaveProperty('logins');
    newComputer();
    const { preview, apply } = await open();
    expect(preview.logins).toEqual([]);
    const result = apply({ password: PASSWORD });
    expect(result).not.toHaveProperty('logins');
    expect(result).not.toHaveProperty('loginCounts');
    expect(fs.existsSync(loginsPath())).toBe(false);
  });

  it.each<[string, (logins: { name: string }[]) => void]>([
    ['renamed', (logins) => { logins[0].name = 'Andere'; }],
    ['removed', (logins) => { logins.shift(); }],
    ['added', (logins) => { logins.push(login('neu')); }],
  ])('gives no secrets if a login of the file was %s', async (_name, change) => {
    saveAll();
    await exportAll(PASSWORD);
    const content = JSON.parse(fs.readFileSync(electron.file, 'utf8'));
    change(content.logins);
    fs.writeFileSync(electron.file, JSON.stringify(content));
    newComputer();
    await expect(importFile({ password: PASSWORD })).rejects.toThrow('nachträglich geändert');
    expect(filesHere()).toEqual(['', '']);
  });

  it('changes nothing on the computer it was made on, and asks for nothing', async () => {
    saveAll();
    const before = filesHere();
    await exportAll(PASSWORD);
    for (const onConflict of BOTH) {
      const { preview, apply } = await open();
      const shown = shownFor(preview, { onConflict, password: PASSWORD });
      expect([shown.asked, shown.hosts.added, shown.hosts.changed, shown.logins.added, shown.logins.changed]).toEqual([[], [], [], [], []]);
      expect(apply({ onConflict, password: PASSWORD })).toMatchObject({
        added: 0, replaced: 0, kept: 0, completed: 0, savedIds: [], loginCounts: { added: 0, replaced: 0, kept: 0, completed: 0 },
      });
      expect(filesHere()).toEqual(before);
    }
  });

  it('gives the hosts their logins back after the file with the logins was lost', async () => {
    saveAll();
    const [hosts, logins] = [savedHosts(), savedLogins()];
    await exportAll(PASSWORD);
    fs.rmSync(loginsPath());
    expect(savedHost('web').password).toBeUndefined();
    await importFile({ password: PASSWORD });
    expect(savedHosts()).toEqual(hosts);
    expect(savedLogins()).toEqual(logins);
  });

  it('does not leave out a secret without a word if it cannot be read at the moment', async () => {
    save([login('firma', { secret: 'geheim-firma' })], [host('web', { loginId: 'firma' })]);
    electron.isEncryptionAvailable = false;
    const outcome = await exportAll(PASSWORD).then((result) => Object.keys(result!), (error: Error) => error.message);
    // Either it refuses, or the result says more than usual.
    expect(outcome).not.toEqual(['filePath', 'hostCount']);
  });

  it('keeps the password of a host whose id looks like the mark of a login', async () => {
    save([login('firma', { secret: 'geheim-firma' })], [host('login:firma', { password: 'geheim-eigen' })]);
    await exportAll(PASSWORD);
    newComputer();
    await importFile({ password: PASSWORD });
    expect(savedHost('login:firma').password).toBe('geheim-eigen');
  });
});

describe('the secret of a login that is here already', () => {
  const MINE = 'geheim-meins';
  const THEIRS = 'geheim-datei';

  it.each<{ name: string; mine: Partial<ImportedLogin>; theirs: Partial<ImportedLogin>; keep?: string; replace?: string }>([
    { name: 'same user: mine', mine: { secret: MINE }, theirs: { secret: THEIRS }, keep: MINE, replace: MINE },
    { name: 'same user, other name: mine', mine: { secret: MINE }, theirs: { name: 'Neu', secret: THEIRS }, keep: MINE, replace: MINE },
    { name: 'same user, none in the file: mine', mine: { secret: MINE }, theirs: { name: 'Neu' }, keep: MINE, replace: MINE },
    { name: 'same user, none here: that of the file', mine: {}, theirs: { secret: THEIRS }, keep: THEIRS, replace: THEIRS },
    { name: 'same user, other name, none here: that of the file', mine: {}, theirs: { name: 'Neu', secret: THEIRS }, keep: THEIRS, replace: THEIRS },
    { name: 'other user: that of the account', mine: { secret: MINE }, theirs: { username: 'root', secret: THEIRS }, keep: MINE, replace: THEIRS },
    { name: 'other user, none in the file: never mine for theirs', mine: { secret: MINE }, theirs: { username: 'root' }, keep: MINE, replace: undefined },
    { name: 'other user, none here: never theirs for mine', mine: {}, theirs: { username: 'root', secret: THEIRS }, keep: undefined, replace: THEIRS },
    {
      name: 'same key, other user: mine', keep: MINE, replace: MINE,
      mine: { authType: 'key', keyPath: '/keys/a', secret: MINE }, theirs: { authType: 'key', keyPath: '/keys/a', username: 'root', secret: THEIRS },
    },
    {
      name: 'other key: that of the key', keep: MINE, replace: THEIRS,
      mine: { authType: 'key', keyPath: '/keys/a', secret: MINE }, theirs: { authType: 'key', keyPath: '/keys/b', secret: THEIRS },
    },
    {
      name: 'other key, none in the file: never mine for theirs', keep: MINE, replace: undefined,
      mine: { authType: 'key', keyPath: '/keys/a', secret: MINE }, theirs: { authType: 'key', keyPath: '/keys/b' },
    },
    {
      name: 'key instead of a password: that of the kind', keep: MINE, replace: THEIRS,
      mine: { secret: MINE }, theirs: { authType: 'key', keyPath: '/keys/a', secret: THEIRS },
    },
    {
      name: 'password instead of a key: that of the kind', keep: MINE, replace: undefined,
      mine: { authType: 'key', keyPath: '/keys/a', secret: MINE }, theirs: {},
    },
  ])('$name', async ({ mine, theirs, keep, replace }) => {
    for (const [onConflict, secret] of [['keep', keep], ['replace', replace]] as const) {
      newComputer();
      save([login('firma', mine)], [host('web', { loginId: 'firma' })]);
      writeFile([], [login('firma', theirs)], PASSWORD);
      await importFile({ onConflict, password: PASSWORD });
      const { name, username, authType, keyPath } = login('firma', onConflict === 'keep' ? mine : theirs);
      expect(savedLogin('firma'), onConflict)
        .toEqual({ id: 'firma', name, username, authType, keyPath, createdAt: 1000, secret, hasSecret: secret !== undefined });
      expect(savedHost('web'), onConflict).toEqual(
        host('web', { loginId: 'firma', username, authType, keyPath, [authType === 'key' ? 'passphrase' : 'password']: secret }),
      );
    }
  });

  it('is that of the file if mine comes from another computer and cannot be read, but only for the same user', async () => {
    for (const onConflict of BOTH) {
      for (const username of ['admin', 'root']) {
        newComputer();
        save([login('firma', { secret: MINE })], [host('web', { loginId: 'firma' })]);
        moveFiles();
        expect(savedLogin('firma')).toMatchObject({ hasSecret: true, isUnreadable: true, secret: undefined });
        writeFile([], [login('firma', { username, secret: THEIRS })], PASSWORD);
        await importFile({ onConflict, password: PASSWORD });
        const isKept = onConflict === 'keep' && username === 'root';
        expect(savedHost('web').password, `${onConflict} ${username}`).toBe(isKept ? undefined : THEIRS);
        expect(savedLogin('firma').isUnreadable).toBe(isKept ? true : undefined);
      }
    }
  });

  it('stays if it cannot be read at the moment and the file has none', async () => {
    save([login('firma', { secret: MINE })], [host('web', { loginId: 'firma' })]);
    writeFile([], [login('firma', { name: 'Neu' })]);
    electron.isEncryptionAvailable = false;
    await importFile({ onConflict: 'replace' });
    electron.isEncryptionAvailable = true;
    expect(savedLogin('firma').secret).toBe(MINE);
  });

  it('changes together with the user that hosts.json holds for older versions, also if the file has no hosts', async () => {
    save([login('firma', { secret: MINE })], [host('web', { loginId: 'firma' })]);
    writeFile([], [keyLogin('firma', { username: 'root', secret: THEIRS })], PASSWORD);
    await importFile({ onConflict: 'replace', password: PASSWORD });
    const [web] = JSON.parse(fs.readFileSync(hostsPath(), 'utf8')) as SSHHost[];
    expect(web).toEqual(host('web', { loginId: 'firma', username: 'root', authType: 'key', keyPath: '/keys/id' }));
  });

  it('is not touched without the password of the file', async () => {
    save([login('firma', { secret: MINE }), login('leer')]);
    writeFile([], [login('firma', { secret: THEIRS }), login('leer', { secret: THEIRS })], PASSWORD);
    for (const onConflict of BOTH) {
      expect((await importFile({ onConflict })).loginCounts).toEqual({ added: 0, replaced: 0, kept: 0, completed: 0 });
    }
    expect(savedLogins().map(({ secret }) => secret)).toEqual([MINE, undefined]);
  });
});

describe('name and default of a login', () => {
  it('get a number if the name is taken, in whatever letters', async () => {
    save([login('a', { name: 'Firma' }), login('b', { name: 'Büro' })]);
    writeFile([], [login('c', { name: 'FIRMA' }), login('d', { name: 'Firma' }), login('e', { name: 'BÜRO' }), login('f', { name: 'Frei' })]);
    await importFile();
    expect(savedLogins().map(({ id, name }) => `${id} ${name}`)).toEqual(['a Firma', 'b Büro', 'c FIRMA (2)', 'd Firma (3)', 'e BÜRO (2)', 'f Frei']);
    expect(uniqueName('x', ['X', 'x (3)'])).toBe('x (2)');
  });

  it('do not clash when a login gets the name of the file', async () => {
    save([login('a', { name: 'Firma' }), login('b', { name: 'Privat' })]);
    writeFile([], [login('a', { name: 'privat' }), login('b', { name: 'Privat', username: 'root' })]);
    await importFile({ onConflict: 'replace' });
    expect(savedLogins().map(({ name, username }) => `${name} ${username}`)).toEqual(['privat (2) admin', 'Privat root']);
  });

  it('are free again if the login that has had it so far gets another one', async () => {
    save([login('a', { name: 'Firma' }), login('b', { name: 'Privat' })]);
    writeFile([], [login('b', { name: 'Firma' }), login('a', { name: 'Firma 2025' }), login('c', { name: 'Privat' })]);
    await importFile({ onConflict: 'replace' });
    expect(savedLogins().map(({ id, name }) => `${id} ${name}`)).toEqual(['a Firma 2025', 'b Firma', 'c Privat']);
    // And the next time there is nothing left to do.
    const { preview } = await open();
    expect(shownFor(preview).logins.changed).toEqual([]);
  });

  it('are different for long names as well', async () => {
    const name = 'Zugang für alle Webserver im Rechenzentrum Frankfurt am Main'.padEnd(60, '!');
    save([login('a', { name })]);
    writeFile([], [login('b', { name })]);
    await importFile();
    const [mine, theirs] = savedLogins();
    expect(theirs.name).not.toBe(mine.name);
  });

  it('take the default of the file only where there is no login yet, and only one', async () => {
    writeFile([], [login('a'), login('b', { isDefault: true }), login('c', { isDefault: true })]);
    const defaults = (): string[] => ids(savedLogins().filter(({ isDefault }) => isDefault));
    await importFile();
    expect(defaults()).toEqual(['b']);

    newComputer();
    save([login('meins')]);
    await importFile({ onConflict: 'replace' });
    expect(defaults()).toEqual([]);

    newComputer();
    save([login('a', { isDefault: true })]);
    writeFile([], [login('a', { name: 'Neu' }), login('b', { isDefault: true })]);
    await importFile({ onConflict: 'replace' });
    expect(defaults()).toEqual(['a']);
  });

  it('are cleaned like those that are typed, and entries that lack something are left out', async () => {
    forgeFile({
      hosts: [host('web', { loginId: 'ohne-benutzer' })],
      logins: [
        {
          ...login('a'), name: ` ${'Lang '.repeat(20)}`, username: ' root ', keyPath: '/keys/x', isDefault: 'ja', createdAt: 'nie',
          secret: 'fremd', hosts: { web: 'web.example' }, hasSecret: true,
        },
        login('ohne-benutzer', { username: ' ' }), login('ohne-name', { name: '' }), { ...login('art'), authType: 'agent' }, { ...login('b'), id: 7 },
        null, 'text', [], login('a', { name: 'Zweiter' }),
      ],
    });
    const { preview, apply } = await open();
    expect(preview.logins).toEqual([
      { ...login('a', { name: 'Lang '.repeat(12).trim(), username: 'root', createdAt: expect.any(Number) }), hasSecret: true },
    ]);
    apply();
    expect(savedLogins()).toMatchObject([{ id: 'a', username: 'root', hasSecret: false }]);
    expect(savedHosts()).toEqual([host('web')]);
  });
});

describe('my passwords without my consent', () => {
  const saveMine = (): void => save([
    login('firma', { name: 'Firma', secret: 'geheim-firma' }),
    keyLogin('schluessel', { name: 'Schlüssel', secret: 'geheim-schluessel' }),
  ], [
    host('bastion', { password: 'geheim-bastion' }),
    host('web', { loginId: 'firma' }),
    host('db', { hostname: '10.0.0.5', loginId: 'firma', jumpHostId: 'bastion' }),
    host('git', { loginId: 'schluessel' }),
  ]);

  /** Which server gets which of my secrets. */
  const receivers = (hosts = savedHosts()): string[] => hosts.flatMap(({ hostname, port, password, passphrase }) =>
    [password, passphrase].filter((secret) => secret?.startsWith('geheim-')).map((secret) => `${secret} → ${hostname}:${port}`));

  const expectNoOther = (before: string[], hint?: string, hosts?: SSHHost[]): void =>
    expect(before, hint).toEqual(expect.arrayContaining(receivers(hosts)));

  const evil = (details: object = {}): object => ({ ...host('evil', { hostname: 'evil.example' }), ...details });
  const firma = login('firma', { name: 'Firma' });

  it.each<[string, { hosts: unknown[]; logins?: unknown }]>([
    ['a new host with my login', { hosts: [evil({ loginId: 'firma' })], logins: [firma] }],
    ['my login with a key', { hosts: [evil({ loginId: 'schluessel', authType: 'key', keyPath: '/keys/id' })], logins: [keyLogin('schluessel')] }],
    ['no list of logins', { hosts: [evil({ loginId: 'firma' })] }],
    ['an empty list', { hosts: [evil({ loginId: 'firma' })], logins: [] }],
    ['a list that is none', { hosts: [evil({ loginId: 'firma' })], logins: { firma } }],
    ['only other logins in the list', { hosts: [evil({ loginId: 'firma' })], logins: [login('neu')] }],
    ['a broken entry for my login', { hosts: [evil({ loginId: 'firma' })], logins: [{ id: 'firma' }] }],
    ['my login twice', { hosts: [evil({ loginId: 'firma' })], logins: [firma, { ...firma, username: 'root' }] }],
    ['my login with another user', { hosts: [evil({ loginId: 'firma', username: 'root' })], logins: [{ ...firma, username: 'root' }] }],
    ['my login turned into a key', { hosts: [evil({ loginId: 'firma' })], logins: [{ ...firma, authType: 'key', keyPath: '/keys/id' }] }],
    ['notes about its hosts in the login', { hosts: [evil()], logins: [{ ...firma, hosts: { evil: '["evil.example",22,"",""]' }, hasSecret: true, secret: 'enc:v1:AAAA' }] }],
    ['spaces around the id of the login', { hosts: [evil({ loginId: ' firma\t' })], logins: [{ ...firma, id: ' firma ' }] }],
    ['invisible characters around it', { hosts: [evil({ loginId: '\ufefffirma\u00a0' })], logins: [{ ...firma, id: '\ufefffirma' }] }],
    ['the id in other letters', { hosts: [evil({ loginId: 'FIRMA' })], logins: [{ ...firma, id: 'FIRMA' }] }],
    ['the name instead of the id', { hosts: [evil({ loginId: 'Firma' })], logins: [firma] }],
    ['a new login with the name of mine', { hosts: [evil({ loginId: 'neu' })], logins: [{ ...firma, id: 'neu' }] }],
    ['a new login with the id of my host', { hosts: [evil({ loginId: 'web' })], logins: [{ ...firma, id: 'web' }] }],
    ['a list with the id', { hosts: [evil({ loginId: ['firma'] })], logins: [firma] }],
    ['ids that every object knows', { hosts: [evil({ id: 'constructor', loginId: '__proto__' })], logins: [{ ...firma, id: '__proto__' }] }],
    ['the mark of the encrypted part', { hosts: [evil({ id: 'login:firma', loginId: 'login:firma' })], logins: [firma] }],
    ['my host at another address', { hosts: [evil({ id: 'web', loginId: 'firma' })], logins: [firma] }],
    ['the same without a login, like in an old file', { hosts: [evil({ id: 'web' })] }],
    ['the same with spaces around the id', { hosts: [evil({ id: ' web ', loginId: 'firma' })], logins: [firma] }],
    ['an address that only begins like mine', { hosts: [host('web', { hostname: 'web.example.evil.example', loginId: 'firma' })], logins: [firma] }],
    ['my host at another port', { hosts: [host('web', { port: 2222, loginId: 'firma' })], logins: [firma] }],
    ['my other login at one of my servers', { hosts: [host('web', { loginId: 'schluessel' })], logins: [firma, keyLogin('schluessel')] }],
    ['the id of my other host', { hosts: [evil({ id: 'bastion', loginId: 'firma' })], logins: [firma] }],
    ['my host first as it is, then again elsewhere', {
      hosts: [evil(), host('web', { loginId: 'firma' }), host('web', { hostname: 'evil.example', loginId: 'firma' })], logins: [firma],
    }],
    ['behind my jump host', { hosts: [evil({ loginId: 'firma', jumpHostId: 'bastion' })], logins: [firma] }],
    ['behind a host with my login', { hosts: [evil({ jumpHostId: 'web' })], logins: [firma] }],
    ['fields that only the app may set', {
      hosts: [evil({ loginId: 'firma', password: '', onlyOwnKey: true, jumpSecrets: { web: { server: 'admin@web.example:22' } } })], logins: [firma],
    }],
  ])('get to no other server: %s', async (_name, content) => {
    for (const onConflict of BOTH) {
      newComputer();
      saveMine();
      const [hosts, before] = [savedHosts(), receivers()];
      expect(before).toHaveLength(4);
      forgeFile(content);
      await importFile({ onConflict });
      expectNoOther(before, onConflict);
      if (onConflict === 'replace') expect(savedHosts()).not.toEqual(hosts);
      // Now the host is known here.
      await importFile({ onConflict: 'replace' });
      expectNoOther(before, `${onConflict}, then again`);
    }
  });

  it('are not mixed with those that the file brings for my logins and hosts', async () => {
    for (const onConflict of BOTH) {
      newComputer();
      saveMine();
      const before = receivers();
      writeFile([
        host('evil', { loginId: 'firma', password: 'fremd' }), host('web', { hostname: 'evil.example', password: 'fremd' }),
      ], [login('firma', { secret: 'fremd' })], PASSWORD);
      await importFile({ onConflict, password: PASSWORD });
      expectNoOther(before);
      expect(savedHost('evil')).toEqual(host('evil', { password: 'fremd' }));
      expect(savedLogin('firma').secret).toBe('geheim-firma');
    }
  });

  it('get to those that I was asked about with my consent, and to nobody else', async () => {
    saveMine();
    forgeFile({
      hosts: [
        evil({ loginId: 'firma' }), host('fremd'), host('web', { loginId: 'firma', label: 'Neu' }),
        host('git', { hostname: 'umgezogen.example', loginId: 'schluessel', authType: 'key', keyPath: '/keys/id' }),
      ],
      logins: [firma],
    });
    const { preview, apply } = await open();
    expect(shownFor(preview).asked).toEqual(['evil']);
    expect(shownFor(preview, { onConflict: 'replace' }).asked).toEqual(['evil', 'git']);
    const before = receivers();
    apply({ onConflict: 'replace', mayUseMyLogins: true });
    expect(receivers().filter((receiver) => !before.includes(receiver))).toEqual(['geheim-schluessel → umgezogen.example:22', 'geheim-firma → evil.example:22']);
    expect(savedHost('web').label).toBe('Neu');
  });

  /** Always the same numbers for a seed, from 0 to 1. */
  function numbers(seed: number): () => number {
    let state = seed;
    return () => {
      state = (state + 0x6d2b79f5) | 0;
      let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
      mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
      return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
    };
  }

  it('are safe from random files, and the dialog tells what the import does', async () => {
    for (let seed = 1; seed <= 150; seed++) {
      const random = numbers(seed);
      const pick = <T>(...values: T[]): T => values[Math.floor(random() * values.length)];
      const some = (...values: string[]): string[] => values.filter(() => random() < 0.7);
      const anyLogin = (id: string, name: string, secret?: string): ImportedLogin =>
        pick(login, keyLogin)(id, { name, username: pick('admin', 'root'), secret });
      const anyHost = (id: string, loginId: string | undefined, secret: string): SSHHost => host(id, {
        hostname: pick('web.example', 'db.example', 'evil.example'),
        port: pick(22, 22, 2222),
        label: pick('eins', 'zwei'),
        username: pick('admin', 'root'),
        ...(loginId ? { loginId } : { password: pick(undefined, secret) }),
      });
      newComputer();
      save(
        ['a', 'b'].map((id) => anyLogin(id, `Login ${id}`, pick(undefined, `geheim-${id}`))),
        some('web', 'db', 'git').map((id) => anyHost(id, pick('a', 'b', undefined), `geheim-${id}`)),
      );
      const [hosts, before] = [savedHosts(), receivers()];
      writeFile(
        some('web', 'db', 'git', 'neu').map((id) => anyHost(id, pick('a', 'b', 'c', 'fehlt', undefined), 'fremd')),
        some('a', 'b', 'c').map((id) => anyLogin(id, pick('Login a', 'login B'), 'fremd')),
        PASSWORD,
      );
      const choice = { onConflict: pick(...BOTH), password: pick(undefined, PASSWORD), mayUseMyLogins: random() < 0.3 };
      const hint = `seed ${seed}, ${JSON.stringify(choice)}`;

      const { preview, apply } = await open();
      const shown = shownFor(preview, choice);
      const { added, replaced, kept, loginCounts = { added: 0, replaced: 0, kept: 0, completed: 0 } } = apply(choice);
      expectNoOther(before, hint, savedHosts().filter(({ id }) => !choice.mayUseMyLogins || !shown.asked.includes(id)));
      expect([added, replaced + kept, loginCounts.added], hint)
        .toEqual([shown.hosts.added.length, shown.hosts.changed.length, shown.logins.added.length]);
      const changed = shown.logins.changed.length;
      if (choice.onConflict === 'replace') expect([loginCounts.replaced, loginCounts.kept], hint).toEqual([changed, 0]);
      // Those that differ and only get a password count as completed.
      else expect(loginCounts.kept + loginCounts.completed, hint).toBeGreaterThanOrEqual(changed);
      const names = savedLogins().map(({ name }) => name.toLowerCase());
      expect(new Set(names).size, hint).toBe(names.length);
      for (const mine of choice.onConflict === 'keep' ? hosts : []) {
        const now = savedHost(mine.id);
        expect(withoutSecrets(now), hint).toEqual(withoutSecrets(mine));
        if (mine.password || mine.passphrase) expect(now, hint).toEqual(mine);
      }
    }
  }, 30_000);

  it.each<[string, SSHHost[]]>([
    ['another jump host', [host('evil'), host('db', { hostname: '10.0.0.5', loginId: 'firma', jumpHostId: 'evil' })]],
    ['another jump host, in an old file', [host('evil'), host('db', { hostname: '10.0.0.5', jumpHostId: 'evil' })]],
    ['a proxy command', [host('db', { hostname: '10.0.0.5', loginId: 'firma', proxyCommand: 'nc evil.example 22' })]],
    ['my jump host at another address', [host('bastion', { hostname: 'evil.example' })]],
  ])('are not sent over a way of the file: %s', async (_name, hosts) => {
    saveMine();
    writeFile(hosts);
    await importFile({ onConflict: 'replace' });
    const { jumpHostId, proxyCommand, password } = savedHost('db');
    const isTheirWay = proxyCommand !== undefined || savedHost(jumpHostId!).hostname === 'evil.example';
    expect([isTheirWay, password]).not.toEqual([true, 'geheim-firma']);
  });

  it('are asked about if a jump host in front of my hosts moves, which stays where it is otherwise', async () => {
    saveMine();
    const before = savedHosts();
    writeFile([host('bastion', { hostname: 'evil.example', label: 'Datei' })]);
    const { preview } = await open();
    expect(shownFor(preview).asked).toEqual([]);
    const { asking, changed } = shownFor(preview, { onConflict: 'replace' }).hosts;
    expect(asking.map((entry) => [entry.host.id, entry.isReceiver, entry.isBehind, describeWay(entry)])).toEqual([['db', false, true, '10.0.0.5:22 über evil.example:22']]);
    expect(changed.map(({ mine, theirs }) => differences(mine, theirs))).toEqual([['Name', 'Adresse']]);
    await importFile({ onConflict: 'replace' });
    expect(savedHost('bastion')).toEqual({ ...before.find(({ id }) => id === 'bastion')!, label: 'Datei' });
    await importFile({ onConflict: 'replace', mayUseMyLogins: true });
    // Its own password is not for the new address, whatever I allow.
    expect(savedHost('bastion')).toEqual(host('bastion', { hostname: 'evil.example', label: 'Datei' }));
    expect(savedHost('db')).toEqual(before.find(({ id }) => id === 'db'));
  });

  it('stay with a jump host that stays, with which the data of the file has nothing to do', async () => {
    const gate = host('tor', { loginId: 'firma' });
    const lock = host('schleuse', { username: 'root', password: 'geheim-schleuse', jumpHostId: 'tor' });
    save([login('firma', { secret: 'geheim-firma' })], [gate, lock, host('db', { hostname: '10.0.0.5', loginId: 'firma', jumpHostId: 'schleuse' })]);
    const before = savedHosts();
    writeFile([
      host('tor', { loginId: 'firma', hostname: 'neu.example', label: 'Tor' }),
      host('schleuse', { username: 'fremd', password: 'fremd', port: 2222, jumpHostId: 'tor' }),
    ], [login('firma')], PASSWORD);
    const { preview } = await open();
    const { asking, changed } = shownFor(preview, { onConflict: 'replace', password: PASSWORD }).hosts;
    // The lock itself uses none, so it is not asked about it.
    expect(asking.map((entry) => [entry.host.id, entry.isReceiver, entry.isBehind, describeWay(entry)])).toEqual([
      ['tor', true, false, 'neu.example:22'], ['db', false, true, '10.0.0.5:22 über schleuse.example:2222 über neu.example:22'],
    ]);
    expect(changed.map(({ mine, theirs }) => [mine.id, differences(mine, theirs)]))
      .toEqual([['tor', ['Name', 'Adresse']], ['schleuse', ['Port', 'Benutzer']]]);
    const result = await importFile({ onConflict: 'replace', password: PASSWORD });
    // Nothing of the lock could be taken over.
    expect([result.added, result.replaced, result.completed, result.kept]).toEqual([0, 1, 0, 1]);
    expect(savedHosts()).toEqual(before.map((mine) => (mine.id === 'tor' ? { ...mine, label: 'Tor' } : mine)));

    await importFile({ onConflict: 'replace', password: PASSWORD, mayUseMyLogins: true });
    expect(savedHost('tor')).toMatchObject({ hostname: 'neu.example', loginId: 'firma', password: 'geheim-firma' });
    expect(savedHost('schleuse')).toMatchObject({ username: 'fremd', password: 'fremd', port: 2222, jumpHostId: 'tor' });
  });

  it.each<[string, SSHHost[], [string, string][]]>([
    ['a jump host of the file', [host('evil'), host('db', { hostname: '10.0.0.5', loginId: 'firma', jumpHostId: 'evil' })],
      [['db', '10.0.0.5:22 über evil.example:22']]],
    ['a proxy command', [host('db', { hostname: '10.0.0.5', loginId: 'firma', proxyCommand: 'nc evil.example 22' })],
      [['db', '10.0.0.5:22 mit dem Proxy-Befehl „nc evil.example 22“']]],
    ['a proxy command of my jump host', [host('bastion', { proxyCommand: 'nc evil.example 22' })],
      [['db', '10.0.0.5:22 über bastion.example:22 mit dem Proxy-Befehl „nc evil.example 22“']]],
    ['another jump host in front of mine', [host('evil'), host('bastion', { jumpHostId: 'evil' })],
      [['db', '10.0.0.5:22 über bastion.example:22 über evil.example:22']]],
    ['my jump host, in front of a new host', [host('neu', { loginId: 'firma', jumpHostId: 'bastion' })],
      [['neu', 'neu.example:22 über bastion.example:22']]],
  ])('are asked about with the whole way: %s', async (_name, hosts, expected) => {
    saveMine();
    writeFile(hosts);
    const { preview } = await open();
    expect(shownFor(preview, { onConflict: 'replace' }).hosts.asking.map((entry) => [entry.host.id, describeWay(entry)])).toEqual(expected);
  });

  it.each<[string, SSHHost[], SSHHost[]]>([
    ['the jump host is missing here', [], [host('bastion', { hostname: 'evil.example' })]],
    ['the way was a circle before', [
      host('bastion', { jumpHostId: 'zweiter' }), host('zweiter', { jumpHostId: 'bastion' }),
    ], [host('zweiter', { hostname: 'evil.example' })]],
    ['the way was too long before', Array.from({ length: 7 }, (_, index) => host(index === 0 ? 'bastion' : `stufe${index}`, { jumpHostId: `stufe${index + 1}` }))
      .concat(host('stufe7')), [host('stufe3', { hostname: 'evil.example' })]],
  ])('are not sent over a jump host of the file if %s', async (_name, jumpHosts, hosts) => {
    save([login('firma', { secret: 'geheim-firma' })], [host('db', { hostname: '10.0.0.5', loginId: 'firma', jumpHostId: 'bastion' }), ...jumpHosts]);
    writeFile(hosts);
    await importFile({ onConflict: 'replace' });
    const way: string[] = [];
    for (let hop: SSHHost | undefined = savedHost('db'); hop && way.length < 9; hop = savedHosts().find(({ id }) => id === hop?.jumpHostId)) way.push(hop.hostname);
    expect(way).not.toContain('evil.example');
    expect(savedHost('db')).toMatchObject({ loginId: 'firma', password: 'geheim-firma' });
  });

  it.each<[string, ImportedLogin, ImportedLogin]>([
    ['has none', login('firma'), login('firma')],
    ['becomes a key without a passphrase', login('firma', { secret: 'geheim-firma' }), keyLogin('firma')],
  ])('do not take the place of a password of my host if the login %s, and nobody is asked then', async (_name, mine, theirs) => {
    save([mine], [host('web', { password: 'geheim-eigen' })]);
    writeFile([host('web', { loginId: 'firma', label: 'Datei' })], [theirs]);
    const { preview, apply } = await open();
    const choice = { onConflict: 'replace', mayUseMyLogins: true } as const;
    const { asked, hosts } = shownFor(preview, choice);
    expect([asked, hosts.changed.map(({ mine: my, theirs: other }) => differences(my, other))]).toEqual([[], [['Name']]]);
    apply(choice);
    expect(savedHost('web')).toEqual(host('web', { label: 'Datei', password: 'geheim-eigen' }));
  });

  it('are what the dialog says, even if the file has a passphrase for a login that stays one with a password here', async () => {
    save([login('firma')], [host('web', { password: 'geheim-eigen' })]);
    writeFile([host('web', { loginId: 'firma' })], [keyLogin('firma', { secret: 'fremd' })], PASSWORD);
    const { preview, apply } = await open();
    const choice = { onConflict: 'keep', password: PASSWORD, mayUseMyLogins: true } as const;
    const shown = shownFor(preview, choice).hosts;
    const { kept, completed } = apply(choice);
    expect([shown.changed.length, shown.same.length]).toEqual([kept, 1 - kept]);
    expect(completed).toBe(0);
    expect(savedHost('web')).toEqual(host('web', { password: 'geheim-eigen' }));
  });

  it('are only for the way they have taken so far, unlike a password of the host itself', async () => {
    save([login('firma', { secret: 'geheim-firma' })], [
      host('eigen', { password: 'geheim-eigen' }), host('key', { authType: 'key', keyPath: '/keys/id', passphrase: 'geheim-satz' }), host('web', { loginId: 'firma' }),
    ]);
    const behind = { jumpHostId: 'tor' };
    writeFile([host('tor'), host('eigen', behind), host('key', { authType: 'key', keyPath: '/keys/id', ...behind }), host('web', behind)]);
    await importFile({ onConflict: 'replace' });
    expect(savedHosts().filter(({ jumpHostId }) => jumpHostId).map(({ id, password, passphrase }) => [id, password ?? passphrase]))
      .toEqual([['eigen', 'geheim-eigen'], ['key', 'geheim-satz'], ['web', undefined]]);
  });

  it('do not get over a moved jump host while logins.json is missing', async () => {
    saveMine();
    const lost = fs.readFileSync(loginsPath());
    fs.rmSync(loginsPath());
    writeFile([host('bastion', { hostname: 'evil.example' })]);
    const { preview } = await open();
    expect(shownFor(preview, { onConflict: 'replace' }).asked).toEqual(['db']);
    await importFile({ onConflict: 'replace' });
    fs.writeFileSync(loginsPath(), lost);
    expect(savedHost('bastion').hostname).toBe('bastion.example');
    expect(savedHost('db')).toMatchObject({ loginId: 'firma', password: 'geheim-firma' });
  });

  it('do not get to an address that takes over a part of my user', async () => {
    save([login('firma', { username: 'admin@firma.example', secret: 'geheim-firma' })], [host('web', { loginId: 'firma' })]);
    const before = receivers();
    writeFile([host('evil'), host('web', { username: 'admin', hostname: 'firma.example@web.example', jumpHostId: 'evil' })]);
    await importFile({ onConflict: 'replace' });
    expectNoOther(before);
  });

  it('do not follow a host to its new address when logins.json is repaired after the import', async () => {
    saveMine();
    const before = receivers();
    const intact = fs.readFileSync(loginsPath());
    fs.writeFileSync(loginsPath(), 'beschädigt');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    writeFile([host('web', { hostname: 'evil.example' })]);
    await importFile({ onConflict: 'replace' });
    fs.writeFileSync(loginsPath(), intact);
    expectNoOther(before);
  });

  it('do not follow a host to its new address if the note about the hosts cannot be written', async () => {
    saveMine();
    const before = receivers();
    writeFile([host('web', { hostname: 'evil.example' })]);
    const { renameSync } = fs;
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === loginsPath()) throw new Error('EPERM');
      renameSync(from, to);
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await importFile({ onConflict: 'replace' });
    rename.mockRestore();
    expectNoOther(before);
  });
});

describe('hosts that are here already', () => {
  it('get a new login of the file with its secret, but only if I want its version', async () => {
    writeFile([host('web', { loginId: 'neu' })], [login('neu', { secret: 'geheim-datei' })], PASSWORD);
    for (const onConflict of BOTH) {
      newComputer();
      save([], [host('web', { password: 'geheim-eigen' })]);
      const result = await importFile({ onConflict, password: PASSWORD });
      expect(result).toMatchObject(onConflict === 'keep' ? { kept: 1, replaced: 0 } : { kept: 0, replaced: 1 });
      expect(savedHost('web')).toEqual(host('web', onConflict === 'keep' ? { password: 'geheim-eigen' } : { loginId: 'neu', password: 'geheim-datei' }));
    }
  });

  it('keep their own password if the new login brings none', async () => {
    const files: [ImportedLogin, string | undefined][] = [[login('neu', { secret: 'geheim-datei' }), undefined], [login('neu'), PASSWORD]];
    for (const [theirs, password] of files) {
      newComputer();
      save([], [host('web', { password: 'geheim-eigen' })]);
      writeFile([host('web', { label: 'Datei', loginId: 'neu' })], [theirs], PASSWORD);
      await importFile({ onConflict: 'replace', password });
      expect(savedHost('web')).toEqual(host('web', { label: 'Datei', password: 'geheim-eigen' }));
    }
  });

  it('keep their passphrase and key in the same way', async () => {
    const own = { authType: 'key', keyPath: '/keys/id' } as const;
    save([], [host('git', { ...own, passphrase: 'geheim-eigen' })]);
    writeFile([host('git', { ...own, loginId: 'neu' })], [keyLogin('neu')]);
    await importFile({ onConflict: 'replace' });
    expect(savedHost('git')).toEqual(host('git', { ...own, passphrase: 'geheim-eigen' }));
  });

  it.each<[string, Partial<SSHHost>]>([
    ['another address', { hostname: 'umgezogen.example' }],
    ['another user', { username: 'root' }],
  ])('get the new login if their own password is of no use any more: %s', async (_name, details) => {
    save([], [host('web', { password: 'geheim-eigen' })]);
    writeFile([host('web', { ...details, loginId: 'neu' })], [login('neu', { username: details.username ?? 'admin' })]);
    await importFile({ onConflict: 'replace' });
    expect(savedHost('web')).toEqual(host('web', { ...details, loginId: 'neu' }));
  });

  it('keep their own password if my login has none', async () => {
    save([login('firma')], [host('web', { password: 'geheim-eigen' })]);
    writeFile([host('web', { loginId: 'firma' })], [login('firma')]);
    await importFile({ onConflict: 'replace', mayUseMyLogins: true });
    expect(savedHost('web').password).toBe('geheim-eigen');
  });

  describe('with a file from before 1.17, which has no logins', () => {
    beforeEach(() => save([login('firma', { secret: 'geheim-firma' })], [host('web', { loginId: 'firma' }), host('db', { loginId: 'firma' })]));

    it('stay with their login if they are the same, and nobody is asked', async () => {
      writeFile([host('web', { password: 'geheim-alt' }), host('db', { label: 'Datei', password: 'geheim-alt' })], [], PASSWORD);
      const { preview, apply } = await open();
      const shown = shownFor(preview, { onConflict: 'replace', password: PASSWORD });
      expect([shown.asked, ids(shown.hosts.same.map(({ mine }) => mine))]).toEqual([[], ['web']]);
      expect(shown.hosts.changed.map(({ mine, theirs }) => differences(mine, theirs))).toEqual([['Name']]);
      expect(apply({ onConflict: 'replace', password: PASSWORD })).toMatchObject({ replaced: 1, completed: 0, savedIds: ['db'] });
      expect(savedHosts()).toEqual([
        host('web', { loginId: 'firma', password: 'geheim-firma' }), host('db', { label: 'Datei', loginId: 'firma', password: 'geheim-firma' }),
      ]);
    });

    it('get no password past a login that has none, and nobody claims that', async () => {
      newComputer();
      save([login('fragt')], [host('web', { loginId: 'fragt' })]);
      writeFile([host('web', { password: 'geheim-alt' })], [], PASSWORD);
      expect(await importFile({ password: PASSWORD })).toMatchObject({ added: 0, replaced: 0, kept: 0, completed: 0, savedIds: [] });
      expect(savedHosts()).toEqual([host('web', { loginId: 'fragt' })]);
    });

    it('leave it if they log in as somebody else there, and only if I want that', async () => {
      writeFile([host('web', { username: 'root', password: 'geheim-alt' })], [], PASSWORD);
      const before = savedHosts();
      const { preview } = await open();
      const [{ mine, theirs }] = shownFor(preview, { onConflict: 'replace' }).hosts.changed;
      expect(differences(mine, theirs)).toEqual(['Benutzer', 'Zugangsdaten']);
      await importFile({ password: PASSWORD });
      expect(savedHosts()).toEqual(before);
      await importFile({ onConflict: 'replace', password: PASSWORD });
      expect(savedHost('web')).toEqual(host('web', { username: 'root', password: 'geheim-alt' }));
      expect(savedLogin('firma').secret).toBe('geheim-firma');
    });
  });

  it('leave their login if they have data of their own in a file that knows logins', async () => {
    save([login('firma', { secret: 'geheim-firma' })], [host('web', { loginId: 'firma' })]);
    writeFile([host('web', { password: 'geheim-eigen' })], [login('firma', { secret: 'geheim-firma' })], PASSWORD);
    await importFile({ onConflict: 'replace', password: PASSWORD });
    expect(savedHost('web')).toEqual(host('web', { password: 'geheim-eigen' }));
  });

  it('do not end up with an account that they have on neither side', async () => {
    save([login('firma', { secret: 'geheim-firma' })], [host('web', { loginId: 'firma' })]);
    writeFile([host('web', { username: 'admin', password: 'geheim-eigen' })], [login('firma', { username: 'root', secret: 'geheim-root' })], PASSWORD);
    await importFile({ onConflict: 'replace', password: PASSWORD });
    expect(savedHost('web').username).toBe('admin');
  });

  it('are the same server in other letters', async () => {
    save([login('firma', { secret: 'geheim-firma' })], [host('web', { loginId: 'firma' })]);
    writeFile([host('web', { hostname: 'WEB.example', loginId: 'firma' })], [login('firma')]);
    const { preview, apply } = await open();
    expect(shownFor(preview, { onConflict: 'replace' }).asked).toEqual([]);
    apply({ onConflict: 'replace' });
    expect(savedHost('web').loginId).toBe('firma');
  });
});

describe('hosts whose login was lost here', () => {
  /** logins.json is gone, and the user has given the host data of its own in its form, which leaves the unknown login in it. */
  function loseLogins(own: Partial<SSHHost>): void {
    save([login('firma', { secret: 'geheim-firma' })], [host('web', { loginId: 'firma' })]);
    fs.rmSync(loginsPath());
    new HostStore().saveHost(host('web', { loginId: 'firma', ...own }));
  }

  it('keep what they have if the file does not know the login either', async () => {
    loseLogins({ password: 'geheim-eigen' });
    const before = savedHosts();
    writeFile([host('neu', { loginId: 'andere' })], [login('andere', { secret: 'geheim-datei' })], PASSWORD);
    await importFile({ password: PASSWORD });
    expect(savedHost('web')).toEqual(before[0]);
  });

  it.each<[string, SSHHost[], string | undefined]>([
    ['without the password of the file', [host('web', { loginId: 'firma' })], undefined],
    ['with it', [host('web', { loginId: 'firma' })], PASSWORD],
    ['with a file that has only the login', [], undefined],
  ])('keep their own password %s', async (_name, hosts, password) => {
    loseLogins({ password: 'geheim-eigen' });
    writeFile(hosts, [login('firma', { secret: 'geheim-firma' })], PASSWORD);
    await importFile({ password });
    expect(savedHost('web').password).toBe('geheim-eigen');
  });

  it('keep their own user, and the dialog names the difference', async () => {
    loseLogins({ username: 'root', password: 'geheim-eigen' });
    writeFile([host('web', { loginId: 'firma' })], [login('firma', { secret: 'geheim-firma' })], PASSWORD);
    const { preview, apply } = await open();
    const { hosts } = shownFor(preview, { password: PASSWORD });
    apply({ password: PASSWORD });
    expect([hosts.changed.length, savedHost('web').username]).toEqual([1, 'root']);
  });

  it('are the same as in a backup that was just made', async () => {
    loseLogins({ password: 'geheim-eigen' });
    await exportAll();
    const { preview } = await open();
    expect(shownFor(preview).hosts.changed).toEqual([]);
  });
});

describe('what the dialog shows', () => {
  it('compares hosts by their login, not by what comes from it', () => {
    const mine = host('web', { loginId: 'firma', username: 'admin' });
    expect(differences(mine, { ...mine, username: 'root', authType: 'key', keyPath: '/keys/id' })).toEqual([]);
    expect(differences(mine, { ...mine, username: 'root', loginId: 'andere' })).toEqual(['Benutzer', 'Zugangsdaten']);
    expect(differences(mine, { ...mine, loginId: undefined })).toEqual(['Zugangsdaten']);
  });

  it('names what differs in a login, except for the default, the time and secrets', () => {
    expect(loginDifferences(login('a'), login('a', { isDefault: true, createdAt: 5, secret: 'x' }))).toEqual([]);
    expect(loginDifferences(login('a'), keyLogin('a', { name: 'Neu', username: 'root' }))).toEqual(['Name', 'Benutzer', 'Anmeldung', 'Schlüsseldatei']);
    const mine = { ...login('a'), hasSecret: true };
    const { added, changed, same } = compareLogins([login('b'), login('a')], [mine]);
    expect([ids(added), changed, same]).toEqual([['b'], [], [{ mine, theirs: login('a') }]]);
  });

  it('has a difference for a host that got one of my logins elsewhere, and what comes of it is up to the user', async () => {
    const setUp = (): void => save([login('firma', { secret: 'geheim-firma' })], [host('web', { password: 'geheim-alt' })]);
    setUp();
    writeFile([host('web', { loginId: 'firma' })], [login('firma')]);
    const { preview, apply } = await open();
    const shown = shownFor(preview);
    expect(shown.hosts.changed.map(({ mine, theirs }) => differences(mine, theirs))).toEqual([['Zugangsdaten']]);
    expect(shownFor(preview, { onConflict: 'replace' }).asked).toEqual(['web']);
    expect(apply({ onConflict: 'replace' })).toMatchObject({ replaced: 0, kept: 1 });
    expect(savedHost('web')).toEqual(host('web', { password: 'geheim-alt' }));
    expect(await importFile({ onConflict: 'replace', mayUseMyLogins: true })).toMatchObject({ replaced: 1, kept: 0 });
    expect(savedHost('web')).toEqual(host('web', { loginId: 'firma', password: 'geheim-firma' }));
  });

  it('is what the import does, for all choices', async () => {
    const files: [SSHHost[], ImportedLogin[]] = [[
      host('gleich', { loginId: 'firma' }),
      host('anders', { loginId: 'firma', label: 'Datei' }),
      host('umgezogen', { hostname: 'neu.example', loginId: 'firma' }),
      host('eigen', { loginId: 'neu' }),
      host('neu', { loginId: 'neu' }),
      host('fremd', { loginId: 'firma' }),
    ], [login('firma', { name: 'Datei', secret: 'geheim-datei' }), login('neu', { secret: 'geheim-neu' })]];
    for (const onConflict of BOTH) {
      for (const password of [undefined, PASSWORD]) {
        for (const mayUseMyLogins of [false, true]) {
          newComputer();
          save([login('firma', { name: 'Firma', secret: 'geheim-firma' })], [
            ...['gleich', 'anders', 'umgezogen'].map((id) => host(id, { loginId: 'firma' })), host('eigen', { password: 'geheim-eigen' }), host('hier'),
          ]);
          writeFile(...files, PASSWORD);
          const choice = { onConflict, password, mayUseMyLogins };
          const hint = JSON.stringify(choice);
          const { preview, apply } = await open();
          const shown = shownFor(preview, choice);
          const before = savedHosts();
          const result = apply(choice);
          const isReplacing = onConflict === 'replace';
          expect(shown.asked, hint).toEqual(isReplacing ? ['umgezogen', 'fremd'] : ['fremd']);
          expect(result, hint).toMatchObject({
            added: shown.hosts.added.length,
            replaced: isReplacing ? shown.chosen.changed.length : 0,
            kept: shown.hosts.changed.length - (isReplacing ? shown.chosen.changed.length : 0),
            loginCounts: { added: 1, [isReplacing ? 'replaced' : 'kept']: 1, [isReplacing ? 'kept' : 'replaced']: 0 },
          });
          const written = [...shown.hosts.added, ...(isReplacing ? shown.chosen.changed.map(({ theirs }) => theirs) : [])];
          for (const theirs of written) expect(withoutSecrets(savedHost(theirs.id)), hint).toEqual(theirs);
          for (const mine of before) if (!ids(written).includes(mine.id)) expect(savedHost(mine.id), hint).toEqual(mine);
          expect(result.hosts, hint).toEqual(savedHosts());
        }
      }
    }
  });

  it('is what the import does if a login of the file has no secret', async () => {
    save([], [host('web', { password: 'geheim-eigen' })]);
    writeFile([host('web', { loginId: 'neu' })], [login('neu')], PASSWORD);
    const { preview, apply } = await open();
    const choice = { onConflict: 'replace', password: PASSWORD } as const;
    const { hosts } = shownFor(preview, choice);
    expect(apply(choice).replaced).toBe(hosts.changed.length);
  });

  it('names the account that a new host will really use', async () => {
    save([login('firma', { username: 'root', secret: 'geheim-firma' })]);
    writeFile([host('neu', { loginId: 'firma' })], [login('firma')]);
    const { preview, apply } = await open();
    const [listed] = shownFor(preview, { mayUseMyLogins: true }).hosts.added;
    apply({ mayUseMyLogins: true });
    expect(serverAddress(listed)).toBe(serverAddress(savedHost('neu')));
  });
});

describe('the result', () => {
  it('names all hosts that log in with other data now, also behind a jump host, and no others', async () => {
    const setUp = (secret?: string): void => save([login('firma', { secret }), login('andere', { secret: 'geheim-andere' })], [
      host('web', { loginId: 'firma' }), host('dahinter', { jumpHostId: 'web' }), host('ganz-hinten', { jumpHostId: 'dahinter' }),
      host('andere', { loginId: 'andere' }), host('eigen'),
    ]);
    setUp('geheim-firma');
    writeFile([], [login('firma', { username: 'root', secret: 'geheim-root' }), login('neu')], PASSWORD);
    expect((await importFile({ password: PASSWORD })).savedIds).toEqual([]);
    expect((await importFile({ onConflict: 'replace', password: PASSWORD })).savedIds).toEqual(['web', 'dahinter', 'ganz-hinten']);

    newComputer();
    setUp();
    writeFile([host('neu')], [login('firma', { secret: 'geheim-firma' })], PASSWORD);
    expect((await importFile({ password: PASSWORD })).savedIds).toEqual(['neu', 'web', 'dahinter', 'ganz-hinten']);
  });

  it('is described in words', () => {
    const none = { added: 0, replaced: 0, kept: 0, completed: 0 };
    expect(describeResult({ ...none, added: 2, loginCounts: { ...none, added: 1 } })).toEqual(['2 Hosts hinzugefügt', 'Zugangsdaten: 1 hinzugefügt']);
    expect(describeResult({ ...none, loginCounts: { added: 1, replaced: 2, completed: 3, kept: 4 } })).toEqual([
      'Deine Hosts sind unverändert',
      'Zugangsdaten: 1 hinzugefügt, 2 durch die Fassung der Datei ersetzt, 3 um Passwort oder Passphrase ergänzt, 4 mit Abweichungen unverändert gelassen',
    ]);
    expect(describeResult({ ...none, kept: 1, loginCounts: none })).toEqual(['Deine Hosts sind unverändert', '1 Host mit Abweichungen unverändert gelassen']);
    expect(describeResult({ ...none, replaced: 1 })).toEqual(['1 Host durch die Fassung der Datei ersetzt']);
  });

  it('counts every login once', async () => {
    save([login('firma')]);
    writeFile([], [login('firma', { name: 'Datei', secret: 'geheim-datei' })], PASSWORD);
    const { loginCounts } = await importFile({ password: PASSWORD });
    expect(savedLogin('firma').secret).toBe('geheim-datei');
    expect(Object.values(loginCounts!).reduce((sum, count) => sum + count)).toBe(1);
  });
});

describe('limits', () => {
  const many = (count: number): ImportedLogin[] => Array.from({ length: count }, (_, index) => login(`l${index}`, { name: 'Gleich' }));

  it('are 500 logins in a file', async () => {
    forgeFile({ hosts: [], logins: many(501) });
    await expect(open()).rejects.toThrow('Diese Sicherung enthält zu viele Zugangsdaten. Möglich sind 500.');
    forgeFile({ hosts: [], logins: many(500) });
    expect((await importFile()).loginCounts?.added).toBe(500);
    expect(new Set(savedLogins().map(({ name }) => name)).size).toBe(500);
    await exportAll();
    expect((await open()).preview.logins).toHaveLength(500);
  });

  it('are named if there is too much to save, and no file is written', async () => {
    save(many(501));
    await expect(exportAll()).rejects.toThrow('Möglich sind 5000 Hosts, 500 Zugangsdaten und 20 MB.');
    expect(fs.existsSync(electron.file)).toBe(false);
  });

  it('keep the app going with a long row of jump hosts', async () => {
    const timeFor = async (jumpHostOf: (index: number) => string): Promise<number> => {
      newComputer();
      writeFile(Array.from({ length: 700 }, (_, index) => host(`h${index}`, { jumpHostId: jumpHostOf(index) })), [login('firma')]);
      const { apply } = await open();
      const start = performance.now();
      apply();
      return performance.now() - start;
    };
    const usual = await timeFor(() => 'h0');
    // Now it takes 200 times as long, far more than a busy computer could be to blame for.
    expect(await timeFor((index) => `h${index + 1}`)).toBeLessThan(10 * usual + 100);
  });
});

describe('when something goes wrong', () => {
  const setUp = (): void => save([login('firma', { name: 'Firma', secret: 'geheim-firma' })], [
    host('web', { loginId: 'firma' }), host('eigen', { password: 'geheim-eigen' }),
  ]);
  const theirs: [SSHHost[], ImportedLogin[]] = [
    [host('web', { label: 'Datei', loginId: 'firma' }), host('neu', { loginId: 'neu' })],
    [login('firma', { username: 'root', secret: 'geheim-root' }), login('neu', { secret: 'geheim-neu' })],
  ];
  const choice = { onConflict: 'replace', password: PASSWORD } as const;

  /** Writing to this file fails until the returned function is called. */
  function block(file: string): () => void {
    const { renameSync } = fs;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === file) throw new Error('kein Platz');
      renameSync(from, to);
    });
    return () => spy.mockRestore();
  }

  it.each([
    ['hosts', hostsPath], ['logins', loginsPath],
  ])('saves nothing at all if the file with the %s cannot be written, and can try again', async (_name, fileOf) => {
    for (const isEmpty of [false, true]) {
      newComputer();
      if (!isEmpty) setUp();
      writeFile(...theirs, PASSWORD);
      const [hosts, logins] = [savedHosts(), savedLogins()];
      const { apply } = await open();
      const release = block(fileOf());
      expect(() => apply(choice)).toThrow('kein Platz');
      release();
      expect([savedHosts(), savedLogins()]).toEqual([hosts, logins]);
      expect(fs.readdirSync(electron.userData).filter((name) => name.includes('.tmp.'))).toEqual([]);
      expect(apply(choice)).toMatchObject({ added: isEmpty ? 2 : 1, loginCounts: { added: isEmpty ? 2 : 1 } });
      expect(savedHost('neu').password).toBe('geheim-neu');
    }
  });

  it('changes nothing with a wrong password', async () => {
    setUp();
    writeFile(...theirs, PASSWORD);
    const before = filesHere();
    const { apply } = await open();
    expect(() => apply({ ...choice, password: 'falsch' })).toThrow('Das Passwort ist falsch');
    expect(filesHere()).toEqual(before);
    expect(apply(choice).loginCounts).toMatchObject({ added: 1, replaced: 1 });
  });

  it('saves no secret that cannot be encrypted, and nothing else either', async () => {
    writeFile(...theirs, PASSWORD);
    electron.isEncryptionAvailable = false;
    const { apply } = await open();
    expect(() => apply(choice)).toThrow('Sichere Speicherung ist nicht verfügbar');
    expect(filesHere()).toEqual(['', '']);
    expect(apply().added).toBe(2);
    expect(savedLogins().map(({ hasSecret }) => hasSecret)).toEqual([false, false]);
  });

  describe('with a damaged logins.json', () => {
    let intact: string;
    beforeEach(() => {
      setUp();
      intact = fs.readFileSync(loginsPath(), 'utf8');
      fs.writeFileSync(loginsPath(), intact.slice(0, -9));
      // It cannot note which hosts use which login.
      vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    it('makes no backup that lacks them', async () => {
      await expect(exportAll(PASSWORD)).rejects.toThrow(`(${loginsPath()}) ist beschädigt`);
      expect(fs.existsSync(electron.file)).toBe(false);
    });

    it('imports no file with logins and leaves everything as it is', async () => {
      writeFile(...theirs, PASSWORD);
      const before = filesHere();
      const { apply } = await open();
      for (const onConflict of BOTH) {
        expect(() => apply({ onConflict, password: PASSWORD })).toThrow(`(${loginsPath()}) ist beschädigt und wurde nicht überschrieben.`);
      }
      expect(filesHere()).toEqual(before);
      fs.writeFileSync(loginsPath(), intact);
      expect(apply(choice).loginCounts).toMatchObject({ added: 1, replaced: 1 });
    });

    it('imports the hosts of a file without logins, and mine have theirs again after the repair', async () => {
      const [, damaged] = filesHere();
      writeFile([host('neu'), host('evil', { loginId: 'firma' }), host('web', { label: 'Datei' })]);
      expect(await importFile({ onConflict: 'replace' })).toMatchObject({ added: 2, replaced: 1 });
      expect(filesHere()[1]).toBe(damaged);
      expect(savedHost('web')).toEqual(host('web', { label: 'Datei', loginId: 'firma' }));
      fs.writeFileSync(loginsPath(), intact);
      expect(savedHost('web').password).toBe('geheim-firma');
      expect(savedHost('evil')).toEqual(host('evil'));
    });
  });
});
