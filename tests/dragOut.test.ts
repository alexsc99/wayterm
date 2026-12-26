import { execFileSync, spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { BrowserWindow, Item, WebContents } from 'electron';
import type { Session } from 'ssh2';
import { DragOutService } from '../electron/services/DragOutService';
import { SFTPService } from '../electron/services/SFTPService';
import type { TransferProgressEvent } from '../src/types';
import { TRANSFER_CANCELLED } from '../src/utils/transferNotice';
import { testLinks } from './helpers/links';
import { hasSftpServer, recordingWindow, sftpSession, shellSession, startSshServer, testHost, type TestServer } from './helpers/sshTestServer';

const electron = vi.hoisted(() => ({ temp: '', window: null as unknown }));
vi.mock('electron', () => ({
  app: { getPath: (name: string) => (name === 'temp' ? electron.temp : '/nicht/erlaubt') },
  BrowserWindow: { fromWebContents: () => electron.window },
  nativeImage: { createFromBuffer: (data: Buffer, options: object) => ({ data, options }) },
}));
delete process.env.SSH_AUTH_SOCK;

let dir: string;
let window: BrowserWindow;
let progress: () => TransferProgressEvent[];
let files: SFTPService;
let drags: DragOutService;
let server: TestServer | null;
let closeLinks: () => void;

const at = (relativePath: string): string => path.join(dir, relativePath);
const write = (relativePath: string, content = relativePath): string => {
  fs.mkdirSync(path.dirname(at(relativePath)), { recursive: true });
  fs.writeFileSync(at(relativePath), content);
  return at(relativePath);
};
const connect = async (session: (session: Session) => void) => {
  server = await startSshServer({ session });
  return testHost(server.port);
};
/** Everything in the temporary folder, without the changing part of the names. */
const leftInTemp = (): string[] => fs.readdirSync(electron.temp, { recursive: true, encoding: 'utf8' })
  .map((name) => name.replace(/^wayterm-drag-\d+-\w{6}/, 'eigener').replace(/download-\w{6}/, 'download'))
  .sort();

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayterm-out-'));
  electron.temp = at('temp');
  fs.mkdirSync(electron.temp);
  const recorded = recordingWindow();
  ({ window } = recorded);
  electron.window = window;
  progress = () => recorded.events.filter(({ channel }) => channel === 'transfer:progress').map(({ data }) => data as TransferProgressEvent);
  const { links } = testLinks();
  files = new SFTPService(links);
  closeLinks = () => links.closeAll();
  drags = new DragOutService(files);
  server = null;
});

afterEach(() => {
  files.closeAll();
  closeLinks();
  server?.stop();
  spawnSync('/usr/bin/chflags', ['-R', 'nouchg', dir]);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe.each([
  { mode: 'SFTP', session: sftpSession, skip: !hasSftpServer },
  { mode: 'the shell', session: shellSession, skip: false },
])('files of a server over $mode', ({ session, skip }) => {
  const prepareAll = async (remotePaths: string[], id = 't') => drags.prepare(await connect(session(dir)), remotePaths, id, window.webContents);
  const prepare = async (remotePaths: string[], id?: string) => (await prepareAll(remotePaths, id)).files;

  it.skipIf(skip)('are downloaded into a folder that nobody else can read', async () => {
    const remote = [write('server/a.txt'), at('server/ordner'), write('server/leer', '')];
    write('server/ordner/unter/b.txt');
    const local = await prepare(remote);
    expect(local.map((item) => path.basename(item))).toEqual(['a.txt', 'ordner', 'leer']);
    expect(fs.readFileSync(local[0], 'utf8')).toBe('server/a.txt');
    expect(fs.readFileSync(path.join(local[1], 'unter/b.txt'), 'utf8')).toBe('server/ordner/unter/b.txt');
    expect(fs.readFileSync(local[2], 'utf8')).toBe('');
    for (let folder = path.dirname(local[0]); folder !== electron.temp; folder = path.dirname(folder)) {
      expect(folder.startsWith(electron.temp)).toBe(true);
      expect((fs.statSync(folder).mode & 0o777).toString(8)).toBe('700');
    }
    expect(progress().length).toBeGreaterThan(0);
    expect(new Set(progress().map(({ transferId }) => transferId))).toEqual(new Set(['t']));
    // One progress for all of them, which does not start again with each file
    const percents = progress().map(({ percent }) => percent);
    expect(percents).toEqual([...percents].sort((a, b) => a - b));
    expect(percents[0]).toBe(33);
    expect(percents.at(-1)).toBe(100);
  });

  it.skipIf(skip)('do not replace each other', async () => {
    const remote = ['a/datei.txt', 'b/datei.txt', 'c/Datei.TXT', 'd/datei 2.txt', 'e/ohne', 'f/ohne'].map((name) => write(`server/${name}`));
    fs.mkdirSync(at('server/g/ohne'), { recursive: true });
    const local = await prepare([...remote, at('server/g/ohne')]);
    expect(local.map((item) => path.basename(item))).toEqual(['datei.txt', 'datei 2.txt', 'Datei 3.TXT', 'datei 2 2.txt', 'ohne', 'ohne 2', 'ohne 3']);
    expect(local.slice(0, 6).map((item) => fs.readFileSync(item, 'utf8'))).toEqual(remote.map((item) => path.relative(dir, item)));
    // A second drag must not touch the first one, which the Finder may still be copying.
    const [again] = await prepare([remote[1]], 'zweite');
    expect(path.basename(again)).toBe('datei.txt');
    expect(fs.readFileSync(local[0], 'utf8')).toBe('server/a/datei.txt');
  });

  it.skipIf(skip)('keep unusual names', async () => {
    const names = ['ende ', '-r', "it's", 'Größe', '.versteckt', 'a:b', '~'];
    write('server/ende', 'die falsche');
    const local = await prepare(names.map((name) => write(`server/${name}`)));
    expect(local.map((item) => path.basename(item))).toEqual(names);
    expect(local.map((item) => fs.readFileSync(item, 'utf8'))).toEqual(names.map((name) => `server/${name}`));
  });

  it.skipIf(skip)('leave nothing behind after an error', async () => {
    await expect(prepare([write('server/a.txt'), at('server/fehlt'), write('server/b.txt')])).rejects.toThrow();
    expect(leftInTemp()).toEqual(['eigener']);
  });

  it.skipIf(skip)('tell what is missing in a folder', async () => {
    write('server/ordner/a.txt');
    fs.chmodSync(write('server/ordner/geheim.txt'), 0o000);
    const { files: [folder], skipped } = await prepareAll([at('server/ordner'), write('server/b.txt')]);
    expect(fs.readdirSync(folder)).toEqual(['a.txt']);
    expect(skipped).toEqual([expect.stringContaining('geheim.txt')]);
  });

  it.skipIf(skip)('can be cancelled in the middle', async () => {
    const big = write('server/big.bin', '');
    fs.truncateSync(big, 200 * 1024 * 1024);
    const running = prepare([write('server/a.txt'), big]);
    const ended = expect(running).rejects.toThrow(TRANSFER_CANCELLED);
    await vi.waitFor(() => expect(progress().some(({ currentFile }) => currentFile === 'big.bin')).toBe(true), { interval: 1 });
    expect(files.cancelTransfer('t')).toBe(true);
    await ended;
    expect(leftInTemp()).toEqual(['eigener']);
    // What was on its way to the disk must not come back either.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(leftInTemp()).toEqual(['eigener']);
  });

  it.skipIf(skip)('can be cancelled before they begin', async () => {
    const host = await connect(session(dir));
    files.cancelTransfer('t');
    await expect(drags.prepare(host, [write('server/a.txt')], 't', window.webContents)).rejects.toThrow(TRANSFER_CANCELLED);
    expect(leftInTemp()).toEqual(['eigener']);
  });

  it.skipIf(skip)('are gone after the app has quit during a download', async () => {
    const big = write('server/big.bin', '');
    fs.truncateSync(big, 200 * 1024 * 1024);
    const ended = expect(prepare([big])).rejects.toThrow();
    await vi.waitFor(() => expect(progress().length).toBeGreaterThan(0), { interval: 1 });
    for (let round = 0; round < 2; round++) {
      files.closeAll();
      drags.cleanUp();
    }
    expect(leftInTemp()).toEqual([]);
    await ended;
    expect(leftInTemp()).toEqual([]);
  });
});

describe('paths of a hostile server', () => {
  it.each(['/srv/..', '/srv/.', '/', '..', '.', '', '/srv/a\0b'])('refuses %j', async (remotePath) => {
    const download = vi.spyOn(files, 'downloadFile');
    await expect(drags.prepare(testHost(1), ['/srv/a.txt', remotePath], 't', window.webContents)).rejects.toThrow('Pfade ist ungültig');
    expect(download).not.toHaveBeenCalled();
    expect(leftInTemp()).toEqual([]);
  });

  it('stay inside of the temporary folder', async () => {
    const records = ['D0755 0 ordner\n', 'C0644 1 ../../../ausbruch.txt\n', 'x\0'];
    const host = await connect((session) => {
      session.on('subsystem' as never, ((_accept: unknown, reject: () => void) => reject()) as never);
      session.on('exec', (accept, _reject, info) => {
        const channel = accept();
        if (info.command.startsWith('[ -d')) {
          channel.write('1\n');
          channel.exit(0);
          channel.end();
          return;
        }
        channel.on('data', () => records.length > 0 && channel.write(records.shift()!));
      });
    });
    await expect(drags.prepare(host, ['/srv/ordner'], 't', window.webContents)).rejects.toThrow('unzulässigen Dateinamen');
    expect(leftInTemp()).toEqual(['eigener']);
    expect(fs.readdirSync(dir)).toEqual(['temp']);
  });

  it('does not hand over a file that was never sent', async () => {
    vi.spyOn(files, 'downloadFile').mockResolvedValue([]);
    await expect(drags.prepare(testHost(1), ['/srv/a.txt'], 't', window.webContents)).rejects.toThrow('Der Server hat „a.txt“ nicht gesendet.');
  });
});

it.each([[[]], ['/srv/a' as unknown as string[]], [undefined as unknown as string[]]])('downloads nothing for %j', async (remotePaths) => {
  await expect(drags.prepare(testHost(1), remotePaths, 't', window.webContents)).rejects.toThrow('nichts ausgewählt');
});

describe('starting the drag', () => {
  const start = (paths: unknown): Item | undefined => {
    const startDrag = vi.fn<(item: Item) => void>();
    drags.start(paths, { startDrag } as unknown as WebContents);
    return startDrag.mock.calls[0]?.[0];
  };

  it('hands over all files with a picture', () => {
    const paths = [write('a.txt'), at('temp')];
    const item = start(paths)!;
    expect(item.files).toEqual(paths);
    const { data, options } = item.icon as unknown as { data: Buffer; options: { scaleFactor: number } };
    fs.writeFileSync(at('icon.png'), data);
    expect(execFileSync('/usr/bin/sips', ['-g', 'format', '-g', 'pixelWidth', '-g', 'pixelHeight', at('icon.png')], { encoding: 'utf8' }))
      .toMatch(/format: png\s+pixelWidth: 64\s+pixelHeight: 64/);
    expect(options.scaleFactor).toBe(2);
  });

  it.each([undefined, null, 'a.txt', [], [''], ['a.txt'], ['~/a.txt'], [7], { 0: '/tmp', length: 1 }])('refuses %j', (paths) => {
    expect(() => start(paths)).toThrow('gültige Dateipfade');
  });

  it('refuses files that are gone', () => {
    expect(() => start([write('a.txt'), at('weg.txt')])).toThrow(`Diese Datei gibt es nicht mehr: ${at('weg.txt')}`);
  });
});

describe('temporary folders', () => {
  const prepareOne = async (): Promise<string> => {
    vi.spyOn(files, 'downloadFile').mockImplementation(async (_host, _remotePath, localPath) => {
      fs.writeFileSync(localPath, '');
      return [];
    });
    return (await drags.prepare(testHost(1), ['/srv/a.txt'], 't', window.webContents)).files[0];
  };

  it('are removed at the end, and a new one can follow', async () => {
    await prepareOne();
    await prepareOne();
    expect(leftInTemp()).toEqual(['eigener', 'eigener/download', 'eigener/download', 'eigener/download/a.txt', 'eigener/download/a.txt']);
    drags.cleanUp();
    drags.cleanUp();
    expect(leftInTemp()).toEqual([]);
    expect(fs.existsSync(await prepareOne())).toBe(true);
  });

  it('are created again if the system has removed them', async () => {
    fs.rmSync(path.dirname(path.dirname(await prepareOne())), { recursive: true });
    expect(fs.existsSync(await prepareOne())).toBe(true);
  });

  it('do not keep the app from quitting', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const item = await prepareOne();
    execFileSync('/usr/bin/chflags', ['uchg', item]);
    expect(() => drags.cleanUp()).not.toThrow();
    execFileSync('/usr/bin/chflags', ['nouchg', item]);
    drags.cleanUp();
    expect(leftInTemp()).toEqual([]);
  });

  it('of crashed runs are removed at the start, but no others', async () => {
    const other = spawn('/bin/sleep', ['30']);
    onTestFinished(() => void other.kill());
    const { pid: ended } = spawnSync('/usr/bin/true');
    const gone = [`wayterm-drag-${ended}-abcdef`, `wayterm-drag-${process.pid}-abcdef`];
    // Process 1 belongs to root and cannot be signalled.
    const kept = [`wayterm-drag-${other.pid}-abcdef`, 'wayterm-drag-1-abcdef', 'wayterm-drag-', 'wayterm-drag-x-1', 'anderes', `x-wayterm-drag-${ended}-abcdef`];
    for (const name of [...gone, ...kept]) write(`temp/${name}/ordner/a.txt`);
    fs.symlinkSync(at('temp/anderes'), at(`temp/wayterm-drag-${ended}-link`));
    new DragOutService(files);
    await vi.waitFor(() => expect(fs.readdirSync(electron.temp).sort()).toEqual([...kept].sort()));
    for (const name of kept) expect(fs.existsSync(at(`temp/${name}/ordner/a.txt`))).toBe(true);
  });

  it('do not keep the app from starting if there are none', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    electron.temp = at('fehlt');
    expect(() => new DragOutService(files)).not.toThrow();
  });
});
