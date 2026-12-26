import { EventEmitter } from 'events';
import { describe, expect, it } from 'vitest';
import type { Client, SFTPWrapper } from 'ssh2';
import { resolveDirectoryPath } from '../electron/services/sftp/remoteFileOps';
import type { PoolEntry } from '../electron/services/sftp/types';
import type { SshLink } from '../electron/services/SshLinks';

const HOME = '/home/alex';

/** SFTP stub whose realpath resolves against HOME like an OpenSSH sftp-server. */
function sftpEntry(calls: string[] = []): PoolEntry {
  const sftp = {
    realpath(target: string, cb: (err: Error | undefined, absPath?: string) => void) {
      calls.push(target);
      const segments = HOME.split('/').filter(Boolean);
      const start = target.startsWith('/') ? [] : segments;
      for (const part of target.split('/')) {
        if (!part || part === '.') continue;
        if (part === '..') start.pop();
        else start.push(part);
      }
      if (target.includes('missing')) {
        cb(new Error('No such file'));
        return;
      }
      cb(undefined, `/${start.join('/')}`);
    },
  } as unknown as SFTPWrapper;
  return {
    key: 'test',
    hostId: 'test',
    link: {} as SshLink,
    client: {} as Client,
    sftp,
    mode: 'sftp',
    idleTimer: null,
    activeOperations: 0,
    closed: new AbortController(),
  };
}

/** Exec-only stub (SCP fallback): answers every command with the given stdout and exit code. */
function execEntry(stdout: string, code: number, commands: string[] = []): PoolEntry {
  const client = {
    exec(command: string, cb: (err: Error | undefined, stream: EventEmitter) => void) {
      commands.push(command);
      const stream = Object.assign(new EventEmitter(), { stderr: new EventEmitter() });
      cb(undefined, stream);
      queueMicrotask(() => {
        if (stdout) stream.emit('data', Buffer.from(stdout));
        stream.emit('close', code);
      });
    },
  } as unknown as Client;
  return {
    key: 'test',
    hostId: 'test',
    link: {} as SshLink,
    client,
    sftp: null,
    mode: 'scp',
    idleTimer: null,
    activeOperations: 0,
    closed: new AbortController(),
  };
}

describe('resolveDirectoryPath (SFTP)', () => {
  it('turns the start directory and its parents into absolute paths', async () => {
    const entry = sftpEntry();
    expect(await resolveDirectoryPath(entry, '.')).toBe(HOME);
    expect(await resolveDirectoryPath(entry, '..')).toBe('/home');
    expect(await resolveDirectoryPath(entry, '../..')).toBe('/');
  });

  it('expands ~ against the home directory', async () => {
    const entry = sftpEntry();
    expect(await resolveDirectoryPath(entry, '~')).toBe(HOME);
    expect(await resolveDirectoryPath(entry, '~/logs')).toBe(`${HOME}/logs`);
  });

  it('cleans absolute paths without asking the server', async () => {
    const calls: string[] = [];
    const entry = sftpEntry(calls);
    expect(await resolveDirectoryPath(entry, '/opt/')).toBe('/opt');
    expect(await resolveDirectoryPath(entry, '/home/alex/../../opt')).toBe('/opt');
    expect(await resolveDirectoryPath(entry, '/')).toBe('/');
    expect(await resolveDirectoryPath(entry, '/opt/raum ')).toBe('/opt/raum ');
    expect(calls).toEqual([]);
  });

  it('returns the path unchanged when the server cannot resolve it', async () => {
    expect(await resolveDirectoryPath(sftpEntry(), 'missing')).toBe('missing');
  });
});

describe('resolveDirectoryPath (exec fallback)', () => {
  it('resolves relative paths with cd && pwd', async () => {
    const commands: string[] = [];
    expect(await resolveDirectoryPath(execEntry('/home\n', 0, commands), '..')).toBe('/home');
    expect(commands).toEqual([`cd '..' 2>/dev/null && pwd`]);
  });

  it('returns the path unchanged when cd fails', async () => {
    expect(await resolveDirectoryPath(execEntry('', 1), 'missing')).toBe('missing');
  });
});
