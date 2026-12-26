import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Session } from 'ssh2';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import type { SshLinks } from '../electron/services/SshLinks';
import { LocalFileService } from '../electron/services/LocalFileService';
import { SFTPService } from '../electron/services/SFTPService';
import { createQueue } from '../src/components/sftp/useTransferQueue';
import type { SSHHost, TransferProgressEvent } from '../src/types';
import { connectWithCredentials, type SecretAnswer, type SecretRequest } from '../src/utils/credentials';
import type { TransferQueue, TransferTarget } from '../src/utils/transferQueue';
import { testLinks } from './helpers/links';
import { hasSftpServer, recordingWindow, sftpSession, shellSession, startSshServer, TEST_PASSWORD, testHost } from './helpers/sshTestServer';

vi.mock('electron', () => ({}));
delete process.env.SSH_AUTH_SOCK;

// The queue of the file manager with the real services behind it, over a real connection.

let mac: string;
let server: string;
let links: SshLinks;
let files: SFTPService;
let queue: TransferQueue;
const onDone = vi.fn();
const onTargetChanged = vi.fn();
const askOverwrite = vi.fn();
const askSecret = vi.fn<(request: SecretRequest) => Promise<SecretAnswer | null>>();

beforeEach(() => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wayterm-queue-'));
  mac = path.join(base, 'mac');
  server = path.join(base, 'server');
  fs.mkdirSync(mac);
  fs.mkdirSync(server);
  ({ links } = testLinks());
  files = new SFTPService(links);
  vi.resetAllMocks();

  const { window, events } = recordingWindow();
  const send = window.webContents.send.bind(window.webContents);
  window.webContents.send = (channel: string, data: unknown) => {
    send(channel, data);
    events.length = 0;
    if (channel === 'transfer:progress') queue.progress(data as TransferProgressEvent);
  };
  vi.stubGlobal('window', {
    electronAPI: {
      uploadSFTP: (host: SSHHost, from: string, to: string, id: string) => files.uploadFile(host, from, to, id, window),
      downloadSFTP: (host: SSHHost, from: string, to: string, id: string) => files.downloadFile(host, from, to, id, window),
      findExistingSFTP: (host: SSHHost, folder: string, names: string[]) => files.findExistingNames(host, folder, names),
      findExistingLocal: async (folder: string, names: string[]) => names.filter((name) => LocalFileService.exists(path.join(folder, name))),
      resolveSFTPPath: (host: SSHHost, folder: string, id: string) => files.resolveDirectoryPath(host, folder, id),
      cancelTransfer: async (id: string) => files.cancelTransfer(id),
    },
  });
  ({ queue } = createQueue({
    withCredentials: (target, connect) => connectWithCredentials(target, connect, { getHosts: () => [], ask: askSecret, save: async () => {} }),
    askOverwrite,
    onDone,
    onTargetChanged,
    onProtocol: () => {},
  }));
});

afterEach(() => {
  files.closeAll();
  links.closeAll();
  vi.unstubAllGlobals();
  fs.rmSync(path.dirname(mac), { recursive: true, force: true });
});

async function start(session: (session: Session) => void = sftpSession(server)): Promise<{ host: SSHHost; stop: () => void }> {
  const { port, stop } = await startSshServer({ session });
  onTestFinished(stop);
  return { host: testHost(port), stop };
}

/** Files on this Mac with their own name as content. */
const sources = (...names: string[]) => names.map((name) => {
  const file = path.join(mac, name);
  fs.writeFileSync(file, name);
  return { name, path: file };
});
/** Large enough to be interrupted. */
const large = (folder: string, name: string) => {
  const file = path.join(folder, name);
  fs.writeFileSync(file, 'Anfang');
  fs.truncateSync(file, 200 * 1024 * 1024);
  return { name, path: file };
};
const upload = (host: SSHHost): TransferTarget => ({ kind: 'upload', host, folder: server });
const states = () => queue.getJobs().map(({ name, state }) => `${name}: ${state}`);
const finished = () => vi.waitFor(() => {
  expect(queue.getJobs().filter(({ state }) => state === 'waiting' || state === 'running')).toEqual([]);
}, { timeout: 10_000, interval: 5 });
const read = (folder: string, name: string) => fs.readFileSync(path.join(folder, name), 'utf8');

it.skipIf(!hasSftpServer).each([
  { kind: 'SFTP', session: () => sftpSession(server) },
  { kind: 'SCP', session: () => shellSession(server) },
])('uploads what is new and leaves the rest alone over $kind', async ({ session }) => {
  const { host } = await start(session());
  fs.writeFileSync(path.join(server, 'b ü.txt'), 'vom Kollegen');
  askOverwrite.mockResolvedValue('skip');
  queue.add(upload(host), sources('a.txt', 'b ü.txt', 'c.txt'));
  await finished();
  expect(askOverwrite).toHaveBeenCalledTimes(1);
  expect(askOverwrite.mock.calls[0][0]).toMatchObject({ targetDirectory: server, existingNames: ['b ü.txt'], newCount: 2, server: host });
  expect(states()).toEqual(['a.txt: done', 'b ü.txt: cancelled', 'c.txt: done']);
  expect(['a.txt', 'b ü.txt', 'c.txt'].map((name) => read(server, name))).toEqual(['a.txt', 'vom Kollegen', 'c.txt']);
  expect(onTargetChanged).toHaveBeenLastCalledWith(upload(host));
});

it.skipIf(!hasSftpServer)('goes on with the next file after a cancelled one, and can finish it later', async () => {
  const { host } = await start();
  const big = large(server, 'big.bin');
  fs.writeFileSync(path.join(server, 'small.txt'), 'klein');
  queue.add({ kind: 'download', host, folder: mac }, [big, { name: 'small.txt', path: path.join(server, 'small.txt') }]);
  await vi.waitFor(() => expect(queue.getJobs()[0].percent).toBeGreaterThan(0), { timeout: 5000, interval: 1 });
  queue.cancel(queue.getJobs()[0].id);
  await finished();
  expect(states()).toEqual(['big.bin: cancelled', 'small.txt: done']);
  expect(read(mac, 'small.txt')).toBe('klein');

  queue.retry([queue.getJobs()[0].id]);
  await finished();
  expect(states()).toEqual(['big.bin: done', 'small.txt: done']);
  expect(fs.statSync(path.join(mac, 'big.bin')).size).toBe(fs.statSync(big.path).size);
  // The incomplete file was its own
  expect(askOverwrite).not.toHaveBeenCalled();
});

it.skipIf(!hasSftpServer)('gives up on a server that is gone', async () => {
  const { host, stop } = await start();
  const big = large(server, 'big.bin');
  queue.add({ kind: 'download', host, folder: mac }, [big, ...['x', 'y'].map((name) => ({ name, path: path.join(server, name) }))]);
  await vi.waitFor(() => expect(queue.getJobs()[0].percent).toBeGreaterThan(0), { timeout: 5000, interval: 1 });
  stop();
  await finished();
  expect(states()).toEqual(['big.bin: failed', 'x: failed', 'y: failed']);
  expect(queue.getJobs()[1].note).not.toBe('');
});

it.skipIf(!hasSftpServer)('reports a file that cannot be transferred, and goes on', async () => {
  const { host } = await start();
  fs.writeFileSync(path.join(server, 'there.txt'), 'da');
  queue.add({ kind: 'download', host, folder: mac }, ['missing.txt', 'there.txt'].map((name) => ({ name, path: path.join(server, name) })));
  await finished();
  expect(states()).toEqual(['missing.txt: failed', 'there.txt: done']);
  expect(queue.getJobs()[0].note).not.toBe('');
});

it.skipIf(!hasSftpServer)('asks for a password once for all files', async () => {
  const { host } = await start();
  askSecret.mockResolvedValue({ secret: TEST_PASSWORD, save: false });
  queue.add(upload({ ...host, password: undefined }), sources('a.txt', 'b.txt', 'c.txt'));
  await finished();
  expect(states()).toEqual(['a.txt: done', 'b.txt: done', 'c.txt: done']);
  expect(askSecret).toHaveBeenCalledTimes(1);
});

it.skipIf(!hasSftpServer)('does not ask again for every file if the user does not want to log in', async () => {
  const { host } = await start();
  askSecret.mockResolvedValue(null);
  const secretless = { ...host, password: undefined };
  queue.add({ kind: 'download', host: secretless, folder: mac }, ['a', 'b', 'c'].map((name) => ({ name, path: path.join(server, name) })));
  await finished();
  expect(states()).toEqual(['a: cancelled', 'b: cancelled', 'c: cancelled']);
  expect(askSecret).toHaveBeenCalledTimes(1);
});
