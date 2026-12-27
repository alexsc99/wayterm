import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KeyService } from '../electron/services/KeyService';
import { windowsShell } from '../electron/services/localShell';
import { uploadMode } from '../electron/services/sftp/localTree';
import { mixColors } from '../src/utils/background';
import { DRIVES, isLocalFolder, localFileName, windowsFileName, WINDOWS_PATHS } from '../src/utils/localPath';
import { hasCommandKey, shortcutKeys, shortcutName, type ShortcutKeys } from '../src/utils/shortcuts';

describe('Dateinamen für Windows', () => {
  it('lässt gewöhnliche Namen, wie sie sind', () => {
    for (const name of ['a.txt', '.profile', 'Größe & co (2).tar.gz', 'console.log', 'com10', 'null', ' a']) {
      expect(windowsFileName(name)).toBe(name);
    }
  });

  it('bleibt im Ordner, was auch immer der Server schickt', () => {
    const folder = 'C:\\Users\\ich\\Downloads';
    for (const name of ['..\\..\\Startup\\x.bat', 'C:\\Windows\\x', '\\\\server\\share\\x', 'a:b', '..', '...', '.. ', 'a/../../b', '..\\', 'x\\..\\..\\y']) {
      const target = path.win32.resolve(folder, windowsFileName(name));
      expect(path.win32.dirname(target), name).toBe(folder);
      expect(path.win32.basename(target), name).not.toMatch(/[\\/:*?"<>|]|[. ]$/);
    }
  });

  it('meidet Gerätenamen und Zeichen, die Windows nicht kennt', () => {
    expect(windowsFileName('con')).toBe('con_');
    expect(windowsFileName('NUL.txt')).toBe('NUL_.txt');
    expect(windowsFileName('lpt1.tar.gz')).toBe('lpt1_.tar.gz');
    expect(windowsFileName('2026-12-26T10:00:00.log')).toBe('2026-12-26T10：00：00.log');
    expect(windowsFileName('a\nb')).toBe('a␊b');
    expect(windowsFileName('ende. ')).toBe('ende．␠');
  });

  it('ändert auf dem Mac nichts', () => {
    expect(localFileName('a:b\\c', false)).toBe('a:b\\c');
    expect(localFileName('a:b\\c', true)).toBe('a：b＼c');
  });
});

describe('Pfade auf Windows', () => {
  const home = 'C:\\Users\\ich';
  const { parent, resolve, child, entryTowards, steps } = WINDOWS_PATHS;

  it('findet den übergeordneten Ordner bis zu den Laufwerken', () => {
    expect(parent('C:\\Users\\ich')).toBe('C:\\Users');
    expect(parent('C:\\Users')).toBe('C:\\');
    expect(parent('C:\\')).toBe(DRIVES);
    expect(parent(DRIVES)).toBe(DRIVES);
    expect(parent('\\\\nas\\daten\\a')).toBe('\\\\nas\\daten\\');
    expect(parent('\\\\nas\\daten\\')).toBe(DRIVES);
  });

  it.each([
    ['', home], ['D:', 'D:\\'], ['d:/daten/x', 'D:\\daten\\x'], ['/', DRIVES], ['~', home], ['~/logs', `${home}\\logs`],
    ['~\\logs\\', `${home}\\logs`], ['Desktop', `${home}\\Desktop`], ['..', 'C:\\Users'], ['..\\..\\..\\..', 'C:\\'],
    ['\\Windows', 'C:\\Windows'], ['"C:\\Program Files"', 'C:\\Program Files'], ['\\\\nas\\daten', '\\\\nas\\daten\\'],
  ])('löst „%s“ auf', (input, expected) => {
    expect(resolve(home, input, home)).toBe(expected);
  });

  it('bleibt bei den Laufwerken, wenn ein Name allein nichts bedeutet', () => {
    expect(resolve(DRIVES, 'Desktop', home)).toBe(DRIVES);
  });

  it('setzt Namen vom Server sicher ein', () => {
    expect(child('C:\\', 'a')).toBe('C:\\a');
    expect(child(home, '..\\x')).toBe(`${home}\\..＼x`);
  });

  it('zeigt den Weg und den Eintrag, aus dem man kommt', () => {
    expect(steps('C:\\Users\\ich')).toEqual([
      { name: 'PC', path: DRIVES }, { name: 'C:', path: 'C:\\' }, { name: 'Users', path: 'C:\\Users' }, { name: 'ich', path: home },
    ]);
    expect(steps(DRIVES)).toEqual([{ name: 'PC', path: DRIVES }]);
    expect(entryTowards('C:\\', home)).toBe('C:\\Users');
    expect(entryTowards(DRIVES, home)).toBe('C:\\');
    expect(entryTowards('D:\\', home)).toBeNull();
    expect(entryTowards(home, 'C:\\')).toBeNull();
    expect(isLocalFolder(DRIVES, true)).toBe(false);
    expect(isLocalFolder(DRIVES, false)).toBe(true);
  });
});

describe('Tastenkürzel auf Windows', () => {
  const press = (code: string, held: string, key = code.replace(/^(Key|Digit)/, '').toLowerCase()): ShortcutKeys => ({
    code, key, metaKey: held.includes('Win'), ctrlKey: held.includes('Strg'), altKey: held.includes('Alt'), shiftKey: held.includes('Umschalt'),
  });
  const mac = (event: ShortcutKeys, context: Partial<Parameters<typeof shortcutKeys>[1]> = {}): string => {
    const { metaKey, altKey, shiftKey, code } = shortcutKeys(event, { isInShell: true, ...context }, true);
    return metaKey ? `⌘${altKey ? '⌥' : ''}${shiftKey ? '⇧' : ''}${code}` : '';
  };

  it('überlässt der Shell ihre Tasten', () => {
    for (const code of ['KeyA', 'KeyC', 'KeyD', 'KeyE', 'KeyF', 'KeyK', 'KeyL', 'KeyP', 'KeyR', 'KeyT', 'KeyW', 'KeyZ']) {
      expect(mac(press(code, 'Strg')), code).toBe('');
    }
    expect(mac(press('ArrowLeft', 'Alt'))).toBe('');
    expect(mac(press('KeyC', 'Win'))).toBe('');
  });

  it('kopiert mit Strg+C nur eine Auswahl', () => {
    expect(mac(press('KeyC', 'Strg'), { hasSelection: true })).toBe('⌘KeyC');
    expect(mac(press('KeyC', 'Strg Umschalt'))).toBe('⌘KeyC');
    expect(mac(press('KeyV', 'Strg'))).toBe('⌘KeyV');
  });

  it('hält AltGr für das, was es ist', () => {
    for (const code of ['KeyQ', 'KeyE', 'Digit7', 'Digit0', 'KeyV', 'KeyG']) expect(mac(press(code, 'Strg Alt'))).toBe('');
  });

  it('kennt die Kürzel mit Umschalt', () => {
    expect(mac(press('KeyP', 'Strg Umschalt'))).toBe('⌘⇧KeyP');
    expect(mac(press('KeyS', 'Strg Umschalt'))).toBe('⌘⇧KeyD');
    expect(mac(press('KeyG', 'Strg Umschalt'))).toBe('⌘⌥KeyG');
    expect(mac(press('KeyL', 'Strg Umschalt'))).toBe('⌘⌥KeyP');
    expect(mac(press('KeyN', 'Strg Umschalt'))).toBe('⌘⇧KeyN');
    expect(mac(press('ArrowUp', 'Strg Umschalt'))).toBe('⌘ArrowUp');
    expect(mac(press('KeyQ', 'Strg Umschalt'))).toBe('');
  });

  it('zoomt auch mit deutscher Tastatur und wechselt Tabs und Bereiche', () => {
    expect(mac(press('BracketRight', 'Strg', '+'))).toBe('⌘BracketRight');
    expect(mac(press('Slash', 'Strg', '-'))).toBe('⌘Slash');
    expect(mac(press('Digit3', 'Strg'))).toBe('⌘Digit3');
    expect(mac(press('ArrowLeft', 'Alt'), { isSplit: true })).toBe('⌘⌥ArrowLeft');
  });

  it('nimmt außerhalb des Terminals einfach Strg', () => {
    expect(mac(press('KeyK', 'Strg'), { isInShell: false })).toBe('⌘KeyK');
    expect(mac(press('Tab', 'Strg'), { isInShell: false })).toBe('');
    expect(hasCommandKey(press('KeyA', 'Strg'), true)).toBe(true);
    expect(hasCommandKey(press('KeyA', 'Strg Alt'), true)).toBe(false);
    expect(hasCommandKey(press('KeyA', 'Strg'), false)).toBe(false);
  });

  it('lässt auf dem Mac alles, wie es ist', () => {
    const event = press('KeyC', 'Strg Win');
    expect(shortcutKeys(event, { isInShell: true }, false)).toEqual(event);
  });

  it('nennt sie beim richtigen Namen', () => {
    expect(shortcutName('⌘⇧P', 'elsewhere', true)).toBe('Strg+Umschalt+P');
    expect(shortcutName('⌘,', 'elsewhere', true)).toBe('Strg+,');
    expect(shortcutName('⌘K', 'elsewhere', true)).toBe('Strg+K');
    expect(shortcutName('⌘K', 'shell', true)).toBe('Strg+Umschalt+K');
    expect(shortcutName('⌘↵', 'shell', true)).toBe('Strg+Eingabe');
    expect(shortcutName('⌘⌫', 'elsewhere', true)).toBe('Entf');
    expect(shortcutName('⌘K', 'shell', false)).toBe('⌘K');
  });
});

describe('Shell und Rechte auf Windows', () => {
  const env = { ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\ich\\AppData\\Local', SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\System32\\cmd.exe' };

  it('nimmt die neueste PowerShell und sonst, was da ist', () => {
    expect(windowsShell(env, () => true)).toEqual({ file: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', args: ['-NoLogo'] });
    expect(windowsShell(env, (file) => file.includes('v1.0')).file).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(windowsShell(env, () => false)).toEqual({ file: env.ComSpec, args: [] });
  });

  it('lädt nichts hoch, das jeder ändern darf', () => {
    const file = { mode: 0o100666, isDirectory: () => false } as fs.Stats;
    const folder = { mode: 0o040666, isDirectory: () => true } as fs.Stats;
    expect([uploadMode(file, true), uploadMode(folder, true), uploadMode(file, false)]).toEqual([0o644, 0o755, 0o666]);
  });

  it('mischt die Farbe der Fensterleiste', () => {
    expect(mixColors('#ffffff', '#000000', 0.4)).toBe('#666666');
    expect(mixColors('#18181b', '#09090b', 0)).toBe('#09090b');
  });
});

describe('Schlüssel ohne ssh-keygen', () => {
  let home: string;
  const isWindows = process.platform === 'win32';

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'wayterm-test-'));
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it.each([['ed25519', ''], ['ed25519', 'geheim ä1'], ['rsa', 'geheim']] as const)('erzeugt %s mit „%s“, den OpenSSH versteht', async (type, passphrase) => {
    const key = await KeyService.generateKey({ name: 'neu', type, comment: 'ich@pc', passphrase });
    expect(key.isEncrypted).toBe(passphrase !== '');
    expect(KeyService.listKeys()).toMatchObject([{ name: 'neu', type, isEncrypted: passphrase !== '', fingerprint: key.fingerprint }]);
    expect(key.publicKey).toMatch(/^ssh-\S+ \S+ ich@pc$/);
    if (isWindows) return;
    const keygen = (...args: string[]) => execFileSync('ssh-keygen', args, { encoding: 'utf8' }).trim();
    expect(keygen('-y', '-P', passphrase, '-f', key.path).split(' ')[1]).toBe(key.publicKey!.split(' ')[1]);
    expect(keygen('-l', '-f', key.publicKeyPath!)).toContain(key.fingerprint!);
  }, 60_000);
});
