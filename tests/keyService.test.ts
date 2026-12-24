import fs from 'fs';
import os from 'os';
import path from 'path';
import { utils } from 'ssh2';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KeyService } from '../electron/services/KeyService';

// The real ssh-keygen in a home folder of its own; some tests put a script in front of it.

// Opening a protected key is slow on purpose, and even slower while other tests are running.
vi.setConfig({ testTimeout: 30_000 });

const PASSPHRASE = ' yes "$HOME" `x` \\n äöü 🙂 ';
let home: string;
let sshDir: string;
/** Where the keys are made. */
let tmpDir: string;

const file = (name: string) => path.join(sshDir, name);
/** Everything in ~/.ssh with its content, to see that nothing was left behind or changed. */
const contents = () => Object.fromEntries(fs.readdirSync(sshDir).map((name) => [name, fs.readFileSync(file(name), 'utf8')]));
const opens = (name: string, passphrase?: string) => !(utils.parseKey(fs.readFileSync(file(name)), passphrase) instanceof Error);

/** Script that is found instead of ssh-keygen. */
function replaceKeygen(script: string): void {
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'ssh-keygen'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'wayterm-keys-'));
  sshDir = path.join(home, '.ssh');
  tmpDir = path.join(home, 'tmp');
  fs.mkdirSync(sshDir);
  fs.mkdirSync(tmpDir);
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('TMPDIR', tmpDir);
  // Otherwise the tests would write into the real one.
  expect(KeyService.getSshDirPath()).toBe(sshDir);
});

afterEach(() => {
  const leftovers = fs.readdirSync(tmpDir);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.chmodSync(sshDir, 0o700);
  fs.rmSync(home, { recursive: true, force: true });
  expect(leftovers).toEqual([]);
});

describe('new keys', () => {
  it.each(['ed25519', 'rsa'] as const)('protects an %s key with the passphrase as it was typed', async (type) => {
    const key = await KeyService.generateKey({ name: 'neu', type, comment: 'ich@mac', passphrase: PASSPHRASE });
    expect([opens('neu'), opens('neu', PASSPHRASE.trim()), opens('neu', PASSPHRASE)]).toEqual([false, false, true]);
    expect(Object.keys(contents())).toEqual(['neu', 'neu.pub']);
    expect(['neu', 'neu.pub'].map((name) => (fs.statSync(file(name)).mode & 0o777).toString(8))).toEqual(['600', '644']);
    expect(key).toMatchObject({ name: 'neu', path: file('neu'), type, hasPublic: true, isEncrypted: true });
    expect(key.publicKey).toMatch(/ ich@mac$/);
    expect(KeyService.listKeys()).toEqual([key]);
  });

  it('makes a key without a passphrase if none is given', async () => {
    expect(await KeyService.generateKey({ name: 'offen', type: 'ed25519' })).toMatchObject({ isEncrypted: false });
    expect(opens('offen')).toBe(true);
  });

  it('keeps keys apart that are made at the same time', async () => {
    const names = ['eins', 'zwei'];
    await Promise.all(names.map((name) => KeyService.generateKey({ name, type: 'ed25519', passphrase: name })));
    expect(names.map((name) => opens(name, name))).toEqual([true, true]);
  });

  it('shows the passphrase neither in the arguments nor in the environment', async () => {
    const seen = path.join(home, 'seen');
    replaceKeygen(`{ printf '%s\\n' "$@"; env; } > '${seen}'; exec /usr/bin/ssh-keygen "$@"`);
    await KeyService.generateKey({ name: 'neu', type: 'ed25519', passphrase: 'streng-geheim' });
    expect(fs.readFileSync(seen, 'utf8')).toContain('-t\ned25519\n');
    expect(fs.readFileSync(seen, 'utf8')).not.toContain('streng-geheim');
  });

  it('does not start a program that asks for the passphrase', async () => {
    const askpass = path.join(home, 'askpass');
    const asked = path.join(home, 'asked');
    fs.writeFileSync(askpass, `#!/bin/sh\ntouch '${asked}'\necho falsch\n`, { mode: 0o755 });
    vi.stubEnv('SSH_ASKPASS', askpass);
    vi.stubEnv('SSH_ASKPASS_REQUIRE', 'force');
    vi.stubEnv('DISPLAY', ':0');
    await KeyService.generateKey({ name: 'neu', type: 'ed25519', passphrase: PASSPHRASE });
    expect(opens('neu', PASSPHRASE)).toBe(true);
    expect(fs.existsSync(asked)).toBe(false);
  });

  // ssh-keygen reports success in all these cases, and mostly the key has no passphrase at all.
  it.each([
    ['cut off', 'x'.repeat(1024), ''],
    ['spread over two lines', 'eins\nzwei', ''],
    ['not read', PASSPHRASE, 'exec /usr/bin/ssh-keygen "$@" < /dev/null'],
  ])('leaves no key behind whose passphrase was %s', async (_case, passphrase, script) => {
    if (script) replaceKeygen(script);
    await expect(KeyService.generateKey({ name: 'neu', type: 'ed25519', passphrase })).rejects.toThrow('hat die Passphrase nicht richtig übernommen');
    expect(contents()).toEqual({});
  });

  it.each(['da', 'da.pub'])('does not replace the existing file %s', async (name) => {
    fs.writeFileSync(file(name), 'alt');
    await expect(KeyService.generateKey({ name: 'da', type: 'ed25519', passphrase: PASSPHRASE })).rejects.toThrow(`"${name}" existiert bereits`);
    expect(contents()).toEqual({ [name]: 'alt' });
  });

  it('does not replace a file that appears in the meantime', async () => {
    // Asked whether it may overwrite the file, ssh-keygen would take the "y" of this passphrase for a yes.
    replaceKeygen(`echo alt > '${file('neu')}'; exec /usr/bin/ssh-keygen "$@"`);
    await expect(KeyService.generateKey({ name: 'neu', type: 'ed25519', passphrase: 'yes-man' })).rejects.toThrow('EEXIST');
    expect(contents()).toEqual({ neu: 'alt\n' });
  });

  it.each<[string, () => void, string]>([
    ['~/.ssh is read-only', () => fs.chmodSync(sshDir, 0o500), 'EACCES: permission denied'],
    // It does not count as an existing file, but nothing can be written there.
    ['only the private key fits in', () => fs.symlinkSync('/gibt/es/nicht', file('neu.pub')), 'EEXIST: file already exists'],
  ])('leaves no half key behind if %s', async (_case, prepare, reason) => {
    prepare();
    const before = fs.readdirSync(sshDir);
    await expect(KeyService.generateKey({ name: 'neu', type: 'ed25519', passphrase: PASSPHRASE })).rejects.toThrow(
      new Error(`Der Schlüssel lässt sich nicht in ~/.ssh speichern (${reason}).`));
    expect(fs.readdirSync(sshDir)).toEqual(before);
  });

  it('says why no key was made, without the passphrase', async () => {
    replaceKeygen(`cat > /dev/null
      printf 'Enter passphrase for "key" (empty for no passphrase): Enter same passphrase again: Saving key "key" failed: No space left on device\\r\\n' >&2
      exit 1`);
    const failure = KeyService.generateKey({ name: 'neu', type: 'ed25519', passphrase: PASSPHRASE });
    await expect(failure).rejects.toThrow(/^Saving key "key" failed: No space left on device$/);
    expect(contents()).toEqual({});
  });

  it('says so if ssh-keygen cannot be started', async () => {
    vi.stubEnv('PATH', home);
    await expect(KeyService.generateKey({ name: 'neu', type: 'ed25519', passphrase: PASSPHRASE })).rejects.toThrow('spawn ssh-keygen ENOENT');
    expect(contents()).toEqual({});
  });

  it('survives an ssh-keygen that ends without reading', async () => {
    replaceKeygen('exit 3');
    // More than fits between two processes, so writing it fails.
    const failure = KeyService.generateKey({ name: 'neu', type: 'ed25519', passphrase: 'x'.repeat(2_000_000) });
    await expect(failure).rejects.toThrow('ssh-keygen wurde beendet (3)');
    expect(contents()).toEqual({});
  });
});
