import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from 'ssh2';
import { SFTPService } from '../electron/services/SFTPService';
import {
  hasSftpServer,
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
const put = (name: string, content: string | Buffer, mode = 0o644) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  fs.chmodSync(file, mode);
  return file;
};
const modeOf = (file: string) => (fs.statSync(file).mode & 0o777).toString(8);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayterm-editor-'));
  service = new SFTPService(testLinks().links);
});

afterEach(() => {
  service.closeAll();
  server?.stop();
  server = null;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe.each([
  { mode: 'SFTP', session: sftpSession, skip: !hasSftpServer },
  { mode: 'SCP fallback', session: shellSession, skip: false },
])('remote editor over $mode', ({ session, skip }) => {
  it.skipIf(skip)('reports a finished save and keeps the permissions of the file', async () => {
    const host = await connect(session(dir));
    for (const mode of [0o600, 0o644, 0o755]) {
      const file = put(`file-${mode.toString(8)}`, 'alt\n', mode);
      await service.writeRemoteFile(host, file, 'neu\n');
      expect(fs.readFileSync(file, 'utf8')).toBe('neu\n');
      expect(modeOf(file)).toBe(mode.toString(8));
    }
  });

  it.skipIf(skip)('round-trips content byte for byte', async () => {
    const host = await connect(session(dir));
    const contents = [
      '',
      'ohne Zeilenende',
      'zeile1\nzeile2\n',
      'Größe=1\r\nWährung=€\r\n',
      '\uFEFFmit BOM\n',
      "$HOME `date` 'EOF_WAYTERM_WRITE'\nEOF_WAYTERM_WRITE\nWAYTERM_BEGIN\nWAYTERM_DONE\n",
      'x'.repeat(300_000),
    ];
    for (const [index, content] of contents.entries()) {
      const file = put(`rund-${index}`, content);
      for (let save = 0; save < 2; save++) {
        const text = await service.readRemoteFile(host, file);
        expect(text).toEqual({ content, isUtf8: true });
        await service.writeRemoteFile(host, file, text.content);
      }
      expect(fs.readFileSync(file)).toEqual(Buffer.from(content));
    }
  });

  it.skipIf(skip)('marks files that are not UTF-8', async () => {
    const host = await connect(session(dir));
    const file = put('latin1.txt', Buffer.from('Größe=1\n', 'latin1'));
    expect((await service.readRemoteFile(host, file)).isUtf8).toBe(false);
  });

  it.skipIf(skip)('rejects a save the server refuses', async () => {
    const host = await connect(session(dir));
    const file = put('schreibgeschuetzt', 'alt\n', 0o444);
    await expect(service.writeRemoteFile(host, file, 'neu\n')).rejects.toThrow(/permission denied/i);
    expect(fs.readFileSync(file, 'utf8')).toBe('alt\n');
  });
});

describe('remote editor without SFTP', () => {
  it('works with servers that never send an exit status', async () => {
    const host = await connect(shellSession(dir, { sendExitStatus: false }));
    const file = put('app.conf', 'alt\n');
    await service.writeRemoteFile(host, file, 'neu\n');
    expect((await service.readRemoteFile(host, file)).content).toBe('neu\n');
  });

  it('does not take a command that was cut off for a finished one', async () => {
    const host = await connect((session) => {
      session.on('subsystem' as never, ((_accept: unknown, reject: () => void) => reject()) as never);
      session.on('exec', (accept) => {
        const channel = accept();
        channel.write('WAYTERM_BEGIN\nerste Hälf');
        setTimeout(() => channel.close(), 20);
      });
    });
    await expect(service.readRemoteFile(host, '/etc/app.conf')).rejects.toThrow('nicht vollständig gelesen');
    await expect(service.writeRemoteFile(host, '/etc/app.conf', 'neu')).rejects.toThrow('nicht bestätigt');
  });

  it('ignores what login scripts print', async () => {
    const file = put('app.conf', 'inhalt\n');
    const host = await connect((session) => {
      session.on('subsystem' as never, ((_accept: unknown, reject: () => void) => reject()) as never);
      session.on('exec', (accept) => {
        const channel = accept();
        channel.write(`Willkommen!\nWAYTERM_BEGIN\n${fs.readFileSync(file, 'utf8')}WAYTERM_DONE\n`);
        channel.exit(0);
        channel.end();
      });
    });
    expect((await service.readRemoteFile(host, file)).content).toBe('inhalt\n');
  });
});
