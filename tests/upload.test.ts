import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from 'ssh2';
import { SFTPService } from '../electron/services/SFTPService';
import { LocalFileService } from '../electron/services/LocalFileService';
import type { SSHHost } from '../src/types';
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

let dir: string;
let server: TestServer | null = null;
let service: SFTPService;

const connect = async (session: (session: Session) => void) => {
  server = await startSshServer({ session });
  return testHost(server.port);
};
const put = (relativePath: string, content: string, mode = 0o644) => {
  const file = path.join(dir, relativePath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  fs.chmodSync(file, mode);
  return file;
};
const upload = (host: SSHHost, localPath: string, remotePath: string) =>
  service.uploadFile(host, localPath, remotePath, `t-${Math.random()}`, recordingWindow().window);
const modeOf = (file: string) => (fs.statSync(file).mode & 0o777).toString(8);
/** What the server makes of a requested mode for a new file. */
const afterUmask = (mode: number) => (mode & ~process.umask()).toString(8);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayterm-upload-'));
  fs.mkdirSync(path.join(dir, 'server'));
  service = new SFTPService(testLinks().links);
});

afterEach(() => {
  service.closeAll();
  server?.stop();
  server = null;
  fs.rmSync(dir, { recursive: true, force: true });
});

const exists = async (host: ReturnType<typeof testHost>, file: string): Promise<boolean> =>
  (await service.findExistingNames(host, path.dirname(file), [path.basename(file)])).length === 1;

describe.each([
  { mode: 'SFTP', session: sftpSession, skip: !hasSftpServer },
  { mode: 'SCP fallback', session: shellSession, skip: false },
])('upload over $mode', ({ session, skip }) => {
  it.skipIf(skip)('gives new files the permissions of the local file', async () => {
    const host = await connect(session(dir));
    for (const [name, mode, content] of [
      ['deploy.sh', 0o755, '#!/bin/sh\n'],
      ['geheim.key', 0o600, 'geheim\n'],
      ['text.txt', 0o644, 'text\n'],
      ['leer.sh', 0o700, ''],
    ] as const) {
      const remote = path.join(dir, 'server', name);
      await upload(host, put(name, content, mode), remote);
      expect(fs.readFileSync(remote, 'utf8')).toBe(content);
      expect(modeOf(remote)).toBe(afterUmask(mode));
    }
  });

  it.skipIf(skip)('keeps the permissions inside a folder', async () => {
    const host = await connect(session(dir));
    put('projekt/bin/start', '#!/bin/sh\n', 0o755);
    put('projekt/.env', 'TOKEN=x\n', 0o600);
    await upload(host, path.join(dir, 'projekt'), path.join(dir, 'server/projekt'));
    expect(modeOf(path.join(dir, 'server/projekt/bin/start'))).toBe(afterUmask(0o755));
    expect(modeOf(path.join(dir, 'server/projekt/.env'))).toBe('600');
  });

  it.skipIf(skip)('does not change the permissions of an existing file', async () => {
    const host = await connect(session(dir));
    const remote = put('server/deploy.sh', 'alter Inhalt, länger als der neue\n', 0o640);
    await upload(host, put('deploy.sh', 'neu\n', 0o755), remote);
    expect(fs.readFileSync(remote, 'utf8')).toBe('neu\n');
    expect(modeOf(remote)).toBe('640');
  });

  it.skipIf(skip)('can upload write-protected files', async () => {
    const host = await connect(session(dir));
    const remote = path.join(dir, 'server/fest.txt');
    await upload(host, put('fest.txt', 'fest\n', 0o444), remote);
    expect(fs.readFileSync(remote, 'utf8')).toBe('fest\n');
  });

  it.skipIf(skip)('knows what already exists at the target', async () => {
    const host = await connect(session(dir));
    const file = put("server/it's da.txt", 'x');
    expect(await exists(host, file)).toBe(true);
    expect(await exists(host, path.dirname(file))).toBe(true);
    expect(await exists(host, `${file}.fehlt`)).toBe(false);
    const names = ['zeile', 'zeile\numbruch', 'ende ', 'umbruch'];
    for (const name of names.slice(1, 3)) put(`server/${name}`, 'x');
    expect(await service.findExistingNames(host, path.join(dir, 'server'), names)).toEqual(['zeile\numbruch', 'ende ']);
  });
});

describe('existence checks', () => {
  it.skipIf(!hasSftpServer)('do not take a refused check for a free name', async () => {
    const host = await connect(sftpSession(dir));
    const file = put('server/zu/datei.txt', 'x');
    fs.chmodSync(path.dirname(file), 0o000);
    try {
      await expect(exists(host, file)).rejects.toThrow('Der Server hat das abgelehnt. Nachricht des Servers: „Permission denied“');
    } finally {
      fs.chmodSync(path.dirname(file), 0o755);
    }
  });

  it('work for local files', () => {
    expect(LocalFileService.exists(put('da.txt', 'x'))).toBe(true);
    expect(LocalFileService.exists(path.join(dir, 'fehlt.txt'))).toBe(false);
    expect(LocalFileService.exists('~')).toBe(true);
  });
});
