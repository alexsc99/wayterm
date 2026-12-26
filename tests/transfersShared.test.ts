import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import type { Socket } from 'net';
import type { ServerChannel, Session } from 'ssh2';
import { ConnectionPool } from '../electron/services/sftp/ConnectionPool';
import { SFTPService } from '../electron/services/SFTPService';
import { SSHService } from '../electron/services/SSHService';
import type { SshLink, SshLinks } from '../electron/services/SshLinks';
import type { LoginDialogState, SSHHost } from '../src/types';
import { LOGIN_REJECTED, LOGIN_REQUIRED } from '../src/utils/credentials';
import { TRANSFER_CANCELLED } from '../src/utils/transferNotice';
import { testLinks } from './helpers/links';
import { allowForwarding, hasSftpServer, recordingWindow, secondFactor, sftpSession, shellSession, socketOf, startSshServer, testHost } from './helpers/sshTestServer';

vi.mock('electron', () => ({}));
delete process.env.SSH_AUTH_SOCK;

let dir: string;
/** Large enough to be interrupted. */
let big: string;
let hosts: SSHHost[];
let links: SshLinks;
let shown: LoginDialogState[];
let files: SFTPService;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayterm-transfers-'));
  big = path.join(dir, 'big.bin');
  fs.writeFileSync(big, 'Anfang');
  fs.truncateSync(big, 40 * 1024 * 1024);
  fs.appendFileSync(big, 'Ende');
  hosts = [];
  ({ links, shown } = testLinks(() => hosts, {
    answers: ({ phase }) => (phase === 'question' ? { kind: 'answers', answers: ['123456'] } : undefined),
  }));
  files = new SFTPService(links);
});
afterEach(() => {
  files.closeAll();
  links.closeAll();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** SFTP, and a terminal that sends back what it gets. */
const filesAndShell = (session: Session): void => {
  sftpSession(dir)(session);
  session.on('pty', (accept) => accept());
  session.on('shell', (accept) => {
    const channel = accept();
    channel.pipe(channel);
  });
};

async function start(session: (session: Session) => void, { withCode = false } = {}): Promise<SSHHost> {
  const { auth } = secondFactor({ steps: [{ prompt: 'Verification code: ', answer: '123456' }] });
  const server = await startSshServer({ session, auth: withCode ? auth : undefined });
  onTestFinished(server.stop);
  return testHost(server.port);
}

/** Waits until all of these transfers are in the middle of the file. */
const underWay = (events: { channel: string; data: unknown }[], ...ids: string[]): Promise<void> => vi.waitFor(() => {
  const running = events.filter(({ channel }) => channel === 'transfer:progress').map(({ data }) => (data as { transferId: string }).transferId);
  expect(running).toEqual(expect.arrayContaining(ids));
}, { interval: 1 });
const later = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const isComplete = (name: string): boolean => fs.readFileSync(path.join(dir, name)).equals(fs.readFileSync(big));
const questions = (): number => shown.filter(({ phase }) => phase === 'question').length;
const loseConnection = ({ client }: SshLink): void =>
  (client as unknown as { _sock: { destroy: () => void } })._sock.destroy();

it.skipIf(!hasSftpServer).each(['uploadFile', 'downloadFile'] as const)('%s survives the end of another transfer on the same connection', async (transfer) => {
  const host = await start(filesAndShell, { withCode: true });
  const terminals = new SSHService(links);
  const { window, events } = recordingWindow();
  await terminals.connect('s', host, 80, 24, window);
  const [first, second] = ['first', 'second'].map((id) => files[transfer](host, big, path.join(dir, id), id, window));
  await underWay(events, 'first', 'second');
  files.cancelTransfer('second');
  await expect(second).rejects.toThrow('Übertragung abgebrochen');
  events.splice(0);
  await underWay(events, 'first');
  // The user leaves, which ends only what nobody needs.
  files.closeIdle();
  await first;
  expect(isComplete('first')).toBe(true);

  terminals.write('s', 'noch da');
  await vi.waitFor(() => expect(events).toContainEqual({ channel: 'ssh:data:s', data: Buffer.from('noch da') }));
  expect(questions()).toBe(1);
  terminals.disconnectAll();
});

it.skipIf(!hasSftpServer).each([
  { withCode: false, blocks: 32 },
  // Leaves room for the others on the connection.
  { withCode: true, blocks: 8 },
])('closes the file of a cancelled download that was waiting for the disk ($blocks blocks)', async ({ withCode, blocks }) => {
  const host = await start(filesAndShell, { withCode });
  await links.connect(host);
  const { write } = fs;
  const waiting: Parameters<typeof write>[] = [];
  vi.spyOn(fs, 'write').mockImplementation(((...args: Parameters<typeof write>) => { waiting.push(args); }) as never);
  const close = vi.spyOn(fs, 'close');
  onTestFinished(() => { vi.restoreAllMocks(); });
  const download = files.downloadFile(host, big, path.join(dir, 'ziel'), 't', recordingWindow().window);
  await vi.waitFor(() => expect(waiting).toHaveLength(blocks), { timeout: 5000 });
  files.cancelTransfer('t');
  await expect(download).rejects.toThrow('Übertragung abgebrochen');
  await later(50);
  expect(waiting).toHaveLength(blocks);
  for (const args of waiting) write(...args);
  await vi.waitFor(() => expect(close).toHaveBeenCalledWith(waiting[0][0], expect.any(Function)), { timeout: 2000 });
});

it.skipIf(!hasSftpServer)('repeats a transfer after a lost connection, but does not ask the user for that', async () => {
  const opened = vi.spyOn(links, 'openSession');
  for (const withCode of [false, true]) {
    const host = await start(filesAndShell, { withCode });
    const { window, events } = recordingWindow();
    const download = files.downloadFile(host, big, path.join(dir, 'ziel'), 't', window);
    await underWay(events, 't');
    loseConnection((await opened.mock.results.at(-1)!.value as { link: SshLink }).link);
    if (withCode) {
      await expect(download).rejects.toThrow(LOGIN_REQUIRED);
    } else {
      await download;
      expect(isComplete('ziel')).toBe(true);
    }
  }
  expect(questions()).toBe(1);
});

it.skipIf(!hasSftpServer)('repeats what gets no answer because the connection is lost', async () => {
  const pool = new ConnectionPool(links);
  let attempts = 0;
  const folder = await pool.withConnection(await start(filesAndShell), async ({ link, sftp }) => {
    if (++attempts === 1) {
      loseConnection(link);
      await later(1500);
    }
    return new Promise<string>((resolve, reject) => sftp!.realpath(dir, (error, result) => (error ? reject(error) : resolve(result))));
  });
  expect(folder).toBe(fs.realpathSync(dir));
  expect(attempts).toBe(2);
  pool.closeAll();
});

it.skipIf(!hasSftpServer)('asks nobody for a login if they have not opened the folder themselves', async () => {
  const host = await start(filesAndShell, { withCode: true });
  const names = async (automatic: boolean): Promise<string[]> => (await files.listDirectory(host, dir, { automatic })).map(({ name }) => name);
  await expect(names(true)).rejects.toThrow(LOGIN_REQUIRED);
  expect(questions()).toBe(0);
  expect(await names(false)).toEqual(['big.bin']);
  expect(await names(true)).toEqual(['big.bin']);
  expect(questions()).toBe(1);
});

it.skipIf(!hasSftpServer)('does not make the user wait for an attempt that may not ask them', async () => {
  const host = await start(filesAndShell, { withCode: true });
  const automatic = files.listDirectory(host, dir, { automatic: true });
  expect(await files.listDirectory(host, dir)).toHaveLength(1);
  expect(await automatic).toHaveLength(1);
  expect(questions()).toBe(1);
});

it('ends a login that nobody waits for any more, before it asks the user', async () => {
  const asked = Promise.withResolvers<() => void>();
  const { auth } = secondFactor({ steps: [{ prompt: 'Verification code: ', answer: '123456' }] });
  const server = await startSshServer({
    session: shellSession(dir),
    // The first question takes its time.
    auth: (ctx, client) => { if (ctx.method === 'keyboard-interactive') asked.resolve(() => auth(ctx, client)); else auth(ctx, client); },
  });
  onTestFinished(server.stop);
  const host = testHost(server.port);
  const list = files.listDirectory(host, dir, { requestId: 'liste' });
  const check = files.resolveDirectoryPath(host, '.', 'pfad');
  const ask = await asked.promise;
  files.cancelTransfer('liste');
  await expect(list).rejects.toThrow(/^Übertragung abgebrochen$/);
  ask();
  await vi.waitFor(() => expect(questions()).toBe(1));
  await check;

  files.closeIdle();
  links.endUnused();
  const alone = files.resolveDirectoryPath(host, '.', 'allein');
  files.cancelTransfer('allein');
  await expect(alone).rejects.toThrow(/^Übertragung abgebrochen$/);
  await later(50);
  expect(questions()).toBe(1);
});

it('can end the idle connection to one host and leave the others alone', async () => {
  const [deleted, other] = [{ ...await start(shellSession(dir)), id: 'geloescht' }, { ...await start(shellSession(dir)), id: 'anderer' }];
  const opened = vi.spyOn(links, 'openSession');
  for (const host of [deleted, other]) await files.listDirectory(host, dir);
  files.closeIdle('geloescht');
  for (const host of [deleted, other]) await files.listDirectory(host, dir);
  expect(opened.mock.calls.map(([{ id }]) => id)).toEqual(['geloescht', 'anderer', 'geloescht']);
});

it('explains a server that allows no file transfer', async () => {
  const withoutCommands = await start((session) => session.on('subsystem' as never, ((_accept: unknown, reject: () => void) => reject()) as never));
  await expect(files.listDirectory(withoutCommands, dir)).rejects.toThrow(/^Der Server erlaubt keine Dateiübertragung\.$/);
  const server = await startSshServer({ onClient: (client) => client.removeAllListeners('session').on('session', (_accept, reject) => reject()) });
  onTestFinished(server.stop);
  await expect(files.listDirectory(testHost(server.port), dir)).rejects.toThrow(/^Der Server erlaubt keine Dateiübertragung\./);
});

it('takes the way over the jump host as it is saved now', async () => {
  const logins: string[] = [];
  const startJump = async (id: string): Promise<SSHHost> => {
    const server = await startSshServer({ onClient: (client) => { logins.push(id); allowForwarding(client); } });
    onTestFinished(server.stop);
    return testHost(server.port, { id: 'sprung' });
  };
  const target = { ...await start(shellSession(dir)), jumpHostId: 'sprung' };
  for (const id of ['alt', 'neu']) {
    hosts = [await startJump(id)];
    await files.listDirectory(target, dir);
    await files.listDirectory(target, dir);
  }
  expect(logins).toEqual(['alt', 'neu']);
});

it('does not lend a connection to somebody with another password', async () => {
  const host = await start(shellSession(dir));
  await files.listDirectory(host, dir);
  await expect(files.listDirectory({ ...host, password: 'falsch' }, dir)).rejects.toThrow(LOGIN_REJECTED);
});

/** Agrees to every SCP upload. `receive` gets the channel instead of a real scp. */
const scpOnly = (receive: (channel: ServerChannel) => void) => (session: Session): void => {
  session.on('subsystem' as never, ((_accept: unknown, reject: () => void) => reject()) as never);
  session.on('exec', (accept) => {
    const channel = accept();
    channel.write(Buffer.from([0, 0]));
    receive(channel);
  });
};

it.each([
  { mode: 'SFTP', session: sftpSession, skip: !hasSftpServer },
  { mode: 'SCP', session: shellSession, skip: false },
])('cancels a $mode transfer at once if the server does not answer any more', async ({ session, skip }) => {
  if (skip) return;
  const sockets: Socket[] = [];
  const server = await startSshServer({ session: session(dir), onClient: (client) => sockets.push(socketOf(client)) });
  onTestFinished(server.stop);
  const host = testHost(server.port);
  await files.listDirectory(host, dir);
  // What the client sends is not read any more.
  for (const socket of sockets) socket.pause();
  const { window } = recordingWindow();
  for (const start of [
    () => files.downloadFile(host, big, path.join(dir, 'neu.bin'), 'frozen', window),
    () => files.uploadFile(host, big, path.join(dir, 'neu.bin'), 'frozen', window),
  ]) {
    const transfer = start();
    transfer.catch(() => {});
    await later(100);
    files.cancelTransfer('frozen');
    expect(await Promise.race([transfer.catch((error: Error) => error.message), later(1000).then(() => 'waits')])).toBe(TRANSFER_CANCELLED);
  }
  expect(fs.existsSync(path.join(dir, 'neu.bin'))).toBe(false);
});

it('cancels an SCP upload that waits for the server', async () => {
  const host = await start(scpOnly(() => {}));
  const { window, events } = recordingWindow();
  const upload = files.uploadFile(host, big, '/ziel', 't', window);
  await underWay(events, 't');
  await later(100);
  files.cancelTransfer('t');
  await expect(upload).rejects.toThrow('Übertragung abgebrochen');
});

it.each([false, true])('tells why a server has ended an SCP upload (data was flowing: %s)', async (isFlowing) => {
  const host = await start(scpOnly((channel) => {
    if (isFlowing) channel.resume();
    setTimeout(() => {
      channel.write('\x01scp: /ziel: No space left on device\n');
      channel.end();
    }, 30);
  }));
  await expect(files.uploadFile(host, big, '/ziel', 't', recordingWindow().window)).rejects.toThrow(/^scp: \/ziel: No space left on device$/);
});

it('asks a server for SFTP only once if it has none', async () => {
  let requests = 0;
  const host = await start((session) => {
    session.on('subsystem' as never, (() => { requests++; }) as never);
    shellSession(dir)(session);
  });
  const names = async (): Promise<string[]> => (await files.listDirectory(host, dir)).map(({ name }) => name);
  expect(await names()).toEqual(['big.bin']);
  files.closeIdle();
  expect(await names()).toEqual(['big.bin']);
  expect(requests).toBe(1);
  expect(files.getHostProtocolMode(host)).toBe('scp');
});
