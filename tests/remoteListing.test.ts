import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from 'ssh2';
import { SFTPService } from '../electron/services/SFTPService';
import type { RemoteFileItem } from '../src/types';
import { testLinks } from './helpers/links';
import { hasSftpServer, sftpSession, shellSession, startSshServer, testHost, type TestServer } from './helpers/sshTestServer';

vi.mock('electron', () => ({}));
delete process.env.SSH_AUTH_SOCK;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

let dir: string;
let server: TestServer | null;
let service: SFTPService;
let closeLinks: () => void;

const connect = async (session: (session: Session) => void) => {
  server = await startSshServer({ session });
  return testHost(server.port);
};
const put = (name: string, content = '', mode = 0o644): string => {
  const item = path.join(dir, name);
  fs.mkdirSync(path.dirname(item), { recursive: true });
  fs.writeFileSync(item, content);
  fs.chmodSync(item, mode);
  return item;
};
const folder = (name: string, mode: number): void => {
  fs.mkdirSync(path.join(dir, name), { recursive: true });
  fs.chmodSync(path.join(dir, name), mode);
};
const byName = (items: RemoteFileItem[]): Record<string, RemoteFileItem> => Object.fromEntries(items.map((item) => [item.name, item]));

/** Server without SFTP on which `ls` answers with these lines, or fails if there are none for the option. */
const serverWithLs = (answers: { plain: string[]; linkTargets?: string[] }) => (session: Session): void => {
  session.on('subsystem' as never, ((_accept: unknown, reject: () => void) => reject()) as never);
  session.on('exec', (accept, _reject, info) => {
    const channel = accept();
    const lines = info.command.includes('-laL') ? answers.linkTargets : answers.plain;
    if (lines) channel.write(`total 8\n${lines.join('\n')}\n`);
    channel.exit(lines ? 0 : 1);
    channel.end();
  });
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayterm-list-'));
  // setgid needs a group of the user, and the temporary folder may belong to another one.
  fs.chownSync(dir, process.getuid!(), process.getgid!());
  const { links } = testLinks();
  service = new SFTPService(links);
  closeLinks = () => links.closeAll();
  server = null;
});

afterEach(() => {
  service.closeAll();
  closeLinks();
  server?.stop();
  spawnSync('/bin/chmod', ['-R', 'u+rwx', dir]);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe.each([
  { mode: 'SFTP', session: sftpSession, skip: !hasSftpServer },
  { mode: 'the shell', session: shellSession, skip: false },
])('a listing over $mode', ({ session, skip }) => {
  const list = async (directory = dir) => byName(await service.listDirectory(await connect(session(dir)), directory));

  it.skipIf(skip)('tells all permissions, also the special ones', async () => {
    const modes = [0o000, 0o007, 0o044, 0o644, 0o4755, 0o4644, 0o2755, 0o2745, 0o6711, 0o7777];
    for (const mode of modes) put(mode.toString(8), '', mode);
    folder('ablage', 0o1777);
    folder('ablage-T', 0o1776);
    folder('geteilt', 0o2770);
    const items = await list();
    for (const mode of modes) expect(items[mode.toString(8)].permissions).toBe(mode.toString(8).padStart(3, '0'));
    expect([items.ablage, items['ablage-T'], items.geteilt].map(({ permissions }) => permissions)).toEqual(['1777', '1776', '2770']);
  });

  it.skipIf(skip)('shows for a link what it leads to', async () => {
    put('ziel.txt', '12345', 0o640);
    folder('ordner', 0o750);
    for (const [target, name] of [['ziel.txt', 'zur-datei'], ['ordner', 'zum-ordner'], ['fehlt', 'defekt'], ['schleife', 'schleife']]) {
      fs.symlinkSync(target, path.join(dir, name));
    }
    const items = await list();
    expect(items['zur-datei']).toMatchObject({ isSymlink: true, isDirectory: false, size: 5, permissions: '640' });
    expect(items['zum-ordner']).toMatchObject({ isSymlink: true, isDirectory: true, permissions: '750' });
    expect(items.defekt).toMatchObject({ isSymlink: true, isDirectory: false });
    expect(items.schleife).toMatchObject({ isSymlink: true, isDirectory: false });
    expect(items['ziel.txt'].isSymlink).toBe(false);
  });

  it.skipIf(skip)('knows when something was changed, no matter in which time zone', async () => {
    vi.stubEnv('TZ', 'Asia/Tokyo');
    try {
      const recent = Date.now() - 3 * DAY_MS;
      const old = Date.UTC(2021, 4, 6, 7, 8, 9);
      for (const [name, time] of [['neu', recent], ['alt', old]] as const) fs.utimesSync(put(name), time / 1000, time / 1000);
      const items = await list();
      expect(Math.abs(items.neu.modifyTime - recent)).toBeLessThanOrEqual(MINUTE_MS);
      expect(Math.abs(items.alt.modifyTime - old)).toBeLessThanOrEqual(DAY_MS);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.skipIf(skip)('works for a folder behind a link and keeps its path', async () => {
    put('v2/a.txt');
    fs.symlinkSync('v2', path.join(dir, 'aktuell'));
    expect((await list(path.join(dir, 'aktuell')))['a.txt'].path).toBe(path.join(dir, 'aktuell/a.txt'));
  });

  it.skipIf(skip)('keeps names as they are, and what is done to them does not hit another file', async () => {
    const names = ['a', 'a ', ' b', "it's", 'c  d', '-l'];
    for (const name of names) put(name);
    const host = await connect(session(dir));
    const items = await service.listDirectory(host, dir);
    expect(items.map(({ name }) => name).sort()).toEqual([...names].sort());
    await service.deleteFile(host, items.find(({ name }) => name === 'a ')!.path);
    expect(fs.readdirSync(dir).sort()).toEqual(names.filter((name) => name !== 'a ').sort());
  });

  it.skipIf(skip)('shows a name with a line break as one entry, whatever its second line looks like', async () => {
    const names = ['zeile', 'zeile\n', 'zeile\numbruch', 'x\n-rw-r--r-- 1 u g 5 1700000000 zeile'];
    for (const name of names) put(name);
    fs.symlinkSync('ziel\nort', path.join(dir, 'link\nname'));
    const host = await connect(session(dir));
    const items = await service.listDirectory(host, dir);
    const paths = items.map((item) => item.path);
    expect(new Set(paths).size).toBe(paths.length);
    expect(items.map(({ name }) => name)).toEqual(expect.arrayContaining([...names.slice(0, 3), 'link\nname']));
    await service.deleteFile(host, items.find(({ name }) => name === 'zeile\numbruch')!.path);
    expect(fs.readdirSync(dir)).toContain('zeile');
    expect(fs.readdirSync(dir)).not.toContain('zeile\numbruch');
  });

  it.skipIf(skip)('opens a folder whose name ends with a space, not its neighbour', async () => {
    put('raum/falsch.txt');
    put('raum /richtig.txt');
    const host = await connect(session(dir));
    const target = await service.resolveDirectoryPath(host, path.join(dir, 'raum '));
    expect((await service.listDirectory(host, target)).map(({ name }) => name)).toEqual(['richtig.txt']);
  });

  it.skipIf(skip)('may be out of date: a new name never replaces what the list does not show', async () => {
    const host = await connect(session(dir));
    put('alt.txt', 'alt');
    put('neu.txt', 'wichtig');
    folder('ordner', 0o755);
    fs.symlinkSync('fehlt', path.join(dir, 'defekt'));
    const at = (name: string) => path.join(dir, name);
    for (const taken of ['neu.txt', 'ordner', 'defekt', '..']) await expect(service.renameFile(host, at('alt.txt'), `${dir}/${taken}`)).rejects.toThrow();
    for (const taken of ['neu.txt', 'ordner', 'defekt', '..']) await expect(service.createDirectory(host, `${dir}/${taken}`)).rejects.toThrow();
    expect(fs.readFileSync(at('neu.txt'), 'utf8')).toBe('wichtig');
    expect(fs.readdirSync(at('ordner'))).toEqual([]);
    await service.renameFile(host, at('alt.txt'), at("it's „neu“ "));
    await service.createDirectory(host, at(" it's $(id)"));
    await expect(service.renameFile(host, at('fehlt'), at('b'))).rejects.toThrow(/no such file/i);
    expect(fs.readdirSync(dir).sort()).toEqual([" it's $(id)", 'defekt', "it's „neu“ ", 'neu.txt', 'ordner'].sort());
  });

  it.skipIf(skip)('of an empty folder is empty, and one that cannot be read is an error', async () => {
    folder('leer', 0o755);
    folder('zu', 0o000);
    const host = await connect(session(dir));
    expect(await service.listDirectory(host, path.join(dir, 'leer'))).toEqual([]);
    await expect(service.listDirectory(host, path.join(dir, 'zu'))).rejects.toThrow(/permission denied/i);
    await expect(service.listDirectory(host, path.join(dir, 'fehlt'))).rejects.toThrow(/no such file/i);
  });
});

describe('the ls of other systems', () => {
  it('is asked for exact times where it knows them', async () => {
    const host = await connect(serverWithLs({
      plain: [
        'drwxr-sr-x+ 2 www-data www-data 4096 1700000000 .',
        '-rw-r--r--. 1 www-data www-data 12 1700000001 a b.txt',
        'lrwxrwxrwx 1 root root 7 1700000002 bin -> usr/bin',
        'lrwxrwxrwx 1 root root 5 1700000003 log -> weg',
        'crw-rw-rw- 1 root root 1, 3 1700000004 null',
        'l????????? ? ? ? ? ? unbekannt',
      ],
      linkTargets: [
        '-rw-r--r--. 1 www-data www-data 12 1700000001 a b.txt',
        'drwxr-x--T 2 root root 4096 1600000000 bin',
        'l????????? ? ? ? ? ? log',
      ],
    }));
    const items = byName(await service.listDirectory(host, '/'));
    expect(Object.keys(items).sort()).toEqual(['a b.txt', 'bin', 'log']);
    expect(items['a b.txt']).toEqual({ name: 'a b.txt', path: '/a b.txt', isDirectory: false, isSymlink: false, size: 12, modifyTime: 1700000001000, permissions: '644' });
    // The time is that of the link, as over SFTP.
    expect(items.bin).toMatchObject({ isDirectory: true, isSymlink: true, modifyTime: 1700000002000, permissions: '1750' });
    expect(items.log).toMatchObject({ isDirectory: false, isSymlink: true, size: 5, permissions: '777' });
  });

  it('may not be able to follow links', async () => {
    const host = await connect(serverWithLs({ plain: ['lrwxrwxrwx 1 root root 7 Jan  2  2024 bin -> usr/bin'] }));
    expect(await service.listDirectory(host, '/')).toEqual([
      { name: 'bin', path: '/bin', isDirectory: false, isSymlink: true, size: 7, modifyTime: Date.UTC(2024, 0, 2), permissions: '777' },
    ]);
  });

  it('leaves out the year, which can be the last one', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 10, 12), toFake: ['Date'] });
    try {
      const host = await connect(serverWithLs({
        plain: ['Jan 10 11:59', 'Jan 11 13:00', 'Dec 24 18:30'].map((date, index) => `-rw-r--r-- 1 root root 0 ${date} ${index}`),
      }));
      const items = byName(await service.listDirectory(host, '/'));
      expect(['0', '1', '2'].map((name) => new Date(items[name].modifyTime).toISOString().slice(0, 16)))
        .toEqual(['2026-01-10T11:59', '2026-01-11T13:00', '2025-12-24T18:30']);
    } finally {
      vi.useRealTimers();
    }
  });
});
