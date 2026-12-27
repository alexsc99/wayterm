import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { utils } from 'ssh2';
import { EventEmitter } from 'events';
import type { BrowserWindow, MessageBoxOptions } from 'electron';
import type { Connection } from 'ssh2';
import { HostKeyVerifier } from '../electron/services/HostKeyVerifier';
import type { ConnectOptions, SshLinks } from '../electron/services/SshLinks';
import type { SSHHost } from '../src/types';
import { HOST_KEY_UNCONFIRMED, isHostKeyError, isLoginRequired, jumpHostErrorPrefix } from '../src/utils/credentials';
import { testLinks } from './helpers/links';
import { allowForwarding, newEd25519Key, recordingWindow, startSshServer, testHost, type TestServer } from './helpers/sshTestServer';

const UNKNOWN = 'Unbekannter Host-Schlüssel';
const CHANGED = 'Host-Schlüssel geändert';
const REPLACE = 'Host-Schlüssel ersetzen';

const electron = vi.hoisted(() => ({
  userData: '',
  showMessageBox: vi.fn<(window: unknown, options: MessageBoxOptions) => Promise<{ response: number }>>(),
}));
vi.mock('electron', () => ({
  app: { getPath: () => electron.userData },
  dialog: { showMessageBox: electron.showMessageBox },
}));

const rsaKey = utils.generateKeyPairSync('rsa', { bits: 2048 }).private;
const ecdsaKey = utils.generateKeyPairSync('ecdsa', { bits: 256 }).private;
const ed25519Key = newEd25519Key();

let server: TestServer | null = null;
let otherServer: TestServer | null = null;
const verifier = new HostKeyVerifier(() => recordingWindow().window);
let links: SshLinks;
let savedHosts: SSHHost[];

/** Dialogs with these titles are accepted, all others are left with Esc. */
let accepted: string[];

beforeEach(() => {
  electron.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'wayterm-hostkeys-'));
  vi.stubEnv('HOME', electron.userData);
  vi.stubEnv('SSH_AUTH_SOCK', undefined);
  savedHosts = [];
  links = testLinks(() => savedHosts, { hostKeyVerifier: verifier }).links;
  accepted = [UNKNOWN];
  electron.showMessageBox.mockReset();
  electron.showMessageBox.mockImplementation(async (_window, { title = '', cancelId = -1 }) => ({ response: accepted.includes(title) ? 1 : cancelId }));
});
afterEach(() => {
  links.closeAll();
  server?.stop();
  otherServer?.stop();
  server = null;
  otherServer = null;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(electron.userData, { recursive: true, force: true });
});

const keyFile = () => path.join(electron.userData, 'known-host-keys.json');
const storedKeys = () => JSON.parse(fs.readFileSync(keyFile(), 'utf8'));
const dialogs = () => electron.showMessageBox.mock.calls.map(([, options]) => options.title);

async function connect(host: SSHHost = testHost(server!.port), options?: ConnectOptions): Promise<void> {
  (await links.connect(host, options)).close();
}

/** Connects to a server with these keys, always under the same address. */
async function connectTo(hostKeys: string[]): Promise<void> {
  const port = server?.port;
  server?.stop();
  server = await startSshServer({ hostKeys, port });
  await connect();
}

const errorOf = (connection: Promise<void>): Promise<string> =>
  connection.then(() => 'connected', (error: Error) => error.message);

/** Leaves the next dialog open until the returned function presses a button. */
function holdNextDialog(): (response: number) => void {
  const { promise, resolve } = Promise.withResolvers<{ response: number }>();
  electron.showMessageBox.mockReturnValueOnce(promise);
  return (response) => resolve({ response });
}

it.each([
  ['ssh-rsa', rsaKey],
  ['ecdsa-sha2-nistp256', ecdsaKey],
])('recognises a server by its %s key after it got further keys', async (type, key) => {
  await connectTo([key]);
  expect(storedKeys()).toMatchObject([{ algorithm: type }]);
  await connectTo([ed25519Key, key, rsaKey]);
  expect(dialogs()).toEqual(['Unbekannter Host-Schlüssel']);
  expect(storedKeys()).toHaveLength(1);
});

it('takes a window that goes away for a no and asks the next question', async () => {
  const window = Object.assign(new EventEmitter(), { isDestroyed: () => false });
  const closable = new HostKeyVerifier(() => window as unknown as BrowserWindow);
  const verify = (hostname: string) => closable.verify(hostname, 22, Buffer.from(hostname), () => true);
  // Never answered, as on macOS after `destroy()`.
  holdNextDialog();
  const first = verify('erster');
  const second = verify('zweiter');
  await vi.waitFor(() => expect(window.listenerCount('closed')).toBe(1));
  window.emit('closed');
  expect(await first).toBe('Host-Schlüssel wurde nicht bestätigt.');
  expect(await second).toBeNull();
  expect(dialogs()).toHaveLength(2);
  expect(window.listenerCount('closed')).toBe(0);
});

it('still refuses a server whose key was replaced', async () => {
  await connectTo([ed25519Key]);
  await expect(connectTo([newEd25519Key()])).rejects.toThrow(/Host-Schlüssel .* hat sich geändert/);
  await expect(connectTo([rsaKey])).rejects.toThrow(/Host-Schlüssel .* hat sich geändert/);
  expect(dialogs()).toEqual(['Unbekannter Host-Schlüssel', 'Host-Schlüssel geändert', 'Host-Schlüssel geändert']);
  expect(storedKeys()).toMatchObject([{ algorithm: 'ssh-ed25519' }]);
});

it('asks for the most modern key of an unknown server', async () => {
  await connectTo([rsaKey, ecdsaKey, ed25519Key]);
  expect(storedKeys()).toMatchObject([{ algorithm: 'ssh-ed25519' }]);
});

it('stays connected when the server renews the session keys', async () => {
  let connection: Connection | undefined;
  server = await startSshServer({ onClient: (client) => { connection = client; } });
  const link = await links.connect(testHost(server.port));
  const closed = vi.fn();
  link.client.on('close', closed);
  await new Promise<void>((resolve) => connection!.rekey(resolve));
  expect(closed).not.toHaveBeenCalled();
  link.close();
});

describe('replacing a changed key', () => {
  it('takes over the new key after two confirmations, for this address and port only', async () => {
    await connectTo([ed25519Key]);
    const [before] = storedKeys();
    const others = [
      { ...before, port: before.port + 1 },
      { ...before, hostname: 'localhost' },
    ];
    fs.writeFileSync(keyFile(), JSON.stringify([others[0], before, others[1]]));

    accepted = [CHANGED, REPLACE];
    await connectTo([rsaKey]);
    expect(dialogs()).toEqual([UNKNOWN, CHANGED, REPLACE]);
    const [first, replaced, last] = storedKeys();
    expect([first, last]).toEqual(others);
    expect(replaced).toEqual({ ...before, algorithm: 'ssh-rsa', fingerprint: expect.not.stringMatching(before.fingerprint) });

    await connect();
    expect(dialogs()).toHaveLength(3);
    // The former key is now the changed one.
    accepted = [];
    expect(await errorOf(connectTo([ed25519Key]))).toMatch(/hat sich geändert/);
  });

  it('keeps the old key if the second confirmation is refused', async () => {
    await connectTo([ed25519Key]);
    const before = storedKeys();
    accepted = [CHANGED];
    const error = await errorOf(connectTo([newEd25519Key()]));
    expect(error).toMatch(/Host-Schlüssel .* hat sich geändert/);
    expect(isHostKeyError(error)).toBe(true);
    expect(dialogs()).toEqual([UNKNOWN, CHANGED, REPLACE]);
    expect(storedKeys()).toEqual(before);
  });

  it('names address, key types and fingerprints, and refuses unless told otherwise', async () => {
    await connectTo([ed25519Key]);
    const [before] = storedKeys();
    accepted = [CHANGED, REPLACE];
    await connectTo([rsaKey]);
    const [after] = storedKeys();
    const [changed, replace] = electron.showMessageBox.mock.calls.slice(1).map(([, options]) => options);
    // Without the invisible break opportunities in the fingerprints.
    const detailOf = (dialog: MessageBoxOptions) => dialog.detail?.replaceAll('\u200B', '');
    for (const dialog of [changed, replace]) {
      expect(dialog).toMatchObject({ defaultId: 0, cancelId: 0, buttons: ['Ablehnen', expect.any(String)] });
      expect(dialog.message).toContain(`127.0.0.1:${server!.port}`);
      expect(detailOf(dialog)).toContain(`Neuer Fingerabdruck:\n${after.fingerprint}\n`);
    }
    expect(detailOf(changed)).toContain('Schlüsseltyp: ssh-rsa (bisher ssh-ed25519)\n');
    expect(detailOf(changed)).toContain(`Bisheriger Fingerabdruck:\n${before.fingerprint}\n`);
    expect(detailOf(changed)).toContain('Angriff');
  });

  it('does not overwrite an entry that was changed while the question was open', async () => {
    await connectTo([ed25519Key]);
    const [before] = storedKeys();
    const edited = [{ ...before, fingerprint: 'SHA256:anderer' }];
    accepted = [CHANGED];
    electron.showMessageBox.mockImplementation(async (_window, { title }) => {
      if (title === REPLACE) fs.writeFileSync(keyFile(), JSON.stringify(edited));
      return { response: 1 };
    });
    expect(await errorOf(connectTo([newEd25519Key()]))).toBe('Der Host-Schlüssel hat sich während der Bestätigung geändert.');
    expect(storedKeys()).toEqual(edited);
  });

  it('works the same for a jump host and for the server behind it', async () => {
    server = await startSshServer({ hostKeys: [ed25519Key], onClient: allowForwarding });
    otherServer = await startSshServer({ hostKeys: [ed25519Key] });
    const jump = testHost(server.port, { label: 'Sprung' });
    const target = testHost(otherServer.port, { jumpHostId: jump.id });
    savedHosts = [jump];
    await connect(target);
    const [jumpKey, targetKey] = storedKeys();

    server.stop();
    server = await startSshServer({ hostKeys: [newEd25519Key()], port: jump.port, onClient: allowForwarding });
    const jumpError = await errorOf(connect(target));
    expect(jumpError).toMatch(/^Jump-Host „Sprung“ \(127\.0\.0\.1\): Der Host-Schlüssel .* hat sich geändert/);
    expect(isHostKeyError(jumpError)).toBe(true);
    expect(storedKeys()).toEqual([jumpKey, targetKey]);

    accepted = [CHANGED, REPLACE];
    await connect(target);
    const [newJumpKey, sameTargetKey] = storedKeys();
    expect(newJumpKey).toMatchObject({ port: jump.port, fingerprint: expect.not.stringMatching(jumpKey.fingerprint) });
    expect(sameTargetKey).toEqual(targetKey);

    otherServer.stop();
    otherServer = await startSshServer({ hostKeys: [newEd25519Key()], port: target.port });
    accepted = [];
    expect(await errorOf(connect(target))).toMatch(new RegExp(`^Der Host-Schlüssel von 127\\.0\\.0\\.1:${target.port} hat sich geändert`));
    accepted = [CHANGED, REPLACE];
    await connect(target);
    expect(storedKeys()).toMatchObject([newJumpKey, { port: target.port, fingerprint: expect.not.stringMatching(targetKey.fingerprint) }]);
  });

  it.each([
    ['refused', 0, [CHANGED]],
    ['accepted', 1, [CHANGED, REPLACE]],
  ])('asks once for several connections at the same time (%s)', async (_answer, response, expectedDialogs) => {
    await connectTo([ed25519Key]);
    server!.stop();
    server = await startSshServer({ hostKeys: [newEd25519Key()], port: server!.port });
    accepted = [REPLACE];
    const verify = vi.spyOn(verifier, 'verify');
    const press = holdNextDialog();
    const connections = [errorOf(connect()), errorOf(connect()), errorOf(connect())];
    await vi.waitFor(() => expect(verify).toHaveBeenCalledTimes(3));
    press(response);
    const results = await Promise.all(connections);
    expect(dialogs()).toEqual([UNKNOWN, ...expectedDialogs]);
    const result = response === 1 ? 'connected' : expect.stringMatching(/hat sich geändert/);
    expect(results).toEqual([result, result, result]);
  });

  it('finishes both steps for one server before it asks about the next', async () => {
    server = await startSshServer({ hostKeys: [ed25519Key] });
    otherServer = await startSshServer({ hostKeys: [ed25519Key] });
    const hosts = [testHost(server.port), testHost(otherServer.port)];
    await Promise.all(hosts.map((host) => connect(host)));
    server.stop();
    otherServer.stop();
    server = await startSshServer({ hostKeys: [newEd25519Key()], port: hosts[0].port });
    otherServer = await startSshServer({ hostKeys: [newEd25519Key()], port: hosts[1].port });

    accepted = [CHANGED, REPLACE];
    electron.showMessageBox.mockClear();
    const verify = vi.spyOn(verifier, 'verify');
    const press = holdNextDialog();
    const connections = Promise.all(hosts.map((host) => connect(host)));
    await vi.waitFor(() => expect(verify).toHaveBeenCalledTimes(2));
    expect(dialogs()).toEqual([CHANGED]);
    press(1);
    await connections;
    const asked = electron.showMessageBox.mock.calls.map(([, { title, message }]) => [title, message?.match(/:(\d+)/)?.[1]]);
    const [first, second] = [asked[0][1], asked[2][1]];
    expect(first).not.toBe(second);
    expect(asked).toEqual([[CHANGED, first], [REPLACE, first], [CHANGED, second], [REPLACE, second]]);
  });

  it('ends the automatic reconnection if the server hangs up during the question, and still keeps the answer', async () => {
    await connectTo([ed25519Key]);
    server!.stop();
    server = await startSshServer({ hostKeys: [newEd25519Key()], port: server!.port });
    accepted = [REPLACE];
    const press = holdNextDialog();
    const connection = errorOf(connect());
    await vi.waitFor(() => expect(dialogs()).toEqual([UNKNOWN, CHANGED]));
    server.dropConnections();
    expect(isHostKeyError(await connection)).toBe(true);

    press(1);
    await vi.waitFor(() => expect(dialogs()).toEqual([UNKNOWN, CHANGED, REPLACE]));
    await connect();
    expect(dialogs()).toHaveLength(3);
  });
});

describe('a connection that nobody has asked for', () => {
  const automatic = (host?: SSHHost) => errorOf(connect(host, { automatic: true }));

  it('waits for the user if the key is unknown, and comes about once they have confirmed it', async () => {
    server = await startSshServer({ onClient: allowForwarding });
    otherServer = await startSshServer({});
    const jump = testHost(server.port);
    savedHosts = [jump];
    const errors = [await automatic(), await automatic(testHost(otherServer.port, { jumpHostId: jump.id }))];
    expect(errors).toEqual([HOST_KEY_UNCONFIRMED, jumpHostErrorPrefix(jump) + HOST_KEY_UNCONFIRMED]);
    expect(errors.every(isLoginRequired)).toBe(true);
    expect(dialogs()).toEqual([]);
    expect(fs.existsSync(keyFile())).toBe(false);

    await connect();
    expect(await automatic()).toBe('connected');
    expect(dialogs()).toEqual([UNKNOWN]);
  });

  it('is refused if the key has changed, without a dialog', async () => {
    await connectTo([ed25519Key]);
    const before = storedKeys();
    server!.stop();
    server = await startSshServer({ hostKeys: [newEd25519Key()], port: server!.port });
    const error = await automatic();
    expect(error).toBe(`Der Host-Schlüssel von 127.0.0.1:${server.port} hat sich geändert. ${HOST_KEY_UNCONFIRMED}`);
    expect(isLoginRequired(error)).toBe(true);
    expect(dialogs()).toEqual([UNKNOWN]);
    expect(storedKeys()).toEqual(before);
  });
});
