import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { utils, type Session, type SFTPWrapper } from 'ssh2';
import { SFTPService } from '../electron/services/SFTPService';
import {
  hasSftpServer,
  recordingWindow,
  sftpSession,
  shellSession,
  startSshServer,
  testHost,
  type TestServer,
} from './helpers/sshTestServer';
import { testLinks } from './helpers/links';

vi.mock('electron', () => ({}));

const { STATUS_CODE } = utils.sftp;

let dir: string;
let target: string;
let server: TestServer | null = null;
let service: SFTPService;

const connect = async (session: (session: Session) => void) => {
  server = await startSshServer({ session });
  return testHost(server.port);
};
const write = (relativePath: string, content: string) => {
  const file = path.join(dir, relativePath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
};
const download = async (session: (session: Session) => void, remotePath: string, localPath = target) =>
  service.downloadFile(await connect(session), remotePath, localPath, `t-${Math.random()}`, recordingWindow().window);
/** Relative paths of all files below a directory. */
const filesIn = (root: string, prefix = ''): string[] =>
  fs
    .readdirSync(path.join(root, prefix), { withFileTypes: true })
    .flatMap((entry) => {
      const relative = path.join(prefix, entry.name);
      return entry.isDirectory() ? filesIn(root, relative) : [relative];
    })
    .sort();

/** Hostile SFTP server: `/srv/ordner` is a directory containing exactly the given names. */
const hostileSftp = (names: string[]) => (session: Session): void => {
  session.on('sftp', (accept: () => SFTPWrapper) => {
    const sftp = accept();
    const payload = Buffer.from('VOM SERVER\n');
    const attrs = (mode: number, size = 0) => ({ mode, size, uid: 0, gid: 0, atime: 0, mtime: 0 });
    const file = attrs(0o100644, payload.length);
    const directory = attrs(0o040755);
    const handle = Buffer.from([1]);
    let listed = false;
    const stat = (id: number, remote: string) =>
      sftp.attrs(id, remote === '/srv' || remote === '/srv/ordner' ? directory : file);
    sftp.on('REALPATH', (id, remote) => {
      const filename = remote === '.' ? '/srv' : remote;
      sftp.name(id, [{ filename, longname: filename, attrs: directory }]);
    });
    sftp.on('STAT', stat);
    sftp.on('LSTAT', stat);
    sftp.on('OPENDIR', (id) => {
      listed = false;
      sftp.handle(id, handle);
    });
    sftp.on('READDIR', (id) => {
      if (listed) return sftp.status(id, STATUS_CODE.EOF);
      listed = true;
      sftp.name(id, names.map((filename) => ({ filename, longname: filename, attrs: file })));
    });
    sftp.on('OPEN', (id) => sftp.handle(id, handle));
    sftp.on('FSTAT', (id) => sftp.attrs(id, file));
    sftp.on('READ', (id, _handle, offset, length) =>
      offset >= payload.length
        ? sftp.status(id, STATUS_CODE.EOF)
        : sftp.data(id, payload.subarray(offset, offset + length))
    );
    sftp.on('CLOSE', (id) => sftp.status(id, STATUS_CODE.OK));
  });
};

/** Hostile SCP server: answers `scp -f` with the given protocol records. */
const hostileScp = (records: string[], isDirectory: boolean) => (session: Session): void => {
  session.on('subsystem' as never, ((_accept: unknown, reject: () => void) => reject()) as never);
  session.on('exec', (accept, _reject, info) => {
    const channel = accept();
    if (info.command.startsWith('[ -d')) {
      channel.write(isDirectory ? '1\n' : '0\n');
      channel.exit(0);
      channel.end();
      return;
    }
    const pending = [...records];
    channel.on('data', (acks: Buffer) => {
      for (let i = 0; i < acks.length; i++) {
        const record = pending.shift();
        if (record === undefined) {
          channel.exit(0);
          channel.end();
          return;
        }
        channel.write(record);
      }
    });
  });
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayterm-download-'));
  target = path.join(dir, 'home/Downloads/ordner');
  write('home/.zshrc', 'ORIGINAL\n');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  service = new SFTPService(testLinks().links);
});

afterEach(() => {
  service.closeAll();
  server?.stop();
  server = null;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('names sent by the server', () => {
  const untouched = () => {
    expect(fs.readFileSync(path.join(dir, 'home/.zshrc'), 'utf8')).toBe('ORIGINAL\n');
    expect(fs.readdirSync(path.join(dir, 'home')).sort()).toEqual(['.zshrc', 'Downloads']);
  };

  it.runIf(process.platform === 'win32')('bleiben auf Windows im Ordner', async () => {
    const names = ['harmlos.txt', '..\\..\\.zshrc', '..\\neu.txt', 'C:\\Windows\\Temp\\x', 'a:b', 'nul', 'ende.'];
    const safe = ['harmlos.txt', '..＼..＼.zshrc', '..＼neu.txt', 'C：＼Windows＼Temp＼x', 'a：b', 'nul_', 'ende．'].sort();
    await download(hostileSftp(names), '/srv/ordner');
    untouched();
    expect(filesIn(path.dirname(target))).toEqual(safe.map((name) => path.join('ordner', name)));
    server?.stop();
    fs.rmSync(target, { recursive: true });
    const records = names.map((name) => `C0644 1 ${name}\n`).flatMap((header) => [header, 'x\0']);
    await download(hostileScp(['D0755 0 ordner\n', ...records, 'E\n'], true), '/srv/ordner');
    untouched();
    expect(filesIn(path.dirname(target))).toEqual(safe.map((name) => path.join('ordner', name)));
  });

  it.each(['../../.zshrc', '../neu.txt', 'unter/ordner.txt', '/etc/x', 'a\0b'])(
    'aborts an SFTP folder download for the name %j',
    async (name) => {
      await expect(download(hostileSftp(['harmlos.txt', name]), '/srv/ordner')).rejects.toThrow('unzulässigen Dateinamen');
      untouched();
      expect(filesIn(path.dirname(target))).toEqual([]);
    }
  );

  it.each([
    ['folder ..', ['D0755 0 ordner\n', 'D0755 0 ..\n', 'D0755 0 ..\n', 'C0644 1 .zshrc\n', 'x\0']],
    ['folder with a path', ['D0755 0 ordner\n', 'D0755 0 ../..\n', 'C0644 1 .zshrc\n', 'x\0']],
    ['file with a path', ['D0755 0 ordner\n', 'C0644 1 ../../.zshrc\n', 'x\0']],
  ])('aborts an SCP folder download: %s', async (_case, records) => {
    await expect(download(hostileScp(records, true), '/srv/ordner')).rejects.toThrow('unzulässigen Dateinamen');
    untouched();
  });

  it('aborts when an SCP server sends a folder instead of the requested file', async () => {
    const records = ['D0755 0 x\n', 'C0644 1 .zshrc\n', 'x\0', 'E\n'];
    await expect(download(hostileScp(records, false), '/srv/datei.txt')).rejects.toThrow('statt der angeforderten Datei');
    untouched();
  });

  it('saves a single SCP file under the requested name', async () => {
    const home = path.join(dir, 'home');
    await download(hostileScp(['C0644 1 .zshrc\n', 'x\0'], false), '/srv/datei.txt', home);
    expect(fs.readFileSync(path.join(home, 'datei.txt'), 'utf8')).toBe('x');
    expect(fs.readFileSync(path.join(home, '.zshrc'), 'utf8')).toBe('ORIGINAL\n');
  });

  it.each([
    { mode: 'SFTP', session: sftpSession, skip: !hasSftpServer },
    { mode: 'SCP', session: shellSession, skip: false },
  ])('keep their spaces over $mode, so that no file replaces another one', async ({ session, skip }) => {
    if (skip) return;
    const names = ['a', 'a ', ' a', 'Icon\r', 'raum /b'];
    for (const name of names) write(`ordner/${name}`, `Inhalt von ${name}`);
    await download(session(dir), path.join(dir, 'ordner'));
    expect(filesIn(target)).toEqual([...names].sort());
    for (const name of names) expect(fs.readFileSync(path.join(target, name), 'utf8')).toBe(`Inhalt von ${name}`);
  });

  it('are not offered in the file list', async () => {
    const host = await connect(hostileSftp(['harmlos.txt', '../../.zshrc', '..', '']));
    expect((await service.listDirectory(host, '/srv/ordner')).map((item) => item.name)).toEqual(['harmlos.txt']);
  });
});

describe.each([
  { mode: 'SFTP', session: sftpSession, skip: !hasSftpServer },
  { mode: 'SCP fallback', session: shellSession, skip: false },
])('symlinks in a folder download over $mode', ({ mode, session, skip }) => {
  const remote = () => path.join(dir, 'server/projekt');

  it.skipIf(skip)('follows links to files and folders', async () => {
    write('server/projekt/a.txt', 'a');
    write('server/projekt/releases/v2/z.txt', 'z');
    write('server/projekt/zz.txt', 'zz');
    write('server/extern/e.txt', 'extern');
    fs.symlinkSync('releases/v2', path.join(remote(), 'current'));
    fs.symlinkSync('../extern', path.join(remote(), 'extern'));
    fs.symlinkSync('a.txt', path.join(remote(), 'link.txt'));

    expect(await download(session(dir), remote())).toEqual([]);
    expect(filesIn(target)).toEqual(['a.txt', 'current/z.txt', 'extern/e.txt', 'link.txt', 'releases/v2/z.txt', 'zz.txt']);
    expect(fs.readFileSync(path.join(target, 'link.txt'), 'utf8')).toBe('a');
  });

  it.skipIf(skip)('leaves out and reports what cannot be downloaded', async () => {
    write('server/projekt/a.txt', 'a');
    write('server/projekt/geheim.txt', 'geheim');
    write('server/projekt/zz.txt', 'zz');
    fs.symlinkSync('fehlt', path.join(remote(), 'defekt'));
    fs.chmodSync(path.join(remote(), 'geheim.txt'), 0o000);

    const skipped = await download(session(dir), remote());
    expect(filesIn(target)).toEqual(['a.txt', 'zz.txt']);
    expect(skipped).toHaveLength(2);
    expect(skipped.join('\n')).toContain('defekt');
    expect(skipped.join('\n')).toContain('geheim.txt');
  });

  it.skipIf(skip)('still fails when the folder itself cannot be read', async () => {
    fs.mkdirSync(remote(), { recursive: true });
    fs.chmodSync(remote(), 0o000);
    try {
      await expect(download(session(dir), remote())).rejects.toThrow(/permission denied/i);
    } finally {
      fs.chmodSync(remote(), 0o755);
    }
  });

  it.skipIf(skip || mode !== 'SFTP')('stops at link loops and special files', async () => {
    write('server/projekt/unter/a.txt', 'a');
    fs.symlinkSync('..', path.join(remote(), 'unter/hoch'));
    fs.symlinkSync('.', path.join(remote(), 'selbst'));
    execFileSync('/usr/bin/mkfifo', [path.join(remote(), 'pipe')]);

    expect((await download(session(dir), remote())).sort()).toEqual(['pipe', 'selbst', 'unter/hoch']);
    expect(filesIn(target)).toEqual(['unter/a.txt']);
  });
});
