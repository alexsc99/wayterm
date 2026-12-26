import { SFTPWrapper } from 'ssh2';
import path from 'path';

// Low-level SFTP subsystem helpers shared by file operations and transfers.

/** Permission bits as they are shown and entered, e.g. `644`, or `2755` with one of the special bits. */
export const formatMode = (mode: number): string => (mode & 0o7777).toString(8).padStart(3, '0');

/** Runs at most `limit` requests at once; the others wait until it is their turn. */
export function limitRequests(limit: number): <T>(request: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async (request) => {
    if (running < limit) running++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await request();
    } finally {
      const next = waiting.pop();
      if (next) next();
      else running--;
    }
  };
}

/** Resolves `.`, `~` and `~/…` against the SFTP server's home (realpath '.'). */
export async function normalizeSftpRemotePath(sftp: SFTPWrapper, remotePath: string): Promise<string> {
  // Comes from a listing or is resolved already. Names may end with a space, and without it the path is another file.
  if (remotePath?.startsWith('/')) return remotePath;
  const trimmed = (remotePath || '.').trim();
  if (trimmed === '.' || trimmed === '~' || trimmed.startsWith('~/')) {
    const realHome = (await realpathWithTimeout(sftp, '.')) ?? '.';
    if (trimmed === '.' || trimmed === '~') {
      return realHome;
    }
    const sub = trimmed.slice(2);
    if (!sub) return realHome;
    return realHome === '.' ? sub : path.posix.join(realHome, sub);
  }
  return trimmed;
}

/** realpath() that resolves null on error or timeout instead of rejecting. */
export function realpathWithTimeout(
  sftp: SFTPWrapper,
  targetPath: string,
  timeoutMs: number = 3000
): Promise<string | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    sftp.realpath(targetPath, (err, absPath) => {
      clearTimeout(timer);
      resolve(err || !absPath ? null : absPath);
    });
  });
}

/** stat() that resolves null on error or timeout instead of rejecting. */
export function statWithTimeout(
  sftp: SFTPWrapper,
  targetPath: string,
  timeoutMs: number = 2500
): Promise<{ mode: number; size: number; mtime: number } | null> {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        resolve(null);
      }
    }, timeoutMs);

    sftp.stat(targetPath, (err, stats) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err || !stats) {
        resolve(null);
      } else {
        resolve({
          mode: stats.mode,
          size: stats.size,
          mtime: stats.mtime,
        });
      }
    });
  });
}

/**
 * Creates a missing file with the given permissions, like scp does: the server applies its umask,
 * and a file that already exists stays as it is. Errors are left to the upload that follows.
 */
export function createFileWithMode(sftp: SFTPWrapper, remotePath: string, mode: number): Promise<void> {
  return new Promise((resolve) => {
    // The upload opens the file again and needs write access for it.
    sftp.open(remotePath, 'wx', mode | 0o200, (err, handle) => {
      if (err) return resolve();
      sftp.close(handle, () => resolve());
    });
  });
}

export async function deleteDirectoryRecursiveSFTP(sftp: SFTPWrapper, dirPath: string): Promise<void> {
  const list = await new Promise<
    Array<{ filename: string; attrs: { mode: number } }>
  >((resolve, reject) => {
    sftp.readdir(dirPath, (err, entries) => {
      if (err) return reject(err);
      resolve(entries || []);
    });
  });

  for (const item of list) {
    if (item.filename === '.' || item.filename === '..') continue;
    const childPath = path.posix.join(dirPath, item.filename);
    const fileType = item.attrs.mode & 0o170000;
    const isTrueDirectory = fileType === 0o040000;

    if (isTrueDirectory) {
      await deleteDirectoryRecursiveSFTP(sftp, childPath);
    } else {
      await new Promise<void>((resolve, reject) => {
        sftp.unlink(childPath, (err) => {
          if (err) return reject(err);
          resolve();
        });
      });
    }
  }

  await new Promise<void>((resolve, reject) => {
    sftp.rmdir(dirPath, (err) => {
      if (err) return reject(err);
      resolve();
    });
  });
}

/** mkdir -p over SFTP; tolerates concurrent creation of the same directory. */
export async function ensureRemoteDirSFTP(sftp: SFTPWrapper, remoteDir: string): Promise<void> {
  const existing = await statWithTimeout(sftp, remoteDir, 4000);
  if (existing && (existing.mode & 0o170000) === 0o040000) {
    return;
  }

  const parts = remoteDir.split('/').filter(Boolean);
  const isAbsolute = remoteDir.startsWith('/');
  let current = isAbsolute ? '/' : '';

  for (const part of parts) {
    current = current === '/' ? `/${part}` : current ? `${current}/${part}` : part;
    const st = await statWithTimeout(sftp, current, 4000);
    if (!st) {
      await new Promise<void>((resolve, reject) => {
        sftp.mkdir(current, (err) => {
          if (err) {
            statWithTimeout(sftp, current, 3000).then((recheck) => {
              if (recheck && (recheck.mode & 0o170000) === 0o040000) {
                resolve();
              } else {
                reject(err);
              }
            });
            return;
          }
          resolve();
        });
      });
    }
  }
}
