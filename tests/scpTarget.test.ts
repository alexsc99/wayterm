import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from 'ssh2';
import { SFTPService } from '../electron/services/SFTPService';
import type { SCPTransferOptions } from '../src/types';
import { testLinks } from './helpers/links';
import {
  hasSftpServer,
  recordingWindow,
  sftpSession,
  shellSession,
  startSshServer,
  testHost,
  type TestServer,
} from './helpers/sshTestServer';

vi.mock('electron', () => ({}));

type StartSession = (home: string) => (session: Session) => void;
type Direction = SCPTransferOptions['direction'];

/** Its SFTP shows other folders than its shell, as on a Synology NAS. */
const differentViews: StartSession = (home) => (session) => {
  shellSession(home)(session);
  session.removeAllListeners('subsystem');
  sftpSession(path.join(home, '..', 'leer'))(session);
};

let dir: string;
let server: TestServer;
let service: SFTPService;
let closeLinks: () => void;

const put = (relativePath: string, content: string): void => {
  const file = path.join(dir, relativePath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

/** Files at the target with their content. */
const targetFiles = (): Record<string, string> => Object.fromEntries(
  fs.readdirSync(path.join(dir, 'ziel'), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .map((file) => [path.relative(path.join(dir, 'ziel'), file), fs.readFileSync(file, 'utf8')])
);

/** Copies from `quelle` to `ziel`. One of the two is the home of the server, the other one that of the user. */
const connect = async (direction: Direction, session: StartSession, forceSCPProtocol: boolean) => {
  const [localHome, remoteHome] = (direction === 'upload' ? ['quelle', 'ziel'] : ['ziel', 'quelle']).map((name) => path.join(dir, name));
  vi.stubEnv('HOME', remoteHome);
  vi.spyOn(os, 'homedir').mockReturnValue(localHome);
  server = await startSshServer({ session: session(remoteHome) });
  return (source: string, target: string): SCPTransferOptions => ({
    host: testHost(server.port),
    direction,
    localPath: `~/${direction === 'upload' ? source : target}`,
    remotePath: direction === 'upload' ? target : source,
    transferId: 't',
    recursive: true,
    forceSCPProtocol,
  });
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayterm-target-'));
  for (const file of ['datei.txt', 'ordner/datei.txt', 'ordner/neu.txt', 'ordner/unter/b.txt']) put(`quelle/${file}`, 'neu');
  for (const file of ['vorhanden.txt', 'voll/datei.txt', 'voll/bleibt.txt', 'voll/unter/b.txt', 'belegt/datei.txt/x']) put(`ziel/${file}`, 'alt');
  for (const folder of ['ziel/leer', 'leer']) fs.mkdirSync(path.join(dir, folder));
  const { links } = testLinks();
  service = new SFTPService(links);
  closeLinks = () => links.closeAll();
});

afterEach(() => {
  service.closeAll();
  closeLinks();
  server.stop();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!hasSftpServer).each([
  { protocol: 'SFTP', session: sftpSession, forceSCPProtocol: false },
  { protocol: 'SCP', session: differentViews, forceSCPProtocol: true },
])('target of a transfer over $protocol', ({ session, forceSCPProtocol }) => {
  describe.each(['upload', 'download'] as const)('%s', (direction) => {
    const targetPath = direction === 'upload' ? 'remotePath' : 'localPath';

    it.each([
      ['datei.txt', 'neu.txt', 'neu.txt', []],
      ['datei.txt', 'vorhanden.txt', 'vorhanden.txt', ['vorhanden.txt']],
      ['datei.txt', 'leer', 'leer/datei.txt', []],
      ['datei.txt', 'voll', 'voll/datei.txt', ['datei.txt']],
      ['datei.txt', 'voll/', 'voll/datei.txt', ['datei.txt']],
      ['ordner', 'fehlt', 'fehlt', []],
      ['ordner', 'leer', 'leer', []],
      ['ordner', 'voll', 'voll', ['datei.txt', 'unter']],
    ])('%s to %s ends up in %s and replaces %j', async (source, target, expected, existingNames) => {
      const options = (await connect(direction, session, forceSCPProtocol))(source, target);
      const found = await service.resolveSCPTarget(options);
      expect(found.existingNames.toSorted()).toEqual(existingNames);

      const before = targetFiles();
      await service.executeSCPTransfer(
        { ...options, [targetPath]: found.path },
        recordingWindow().window
      );
      const after = targetFiles();
      expect(Object.keys(after).filter((file) => after[file] === 'neu').sort()).toEqual(
        source === 'ordner' ? ['datei.txt', 'neu.txt', 'unter/b.txt'].map((file) => `${expected}/${file}`) : [expected]
      );
      const announced = found.existingNames.map((name) => path.relative(path.join(dir, 'ziel'), path.resolve(dir, 'ziel', found.directory, name)));
      const replaced = Object.keys(before).filter((file) => before[file] !== after[file]);
      expect(replaced.filter((file) => !announced.some((name) => file === name || file.startsWith(`${name}/`)))).toEqual([]);
    });

    it.each(['~', '~/fehlt/'])('puts a file into %s under its own name', async (folder) => {
      const options = (await connect(direction, session, forceSCPProtocol))('datei.txt', '');
      const found = await service.resolveSCPTarget({ ...options, [targetPath]: folder });
      expect(found.path.replace(path.join(dir, 'ziel'), '~')).toBe(path.join(folder, 'datei.txt'));
      expect(found.existingNames).toEqual([]);
    });

    it('refuses what cannot work', async () => {
      const optionsFor = await connect(direction, session, forceSCPProtocol);
      const errorFor = (source: string, target: string): Promise<unknown> =>
        service.resolveSCPTarget(optionsFor(source, target)).catch((error: Error) => error.message);
      expect(await errorFor('ordner', 'vorhanden.txt')).toMatch(/^Das Ziel ist eine Datei, kein Ordner: .*vorhanden\.txt$/);
      expect(await errorFor('datei.txt', 'belegt')).toMatch(/^Am Ziel gibt es einen Ordner mit dem Namen der Datei: .*belegt\/datei\.txt$/);
      expect(await errorFor('fehlt.txt', 'leer')).toMatch(/^Die Quelle gibt es nicht: .*fehlt\.txt$/);
    });
  });
});

/** Like `ForceCommand internal-sftp`: whatever is to be run, it gets an SFTP server. */
const nothingButSftp: StartSession = (home) => (session) => {
  sftpSession(home)(session);
  session.on('exec', (accept) => {
    const channel = accept();
    const sftpServer = spawn('/usr/libexec/sftp-server');
    channel.pipe(sftpServer.stdin);
    sftpServer.stdout.pipe(channel, { end: false });
    sftpServer.on('close', () => channel.close());
  });
};

it.skipIf(!hasSftpServer)('asks and uses SFTP on a server without a shell, even if SCP is wanted', async () => {
  const options = (await connect('upload', nothingButSftp, true))('datei.txt', 'voll');
  const { path: remotePath, existingNames, forceSCPProtocol } = await service.resolveSCPTarget(options);
  expect(existingNames).toEqual(['datei.txt']);
  await service.executeSCPTransfer({ ...options, remotePath, forceSCPProtocol }, recordingWindow().window);
  expect(targetFiles()['voll/datei.txt']).toBe('neu');
});

/** Like many network devices: it knows the command scp, but neither a shell nor SFTP. */
const nothingButScp: StartSession = (home) => (session) => {
  session.on('exec', (accept, _reject, { command }) => {
    if (command.startsWith('scp ')) {
      const channel = accept();
      const scp = spawn('/bin/sh', ['-c', command], { cwd: home });
      channel.pipe(scp.stdin);
      scp.stdout.pipe(channel, { end: false });
      scp.on('close', (code) => {
        channel.exit(code ?? 1);
        channel.end();
      });
    } else {
      const channel = accept();
      channel.write('% Invalid input detected\r\n');
      channel.exit(1);
      channel.end();
    }
  });
};

describe('a server that only knows scp', () => {
  it('gets an upload to the path as given, and the user has to know what is there', async () => {
    const options = (await connect('upload', nothingButScp, true))('datei.txt', 'vorhanden.txt');
    const target = await service.resolveSCPTarget(options);
    expect(target).toMatchObject({ path: 'vorhanden.txt', existingNames: [], isUnchecked: true });
    await service.executeSCPTransfer({ ...options, remotePath: target.path }, recordingWindow().window);
    expect(targetFiles()['vorhanden.txt']).toBe('neu');
  });

  it('does not keep Wayterm from checking the target of a download', async () => {
    const options = (await connect('download', nothingButScp, true))('datei.txt', 'voll');
    const target = await service.resolveSCPTarget(options);
    expect(target).toMatchObject({ existingNames: ['datei.txt'], isUnchecked: false });
    await service.executeSCPTransfer({ ...options, localPath: target.path }, recordingWindow().window);
    expect(targetFiles()['voll/datei.txt']).toBe('neu');
  });
});

it('checks a folder without SFTP even if the server has hardly any channels left', async () => {
  let open = 0;
  const optionsFor = await connect('upload', (home) => (session) => {
    open += 1;
    session.on('close', () => { open -= 1; });
    // Without listeners every request is refused.
    if (open <= 2) shellSession(home)(session);
  }, true);
  const names = Array.from({ length: 30 }, (_, index) => `it's ${index} "ü" $(id).txt`);
  for (const name of names) put(`quelle/viele/${name}`, 'neu');
  for (const name of names.slice(10)) put(`ziel/viele/${name}`, 'alt');
  const { existingNames } = await service.resolveSCPTarget(optionsFor('viele', 'viele'));
  expect(existingNames.toSorted()).toEqual(names.slice(10).sort());
});

it('names files with umlauts even if the `ls` of the server prints ? for them', async () => {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  // As in BusyBox.
  fs.writeFileSync(path.join(bin, 'ls'), '#!/bin/sh\n/bin/ls "$@" | LC_ALL=C sed "s/[^ -~]/?/g"\n', { mode: 0o755 });
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  for (const file of ['quelle/ordner/Übersicht.txt', 'ziel/voll/Übersicht.txt']) put(file, 'x');
  const options = (await connect('download', shellSession, true))('ordner', 'voll');
  expect((await service.resolveSCPTarget(options)).existingNames.toSorted()).toEqual(['datei.txt', 'unter', 'Übersicht.txt']);
});

it('can be cancelled like the transfer, also in between', async () => {
  const options = (await connect('upload', shellSession, true))('datei.txt', 'neu.txt');
  const checking = service.resolveSCPTarget(options);
  service.cancelTransfer('t');
  await expect(checking).rejects.toThrow('Übertragung abgebrochen');
  await service.resolveSCPTarget(options);
  service.cancelTransfer('t');
  await expect(service.executeSCPTransfer(options, recordingWindow().window)).rejects.toThrow('Übertragung abgebrochen');
  expect(targetFiles()['neu.txt']).toBeUndefined();
});
