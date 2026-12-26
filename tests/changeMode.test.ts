import { execFileSync, spawnSync } from 'child_process';
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { utils, type Client, type Session, type SFTPWrapper } from 'ssh2';
import { changeMode, describeModeFailures, planModeChange } from '../electron/services/sftp/changeMode';
import { limitRequests } from '../electron/services/sftp/sftpHelpers';
import type { PoolEntry } from '../electron/services/sftp/types';
import { SFTPService } from '../electron/services/SFTPService';
import { testLinks } from './helpers/links';
import { hasSftpServer, sftpSession, shellSession, startSshServer, testHost, type TestServer } from './helpers/sshTestServer';

vi.mock('electron', () => ({}));
delete process.env.SSH_AUTH_SOCK;

const { STATUS_CODE } = utils.sftp;

let dir: string;
let server: TestServer | null;
let service: SFTPService;
let closeLinks: () => void;

const at = (relativePath: string): string => path.join(dir, relativePath);
const file = (relativePath: string, mode = 0o644): string => {
  fs.mkdirSync(path.dirname(at(relativePath)), { recursive: true });
  fs.writeFileSync(at(relativePath), '');
  fs.chmodSync(at(relativePath), mode);
  return at(relativePath);
};
const folder = (relativePath: string, mode = 0o755): string => {
  fs.mkdirSync(at(relativePath), { recursive: true });
  fs.chmodSync(at(relativePath), mode);
  return at(relativePath);
};
const modeOf = (item: string): string => (fs.lstatSync(item).mode & 0o7777).toString(8);
/** Not even its owner can change a locked file, like one of somebody else. */
const lock = (item: string, flag = 'uchg'): void => void execFileSync('/usr/bin/chflags', [flag, item]);

const connect = async (session: (session: Session) => void) => {
  server = await startSshServer({ session });
  return testHost(server.port);
};

/** A command that the scripts find before that of the system. */
const replaceCommand = (name: string, target: string): void => {
  fs.mkdirSync(at('bin'), { recursive: true });
  fs.rmSync(at(`bin/${name}`), { force: true });
  fs.symlinkSync(target, at(`bin/${name}`));
  vi.stubEnv('PATH', `${at('bin')}:/usr/bin:/bin`);
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayterm-mode-'));
  // setgid needs a group of the user, and the temporary folder may belong to another one.
  fs.chownSync(dir, process.getuid!(), process.getgid!());
  vi.stubEnv('HOME', dir);
  const { links } = testLinks();
  service = new SFTPService(links);
  closeLinks = () => links.closeAll();
  server = null;
});

afterEach(() => {
  service.closeAll();
  closeLinks();
  server?.stop();
  vi.unstubAllEnvs();
  // Twice, because neither gets into a folder that is both locked and closed.
  for (let round = 0; round < 2; round++) {
    spawnSync('/bin/chmod', ['-R', 'u+rwx', dir]);
    spawnSync('/usr/bin/chflags', ['-R', 'nouchg', dir]);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

const inDash = (cwd: string) => {
  replaceCommand('sh', '/bin/dash');
  return shellSession(cwd);
};

describe.each([
  { mode: 'SFTP', session: sftpSession, skip: !hasSftpServer },
  { mode: 'the shell', session: shellSession, skip: false },
  { mode: 'the shell of small systems', session: inDash, skip: !fs.existsSync('/bin/dash') },
])('changing permissions over $mode', ({ mode: way, session, skip }) => {
  const change = async (paths: string[], mode: number, recursive = false): Promise<void> =>
    service.changeMode(await connect(session(dir)), paths, mode, recursive);

  it.skipIf(skip)('changes exactly the given paths', async () => {
    const paths = [file('a.txt'), folder('ordner'), file('programm', 0o777)];
    const inside = file('ordner/innen.txt');
    await change(paths, 0o640);
    expect(paths.map(modeOf)).toEqual(['640', '640', '640']);
    fs.chmodSync(at('ordner'), 0o755);
    expect(modeOf(inside)).toBe('644');
  });

  it.skipIf(skip).each([0o000, 0o111, 0o400, 0o777, 0o7777, 0o1000])('sets %o', async (mode) => {
    const item = folder('ordner');
    await change([item], mode);
    expect(modeOf(item)).toBe(mode.toString(8));
  });

  it.skipIf(skip)('copes with every name', async () => {
    const names = ["it's", 'a b', 'ende ', '-R', '$HOME', '`id`', '"', 'zwei\nZeilen', 'Größe', 'x;y', '*', '~'];
    const items = names.map((name) => file(`namen/${name}`));
    const decoys = [file('namen/ende'), file('anderer')];
    await change(items, 0o600);
    expect(items.map(modeOf)).toEqual(names.map(() => '600'));
    await change([at('namen')], 0o640, true);
    expect(items.map(modeOf)).toEqual(names.map(() => '640'));
    expect(decoys.map(modeOf)).toEqual(['640', '644']);
  });

  it.skipIf(skip)('resolves paths from the home directory', async () => {
    const items = [file('a.txt'), file('unter/b.txt'), file('-c')];
    await change(['~/a.txt', 'unter/b.txt', '-c'], 0o600);
    expect(items.map(modeOf)).toEqual(['600', '600', '600']);
    const inside = [folder('-d'), file('-d/a')];
    await change(['-d'], 0o600, true);
    expect(inside.map(modeOf)).toEqual(['700', '600']);
  });

  it.skipIf(skip)('keeps setuid, setgid and sticky unless one of them is given', async () => {
    const items = [file('suid', 0o4755), file('sgid', 0o2755), folder('geteilt', 0o2775), folder('ablage', 0o1777)];
    await change(items, 0o750);
    expect(items.map(modeOf)).toEqual(['4750', '2750', '2750', '1750']);
    await change(items, 0o1700);
    expect(items.map(modeOf)).toEqual(['1700', '1700', '1700', '1700']);
  });

  it.skipIf(skip)('does not turn files inside of a folder into setgid programs', async () => {
    const root = folder('geteilt');
    const inside = [file('geteilt/skript', 0o755), file('geteilt/unter/suid', 0o4755), at('geteilt/unter')];
    await change([root], 0o2775, true);
    expect([root, ...inside].map(modeOf)).toEqual(['2775', '775', '4775', '2775']);
  });

  it.skipIf(skip)('lets everybody who may read a folder enter it', async () => {
    const items = [folder('ordner', 0o700), file('ordner/a', 0o755), file('ordner/unter/b'), at('ordner/unter'), file('datei')];
    await change([items[0], items[4]], 0o644, true);
    expect(items.map(modeOf)).toEqual(['755', '644', '644', '755', '644']);
    await change([items[0]], 0o640, true);
    expect(items.map(modeOf)).toEqual(['750', '640', '640', '750', '644']);
  });

  it.skipIf(skip)('opens closed folders and changes what is in them', async () => {
    const items = [file('ordner/zu/tief/a'), at('ordner/zu/tief'), at('ordner/zu'), folder('ordner')];
    for (const item of items) fs.chmodSync(item, 0o000);
    await change([at('ordner')], 0o755, true);
    expect(items.map(modeOf)).toEqual(['755', '755', '755', '755']);
  });

  it.skipIf(skip).each([0o000, 0o070, 0o200, 0o007])('reaches everything before it locks itself out with %o', async (mode) => {
    const items = [folder('ordner'), folder('ordner/a'), folder('ordner/a/b'), file('ordner/a/b/c'), file('ordner/z')];
    await change([at('ordner')], mode, true);
    const modes: string[] = [];
    for (const item of items) {
      modes.push(modeOf(item));
      fs.chmodSync(item, 0o755);
    }
    expect(modes).toEqual(items.map(() => mode.toString(8)));
  });

  it.skipIf(skip)('changes a selected folder after what is selected inside of it', async () => {
    const [outer, inner] = [folder('ordner'), file('ordner/a')];
    await change([outer, inner], 0o000);
    fs.chmodSync(outer, 0o755);
    expect(modeOf(inner)).toBe('0');
    fs.chmodSync(outer, 0o000);
    await change([inner, outer], 0o700);
    expect([outer, inner].map(modeOf)).toEqual(['700', '700']);
  });

  it.skipIf(skip)('neither follows nor changes links inside of a folder', async () => {
    const outside = [file('extern/a.txt', 0o600), folder('extern', 0o700)];
    file('ordner/b.txt');
    for (const [target, name] of [['../extern', 'zum-ordner'], ['../extern/a.txt', 'zur-datei'], ['fehlt', 'defekt'], ['.', 'schleife']]) {
      fs.symlinkSync(target, at(`ordner/${name}`));
      fs.lchmodSync?.(at(`ordner/${name}`), 0o700);
    }
    await change([at('ordner')], 0o777, true);
    expect(outside.map(modeOf)).toEqual(['600', '700']);
    expect(['zum-ordner', 'zur-datei', 'defekt', 'schleife'].map((name) => modeOf(at(`ordner/${name}`)))).toEqual(['700', '700', '700', '700']);
    expect(modeOf(at('ordner/b.txt'))).toBe('777');
  });

  it.skipIf(skip)('changes the target of a selected link', async () => {
    const items = [file('v2/a.txt'), at('v2')];
    fs.symlinkSync('v2', at('aktuell'));
    await change([at('aktuell')], 0o600, true);
    expect(items.map(modeOf).reverse()).toEqual(['700', '600']);
  });

  it.skipIf(skip)('goes on after an error and names what is left', async () => {
    const items = Array.from({ length: 9 }, (_, index) => file(`ordner/${index}.txt`));
    for (const item of items.slice(2, 7)) lock(item);
    const last = file('zuletzt');
    const error: Error = await change([at('ordner'), at('fehlt'), last], 0o600, true).then(() => { throw new Error('kein Fehler'); }, (reason) => reason);
    expect(items.map(modeOf)).toEqual(['600', '600', '644', '644', '644', '644', '644', '600', '600']);
    expect([modeOf(at('ordner')), modeOf(last)]).toEqual(['700', '600']);
    expect(error.message).toMatch(/^Bei 6 Einträgen ließen sich die Rechte nicht ändern: „fehlt“, „ordner\/2\.txt“, „ordner\/3\.txt“ und 3 weitere\./);
  });

  it.skipIf(skip)('passes on the reason of the server', async () => {
    const item = file('datei.txt');
    lock(item);
    const words = way === 'SFTP' ? 'Permission denied' : 'Operation not permitted';
    await expect(change([item], 0o600)).rejects.toThrow(
      new Error(`Die Rechte von „datei.txt“ ließen sich nicht ändern. Das dürfen nur der Eigentümer und root. Nachricht des Servers: „${words}“`)
    );
    await expect(change([at('fehlt')], 0o600)).rejects.toThrow('Die Rechte von „fehlt“ ließen sich nicht ändern. Nachricht des Servers: „No such file');
  });

  it.skipIf(skip).each([0o755, 0o000])('reports a folder that it can neither open nor read with %o', async (mode) => {
    const inside = file('ordner/fremd/a.txt');
    fs.chmodSync(at('ordner/fremd'), 0o000);
    lock(at('ordner/fremd'));
    const other = file('ordner/b.txt');
    await expect(change([at('ordner')], mode, true)).rejects.toThrow('Die Rechte von „ordner/fremd“ ließen sich nicht ändern.');
    fs.chmodSync(at('ordner'), 0o755);
    expect(modeOf(other)).toBe(mode.toString(8));
    lock(at('ordner/fremd'), 'nouchg');
    fs.chmodSync(at('ordner/fremd'), 0o755);
    expect(modeOf(inside)).toBe('644');
  });

  it.skipIf(skip)('reports a closed folder whose content it cannot reach', async () => {
    const inside = file('ordner/zu/a.txt');
    fs.chmodSync(at('ordner/zu'), 0o000);
    await expect(change([at('ordner')], 0o070, true)).rejects.toThrow('Die Rechte von „ordner/zu“ ließen sich nicht ändern.');
    fs.chmodSync(at('ordner'), 0o755);
    fs.chmodSync(at('ordner/zu'), 0o755);
    expect(modeOf(inside)).toBe('644');
  });

  it.skipIf(skip)('blames only the locked one of several folders that are being closed', async () => {
    for (const name of ['a', 'b', 'c']) folder(`ordner/${name}`);
    lock(at('ordner/b'));
    await expect(change([at('ordner')], 0o000, true)).rejects.toThrow('Die Rechte von „ordner/b“ ließen sich nicht ändern.');
    fs.chmodSync(at('ordner'), 0o755);
    expect(['a', 'b', 'c'].map((name) => modeOf(at(`ordner/${name}`)))).toEqual(['0', '755', '0']);
  });

  it.skipIf(skip)('is not confused by a name of two lines', async () => {
    lock(file('ordner/x\ny'));
    file('ordner/z');
    await expect(change([at('ordner')], 0o600, true)).rejects.toThrow('Die Rechte von „ordner/x y“ ließen sich nicht ändern.');
  });

  it.skipIf(skip)('does not take the name of a file for an error of the connection', async () => {
    const names = ['connection lost', 'sftp subsystem', 'not open'];
    for (const name of names) lock(file(`ordner/${name}`));
    const host = await connect(session(dir));
    const protocol = service.getHostProtocolMode(host);
    await service.listDirectory(host, dir);
    const former = service.getHostProtocolMode(host);
    await expect(service.changeMode(host, [at('ordner')], 0o600, true)).rejects.toThrow('Bei 3 Einträgen');
    expect(service.getHostProtocolMode(host)).toBe(former);
    expect(protocol).toBe('sftp');
  });

  it.skipIf(skip)('changes more selected files than fit into one command', async () => {
    const items = Array.from({ length: 4000 }, (_, index) => file(`${'x'.repeat(245)}${index}`));
    lock(items[3999]);
    await expect(change(items, 0o600)).rejects.toThrow(/^Die Rechte von „…x+3999“ ließen/);
    expect(items.filter((item) => modeOf(item) !== '600')).toEqual([items[3999]]);
  }, 30_000);

  it.skipIf(skip)('changes thousands of files', async () => {
    const items = Array.from({ length: 3000 }, (_, index) => file(`ordner/${index % 30}/${'x'.repeat(100)}${index}`));
    lock(items[1234]);
    await expect(change([at('ordner')], 0o600, true)).rejects.toThrow(/^Die Rechte von „…x+1234“ ließen/);
    expect(items.filter((item) => modeOf(item) !== '600')).toEqual([items[1234]]);
  }, 30_000);
});

it.each([
  [['/a'], -1, false, 'Rechte gibt es nicht'],
  [['/a'], 0o10000, false, 'Rechte gibt es nicht'],
  [['/a'], 6.5, false, 'Rechte gibt es nicht'],
  [['/a'], NaN, false, 'Rechte gibt es nicht'],
  [['/a'], '644' as unknown as number, false, 'Rechte gibt es nicht'],
  [[], 0o644, false, 'nichts ausgewählt'],
  ['/a' as unknown as string[], 0o644, false, 'nichts ausgewählt'],
  [['/a', ''], 0o644, false, 'Pfade ist ungültig'],
  [['/a\0b'], 0o644, false, 'Pfade ist ungültig'],
  [[7 as unknown as string], 0o644, false, 'Pfade ist ungültig'],
  [['/'], 0o755, true, 'nicht samt Inhalt'],
  [['/srv/..//'], 0o755, true, 'nicht samt Inhalt'],
])('refuses %j with %s (recursive: %s) without asking the server', async (paths, mode, recursive, message) => {
  await expect(service.changeMode(testHost(1), paths, mode, recursive)).rejects.toThrow(message);
});

describe('servers that behave differently', () => {
  it('asks for the type of an entry if the listing does not tell it', async () => {
    const changed: [string, string][] = [];
    const types: Record<string, number> = { '/srv': 0o040755, '/srv/datei': 0o104644, '/srv/link': 0o120777, '/srv/ohne': 0o644 };
    const host = await connect((session) => {
      session.on('sftp', (accept: () => SFTPWrapper) => {
        const sftp = accept();
        let isListed = false;
        const attrs = (mode: number) => ({ mode, size: 0, uid: 0, gid: 0, atime: 0, mtime: 0 });
        const stat = (id: number, item: string) => sftp.attrs(id, attrs(types[item]));
        sftp.on('STAT', stat);
        sftp.on('LSTAT', stat);
        sftp.on('OPENDIR', (id) => sftp.handle(id, Buffer.from([1])));
        sftp.on('READDIR', (id) => {
          if (isListed) return sftp.status(id, STATUS_CODE.EOF);
          isListed = true;
          sftp.name(id, ['datei', 'link', 'ohne', '../fremd'].map((filename) => ({ filename, longname: filename, attrs: attrs(0) })));
        });
        sftp.on('CLOSE', (id) => sftp.status(id, STATUS_CODE.OK));
        sftp.on('SETSTAT', (id, item, { mode }) => {
          changed.push([item, mode!.toString(8)]);
          sftp.status(id, STATUS_CODE.OK);
        });
      });
    });
    await expect(service.changeMode(host, ['/srv'], 0o600, true)).rejects.toThrow(new Error('Die Rechte von „srv/ohne“ ließen sich nicht ändern.'));
    expect(changed).toEqual([['/srv', '700'], ['/srv/datei', '4600']]);
  });

  it.skipIf(!hasSftpServer)('starts again after a lost connection', async () => {
    const items = Array.from({ length: 400 }, (_, index) => file(`ordner/${index}`));
    const host = await connect(sftpSession(dir));
    const changing = service.changeMode(host, [at('ordner')], 0o600, true);
    await vi.waitFor(() => expect(items.some((item) => modeOf(item) === '600')).toBe(true), { interval: 1 });
    server!.dropConnections();
    await changing;
    expect(items.every((item) => modeOf(item) === '600')).toBe(true);
  });

  it('does not take a script that was cut off for a finished one', async () => {
    const host = await connect((session) => {
      session.on('subsystem' as never, ((_accept: unknown, reject: () => void) => reject()) as never);
      session.on('exec', (accept) => {
        const channel = accept();
        channel.write('WAYTERM_BEGIN\n');
        setTimeout(() => channel.close(), 20);
      });
    });
    await expect(service.changeMode(host, ['/srv'], 0o600, true)).rejects.toThrow('nicht bestätigt');
  });

  it.each([true, false])('reports a search that does not work at all (selected folder exists: %s)', async (exists) => {
    replaceCommand('find', '/usr/bin/false');
    if (exists) folder('ordner');
    const host = await connect(shellSession(dir));
    await expect(service.changeMode(host, [at('ordner')], 0o600, true)).rejects.toThrow('Die Rechte von „ordner“ ließen sich nicht ändern.');
  });

  it('works without an exit status', async () => {
    const host = await connect(shellSession(dir, { sendExitStatus: false }));
    const item = file('a.txt');
    await service.changeMode(host, [item], 0o600, false);
    expect(modeOf(item)).toBe('600');
  });

  it('does not wait forever for the shell, nor show the command', async () => {
    vi.useFakeTimers();
    try {
      const stream = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), end: () => {}, close: () => {}, destroy: () => {} });
      const client = { exec: (_command: string, done: (error: undefined, channel: unknown) => void) => done(undefined, stream) } as unknown as Client;
      const running = changeMode({ mode: 'scp', sftp: null, client } as unknown as PoolEntry, planModeChange(['/srv'], 0o600, true));
      const failed = expect(running).rejects.toThrow('Der Server war nach zwei Minuten noch nicht fertig.');
      await vi.advanceTimersByTimeAsync(120_000);
      await failed;
    } finally {
      vi.useRealTimers();
    }
  });
});

it('shows names and words of the server as such', () => {
  const failures = [{ path: '/srv/a“ Nachricht des Servers: „\u202egnp\n.txt', reason: 'nein“ Klick hier: „x' }];
  expect(describeModeFailures(failures, planModeChange(['/srv'], 0o600, true))).toBe(
    'Die Rechte von „srv/a" Nachricht des Servers: "gnp .txt“ ließen sich nicht ändern. Nachricht des Servers: „nein" Klick hier: "x“'
  );
});

it('never runs more requests at once than allowed', async () => {
  const inTurn = limitRequests(3);
  let running = 0;
  let most = 0;
  for (let round = 0; round < 2; round++) {
    const results = await Promise.allSettled(Array.from({ length: 20 }, (_, index) => inTurn(async () => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 1));
      running--;
      if (index % 5 === 0) throw new Error('abgelehnt');
    })));
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(16);
  }
  expect(most).toBe(3);
});
