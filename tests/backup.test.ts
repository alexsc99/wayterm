import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { BrowserWindow } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackupService } from '../electron/services/BackupService';
import { HostStore } from '../electron/services/HostStore';
import type { SSHHost } from '../src/types';
import type { BackupApplyOptions, BackupPreview, BackupResult } from '../src/types/backup';

const electron = vi.hoisted(() => ({
  userData: '',
  showSaveDialog: vi.fn(),
  showOpenDialog: vi.fn(),
  isEncryptionAvailable: true,
}));
vi.mock('electron', () => ({
  app: { getPath: () => electron.userData, getVersion: () => '9.8.7' },
  dialog: { showSaveDialog: electron.showSaveDialog, showOpenDialog: electron.showOpenDialog },
  safeStorage: {
    isEncryptionAvailable: () => electron.isEncryptionAvailable,
    getSelectedStorageBackend: () => 'keychain',
    encryptString: (text: string) => Buffer.from(text).reverse(),
    decryptString: (data: Buffer) => Buffer.from(data).reverse().toString(),
  },
}));

const PASSWORD = 'Sicher genug 1';
const WRONG = /^Das Passwort ist falsch/;
const window = {} as BrowserWindow;

let dir: string;
let file: string;

/** Lets everything after it happen on another Mac, where nothing is saved yet. */
function newMac(): void {
  electron.userData = fs.mkdtempSync(path.join(dir, 'mac-'));
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayterm-backup-'));
  file = path.join(dir, 'sicherung.json');
  electron.isEncryptionAvailable = true;
  electron.showSaveDialog.mockReset().mockImplementation(async () => ({ canceled: false, filePath: file }));
  electron.showOpenDialog.mockReset().mockImplementation(async () => ({ canceled: false, filePaths: [file] }));
  newMac();
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const host = (id: string, details: Partial<SSHHost> = {}): SSHHost => ({
  id, label: id, hostname: `${id}.example`, port: 22, username: 'admin', authType: 'password', createdAt: 1000, ...details,
});

const web = host('web', { password: 'geheim-web', portForwards: [{ id: 'f1', type: 'local', bindPort: 8080, targetHost: 'localhost', targetPort: 80 }] });
const database = host('db', { authType: 'key', keyPath: '/keys/db', passphrase: 'geheim-db', jumpHostId: 'web', group: 'Kunden', isProduction: true });

const savedHosts = (): SSHHost[] => new HostStore().getHosts();
const hostsFile = (): string => path.join(electron.userData, 'hosts.json');
const withoutSecrets = ({ password: _password, passphrase: _passphrase, ...rest }: SSHHost) => rest;

function save(...hosts: SSHHost[]): void {
  new HostStore().saveHosts(hosts);
}

const exportAll = (password?: string, settings: Record<string, string> = {}) =>
  new BackupService(new HostStore()).export({ settings, password }, window);

async function open(): Promise<{ preview: BackupPreview; apply: (options?: Partial<BackupApplyOptions>) => BackupResult }> {
  const service = new BackupService(new HostStore());
  const preview = (await service.open(window))!;
  return { preview, apply: (options) => service.apply({ id: preview.id, onConflict: 'keep', ...options }) };
}

/* eslint-disable @typescript-eslint/no-explicit-any -- the tests damage the file in every way */
const readFile = (): any => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeFile = (content: unknown): void => fs.writeFileSync(file, JSON.stringify(content));
function changeFile(change: (content: any) => void): void {
  const content = readFile();
  change(content);
  writeFile(content);
}
/* eslint-enable @typescript-eslint/no-explicit-any */

const writeHosts = (...hosts: unknown[]): void => writeFile({ format: 'wayterm-backup', version: 1, createdAt: 1, appVersion: '1.0.0', hosts, settings: {} });

describe('export', () => {
  it('writes a private file without any secret and says that it has none', async () => {
    save(web, database);
    expect(await exportAll()).toEqual({ filePath: file, hostCount: 2 });
    const content = fs.readFileSync(file, 'utf8');
    expect(content).not.toMatch(/geheim|"password":|"passphrase":|"secrets":|enc:v1/);
    expect(readFile()).toMatchObject({ format: 'wayterm-backup', version: 1, appVersion: '9.8.7', hosts: [withoutSecrets(web), withoutSecrets(database)] });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect((await open()).preview.hasSecrets).toBe(false);
  });

  it('writes secrets only encrypted, and differently every time', async () => {
    save(web, database);
    await exportAll(PASSWORD);
    const first = readFile();
    const content = fs.readFileSync(file, 'utf8');
    for (const secret of ['geheim-web', 'geheim-db', PASSWORD]) {
      expect(content).not.toContain(secret);
      expect(content).not.toContain(Buffer.from(secret).toString('base64').slice(0, 12));
    }
    expect(first.hosts).toEqual([withoutSecrets(web), withoutSecrets(database)]);
    await exportAll(PASSWORD);
    const second = readFile();
    expect(second.secrets.salt).not.toBe(first.secrets.salt);
    expect(second.secrets.iv).not.toBe(first.secrets.iv);
    expect(second.secrets.data).not.toBe(first.secrets.data);
  });

  it('proposes a name with the date of today', async () => {
    await exportAll();
    const now = new Date();
    const today = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
    expect(electron.showSaveDialog.mock.calls[0][1].defaultPath).toBe(`Wayterm-Sicherung-${today}.json`);
  });

  it('refuses a short password before it asks for the place', async () => {
    await expect(exportAll('1234567')).rejects.toThrow('mindestens 8 Zeichen');
    await expect(exportAll('')).rejects.toThrow('mindestens 8 Zeichen');
    expect(electron.showSaveDialog).not.toHaveBeenCalled();
  });

  it('writes nothing if the user cancels', async () => {
    electron.showSaveDialog.mockResolvedValue({ canceled: true, filePath: '' });
    expect(await exportAll()).toBeNull();
    expect(fs.existsSync(file)).toBe(false);
  });

  it('replaces a former file and makes it private', async () => {
    fs.writeFileSync(file, 'alt', { mode: 0o644 });
    await exportAll();
    expect(readFile().hosts).toEqual([]);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('keeps the former file if it cannot write, and leaves nothing behind', async () => {
    fs.mkdirSync(file);
    fs.writeFileSync(path.join(file, 'inhalt'), '');
    await expect(exportAll()).rejects.toThrow(/^Die Sicherung wurde nicht gespeichert: /);
    expect(fs.readdirSync(dir).filter((name) => name.includes('.tmp.'))).toEqual([]);

    file = path.join(dir, 'weg', 'sicherung.json');
    await expect(exportAll()).rejects.toThrow('Die Sicherung wurde nicht gespeichert: Datei oder Ordner gibt es nicht mehr.');
  });

  it('takes only settings that belong into a backup', async () => {
    await exportAll(undefined, {
      putty_plus_snippets: '[]',
      putty_plus_command_history: '{"a":["mysql -pgeheim"]}',
      putty_plus_open_sessions: '[]',
      putty_plus_appearance: 'kein JSON',
    });
    expect(readFile().settings).toEqual({ putty_plus_snippets: '[]' });
  });
});

describe('round trip', () => {
  it('brings back all hosts with their secrets', async () => {
    save(web, database);
    await exportAll(PASSWORD, { putty_plus_mobaxterm_colors: 'false' });
    newMac();
    const { preview, apply } = await open();
    expect(preview).toMatchObject({ fileName: 'sicherung.json', appVersion: '9.8.7', skipped: 0, hasSecrets: true, settings: { putty_plus_mobaxterm_colors: 'false' } });
    expect(Math.abs(preview.createdAt - Date.now())).toBeLessThan(60_000);
    expect(preview.hosts).toEqual([withoutSecrets(web), withoutSecrets(database)]);
    expect(savedHosts()).toEqual([]);

    expect(apply({ password: PASSWORD })).toEqual({ hosts: [web, database], added: 2, replaced: 0, kept: 0, completed: 0, savedIds: ['web', 'db'] });
    expect(savedHosts()).toEqual([web, database]);
    expect(fs.readFileSync(hostsFile(), 'utf8')).not.toContain('geheim');
  });

  it('brings the hosts without secrets if the password is left empty', async () => {
    save(web, database);
    await exportAll(PASSWORD);
    newMac();
    (await open()).apply({ password: '' });
    expect(savedHosts()).toEqual([withoutSecrets(web), withoutSecrets(database)]);
  });

  it('accepts a password with umlauts in another notation', async () => {
    save(web);
    await exportAll('Schlüssel'.normalize('NFC'));
    newMac();
    (await open()).apply({ password: 'Schlüssel'.normalize('NFD') });
    expect(savedHosts()).toEqual([web]);
  });

  it('works for unusual hosts and secrets', async () => {
    const odd = [
      host('__proto__', { password: 'enc:v1:sieht verschlüsselt aus' }),
      host('ünï 😀', { label: '„Zitat“ \\ "x"', password: ' \n\u0000\ud800 ', hostname: 'fe80::1%en0', port: 65535 }),
      host('1', { startupCommand: 'tmux new -A -s main', proxyCommand: 'nc %h %p', favorite: true, color: 'rose' }),
    ];
    save(...odd);
    const before = savedHosts();
    await exportAll(PASSWORD);
    newMac();
    const { preview, apply } = await open();
    expect(preview.skipped).toBe(0);
    apply({ password: PASSWORD });
    expect(savedHosts()).toEqual(before);
  });
});

describe('wrong password and changed files', () => {
  let exported: string | undefined;
  beforeEach(async () => {
    // Deriving the key takes long, so all of these tests share one export.
    if (exported === undefined) {
      save(web, database);
      await exportAll(PASSWORD);
      exported = fs.readFileSync(file, 'utf8');
      newMac();
    }
    fs.writeFileSync(file, exported);
    save(host('meiner'));
  });

  it('changes nothing with a wrong password and allows another attempt', async () => {
    const before = fs.readFileSync(hostsFile(), 'utf8');
    const { apply } = await open();
    expect(() => apply({ password: 'falsch' })).toThrow(WRONG);
    expect(fs.readFileSync(hostsFile(), 'utf8')).toBe(before);
    expect(apply({ password: PASSWORD }).added).toBe(2);
  });

  it.each<[string, (content: ReturnType<typeof readFile>) => void]>([
    ['address of a host', ({ hosts }) => { hosts[0].hostname = 'angreifer.example'; }],
    ['added host', ({ hosts }) => { hosts.push(host('neu')); }],
    ['settings', (content) => { content.settings.putty_plus_snippets = '[]'; }],
    ['time', (content) => { content.createdAt += 1; }],
    ['work factor', ({ secrets }) => { secrets.N /= 2; }],
    ['salt', ({ secrets }) => { secrets.salt = crypto.randomBytes(32).toString('base64'); }],
    ['encrypted data', ({ secrets }) => { secrets.data = `${secrets.data[0] === 'A' ? 'B' : 'A'}${secrets.data.slice(1)}`; }],
    ['tag', ({ secrets }) => { secrets.tag = crypto.randomBytes(16).toString('base64'); }],
    ['additional field', ({ secrets }) => { secrets.hint = 'x'; }],
  ])('gives no secrets after a change: %s', async (_name, change) => {
    changeFile(change);
    const { apply } = await open();
    expect(() => apply({ password: PASSWORD })).toThrow(WRONG);
    expect(savedHosts().map(({ id }) => id)).toEqual(['meiner']);
  });

  it.each<[string, Record<string, unknown>]>([
    ['too much work', { N: 2 ** 19 }],
    ['huge work', { N: 2 ** 40 }],
    ['no power of two', { N: 100_000 }],
    ['one', { N: 1 }],
    ['negative', { N: -2 }],
    ['text', { N: '131072' }],
    ['block size', { r: 2 ** 20 }],
    ['parallelism', { p: 1000 }],
    ['short tag', { tag: 'AAAA' }],
    ['no salt', { salt: '' }],
    ['no iv', { iv: null }],
    ['other cipher', { cipher: 'aes-256-cbc' }],
    ['other key derivation', { kdf: 'none' }],
  ])('does not even try with parameters like that: %s', async (_name, parameters) => {
    changeFile(({ secrets }) => Object.assign(secrets, parameters));
    const scrypt = vi.spyOn(crypto, 'scryptSync');
    const { apply } = await open();
    expect(() => apply({ password: PASSWORD })).toThrow('beschädigt');
    expect(scrypt).not.toHaveBeenCalled();
    scrypt.mockRestore();
    expect(apply().added).toBe(2);
  });

  it('survives secrets that are no object', async () => {
    changeFile((content) => { content.secrets = null; });
    const { preview, apply } = await open();
    expect(preview.hasSecrets).toBe(true);
    expect(() => apply({ password: PASSWORD })).toThrow('beschädigt');
  });
});

describe('files that are not a backup', () => {
  const failure = () => new BackupService(new HostStore()).open(window).then(() => 'geöffnet', (error: Error) => error.message);

  it('names the reason', async () => {
    const cutOff = JSON.stringify({ format: 'wayterm-backup', version: 1, hosts: [host('a')] }).slice(0, -5);
    for (const content of ['', 'kein JSON', cutOff]) {
      fs.writeFileSync(file, content);
      expect(await failure()).toBe('Diese Datei ist beschädigt oder keine Sicherung von Wayterm. Wähle eine andere aus.');
    }
    for (const content of ['null', '[]', '"wayterm-backup"', '{"hosts":[]}', '{"format":"anderes","version":1,"hosts":[]}']) {
      fs.writeFileSync(file, content);
      expect(await failure()).toBe('Diese Datei ist keine Sicherung von Wayterm. Wähle eine andere aus.');
    }
    writeFile({ format: 'wayterm-backup', version: 2, hosts: 'anders aufgebaut' });
    expect(await failure()).toContain('mit einer neueren Version von Wayterm erstellt');
    for (const damaged of [{ version: 1 }, { version: 1, hosts: {} }, { version: 0, hosts: [] }, { version: '1', hosts: [] }, { hosts: [] }]) {
      writeFile({ format: 'wayterm-backup', ...damaged });
      expect(await failure()).toContain('beschädigt');
    }
    fs.rmSync(file);
    expect(await failure()).toBe('Die Datei lässt sich nicht öffnen: Datei oder Ordner gibt es nicht mehr.');
  });

  it('does not read files that are too large', async () => {
    fs.writeFileSync(file, '');
    fs.truncateSync(file, 20 * 1024 * 1024 + 1);
    const readSpy = vi.spyOn(fs.promises, 'readFile');
    expect(await failure()).toContain('zu groß');
    expect(readSpy).not.toHaveBeenCalled();
    readSpy.mockRestore();
  });

  it('limits the number of hosts', async () => {
    const many = Array.from({ length: 5001 }, (_, index) => host(`h${index}`));
    writeHosts(...many);
    expect(await failure()).toContain('zu viele Hosts');
    writeHosts(...many.slice(1));
    const { apply } = await open();
    expect(apply().added).toBe(5000);
  });

  it('is null if the user cancels', async () => {
    electron.showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
    expect(await new BackupService(new HostStore()).open(window)).toBeNull();
  });
});

describe('entries of a foreign file', () => {
  it('leaves out broken and double ones and imports the rest', async () => {
    writeHosts(
      host('gut'),
      null, 'text', [], {},
      host('gut', { hostname: 'zweiter.example' }),
      host(' gut ', { hostname: 'dritter.example' }),
      host(''),
      { ...host('a'), id: 7 },
      host('b', { hostname: '  ' }),
      { ...host('c'), username: undefined },
      host('d', { port: 0 }),
      host('e', { port: 65536 }),
      { ...host('f'), port: '22' },
      { ...host('auch gut'), authType: 'unbekannt', createdAt: 'nie', portForwards: 'keine', color: 'pink' },
    );
    const { preview, apply } = await open();
    expect(preview.hosts.map(({ id, hostname }) => `${id} ${hostname}`)).toEqual(['gut gut.example', 'auch gut auch gut.example']);
    expect(preview.skipped).toBe(13);
    apply();
    expect(savedHosts().map(({ id }) => id)).toEqual(['gut', 'auch gut']);
  });

  it('ignores secrets that stand there unencrypted, and unknown fields', async () => {
    writeHosts({ ...host('web'), password: 'fremd', passphrase: 'fremd', jumpSecrets: { x: { password: 'fremd', server: 'y' } }, neu: 'fremd' });
    const { preview, apply } = await open();
    expect(preview.hosts).toEqual([host('web')]);
    apply();
    expect(savedHosts()).toEqual([host('web')]);
  });

  it('shows the commands exactly as they will be saved', async () => {
    writeHosts(host('a', { startupCommand: 'ls\r\nrm -rf x', proxyCommand: '  nc %h %p ' }), host('b', { proxyCommand: 'none' }));
    const { preview, apply } = await open();
    expect(preview.hosts.map(({ startupCommand, proxyCommand }) => [startupCommand, proxyCommand])).toEqual([['ls rm -rf x', 'nc %h %p'], [undefined, undefined]]);
    expect(apply().hosts).toEqual(preview.hosts);
  });

  it('drops jump hosts that nobody knows, but not those that are saved here', async () => {
    save(host('hier'));
    writeHosts(host('a', { jumpHostId: 'b' }), host('b', { jumpHostId: 'hier' }), host('c', { jumpHostId: 'fehlt' }));
    (await open()).apply();
    expect(savedHosts().map(({ id, jumpHostId }) => [id, jumpHostId])).toEqual([['hier', undefined], ['a', 'b'], ['b', 'hier'], ['c', undefined]]);
  });

  it('does not trust the time and version of the file', async () => {
    writeFile({ format: 'wayterm-backup', version: 1, createdAt: 1e300, appVersion: `1\u202e2${'9'.repeat(100)}`, hosts: [] });
    expect((await open()).preview).toMatchObject({ createdAt: 0, appVersion: `12${'9'.repeat(18)}`, settings: {} });
    writeFile({ format: 'wayterm-backup', version: 1, createdAt: 'gestern', hosts: [], settings: null });
    expect((await open()).preview).toMatchObject({ createdAt: 0, appVersion: '' });
  });
});

describe('hosts that exist already', () => {
  const importOver = async (mine: SSHHost, options: Partial<BackupApplyOptions>): Promise<{ result: BackupResult; saved: SSHHost }> => {
    newMac();
    save(mine);
    const result = (await open()).apply(options);
    return { result, saved: savedHosts()[0] };
  };

  it('keeps mine or takes that of the file', async () => {
    save(host('web', { label: 'Datei' }), host('neu'));
    await exportAll();
    const mine = host('web', { label: 'Meiner', password: 'mein' });
    const kept = await importOver(mine, { onConflict: 'keep' });
    expect(kept.result).toMatchObject({ added: 1, replaced: 0, kept: 1, completed: 0, savedIds: ['neu'] });
    expect(kept.saved).toEqual(mine);
    const replaced = await importOver(mine, { onConflict: 'replace' });
    expect(replaced.result).toMatchObject({ added: 1, replaced: 1, kept: 0, completed: 0, savedIds: ['neu', 'web'] });
    expect(replaced.saved).toEqual({ ...mine, label: 'Datei' });
  });

  it('keeps stored secrets only for the same server and account', async () => {
    save(host('web', { label: 'Datei' }));
    await exportAll();
    const secrets = { password: 'mein', passphrase: 'meine' };
    expect((await importOver(host('web', secrets), { onConflict: 'replace' })).saved).toMatchObject(secrets);
    for (const other of [{ hostname: 'alt.example' }, { port: 2222 }, { username: 'root' }]) {
      const { saved } = await importOver(host('web', { ...secrets, ...other }), { onConflict: 'replace' });
      expect(saved).toEqual(host('web', { label: 'Datei' }));
    }
  });

  it('prefers the secrets of the file and keeps mine where it has none', async () => {
    save(host('web', { label: 'Datei', password: 'aus der Datei' }));
    await exportAll(PASSWORD);
    const mine = host('web', { password: 'mein', passphrase: 'meine' });
    const { saved } = await importOver(mine, { onConflict: 'replace', password: PASSWORD });
    expect(saved).toEqual(host('web', { label: 'Datei', password: 'aus der Datei', passphrase: 'meine' }));
    expect((await importOver(mine, { onConflict: 'keep', password: PASSWORD })).saved).toEqual(mine);
  });

  it('writes nothing for the same hosts, except for secrets that are missing here', async () => {
    save(web);
    await exportAll(PASSWORD);
    const mine = { ...web, createdAt: 5 };
    expect((await importOver({ ...mine, password: 'neuer' }, { onConflict: 'replace', password: PASSWORD })).result)
      .toMatchObject({ added: 0, replaced: 0, kept: 0, completed: 0, savedIds: [], hosts: [{ password: 'neuer' }] });
    const { result, saved } = await importOver(withoutSecrets(mine), { onConflict: 'keep', password: PASSWORD });
    expect(result).toMatchObject({ replaced: 0, completed: 1, savedIds: ['web'] });
    expect(saved).toEqual(mine);
  });
});

describe('apply', () => {
  it('needs the file that was opened last, and only works once', async () => {
    writeHosts(host('a'));
    const service = new BackupService(new HostStore());
    expect(() => service.apply({ id: 'x', onConflict: 'keep' })).toThrow('nicht mehr geöffnet');
    const first = (await service.open(window))!;
    const second = (await service.open(window))!;
    expect(() => service.apply({ id: first.id, onConflict: 'keep' })).toThrow('nicht mehr geöffnet');
    expect(service.apply({ id: second.id, onConflict: 'keep' }).added).toBe(1);
    expect(() => service.apply({ id: second.id, onConflict: 'keep' })).toThrow('nicht mehr geöffnet');
  });

  it('saves all hosts or none', async () => {
    save(host('ohne'), web);
    await exportAll(PASSWORD);
    newMac();
    electron.isEncryptionAvailable = false;
    const { apply } = await open();
    expect(() => apply({ password: PASSWORD })).toThrow('Sichere Speicherung ist nicht verfügbar');
    expect(savedHosts()).toEqual([]);
    electron.isEncryptionAvailable = true;
    expect(apply({ password: PASSWORD }).added).toBe(2);
  });
});
