import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { utils } from 'ssh2';
import { HostKeyVerifier } from '../electron/services/HostKeyVerifier';
import { connectSsh } from '../electron/services/SshConnection';
import { newEd25519Key, recordingWindow, startSshServer, testHost, type TestServer } from './helpers/sshTestServer';

const electron = vi.hoisted(() => ({
  userData: '',
  showMessageBox: vi.fn(async (_window: unknown, _options: { title: string }) => ({ response: 1 })),
}));
vi.mock('electron', () => ({
  app: { getPath: () => electron.userData },
  dialog: { showMessageBox: electron.showMessageBox },
}));

const rsaKey = utils.generateKeyPairSync('rsa', { bits: 2048 }).private;
const ecdsaKey = utils.generateKeyPairSync('ecdsa', { bits: 256 }).private;
const ed25519Key = newEd25519Key();

let server: TestServer | null = null;
const verifier = new HostKeyVerifier(() => recordingWindow().window);

beforeEach(() => {
  electron.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'wayterm-hostkeys-'));
  electron.showMessageBox.mockClear();
});
afterEach(() => {
  server?.stop();
  server = null;
  fs.rmSync(electron.userData, { recursive: true, force: true });
});

const storedKeys = () => JSON.parse(fs.readFileSync(path.join(electron.userData, 'known-host-keys.json'), 'utf8'));
const dialogs = () => electron.showMessageBox.mock.calls.map(([, options]) => options.title);

/** Connects to a server with these keys, always under the same address. */
async function connectTo(hostKeys: string[]): Promise<void> {
  const port = server?.port;
  server?.stop();
  server = await startSshServer({ hostKeys, port });
  const link = await connectSsh(testHost(server.port), { hostKeyVerifier: verifier, resolveHosts: () => [] });
  link.close();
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
