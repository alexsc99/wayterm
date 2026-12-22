import path from 'path';
import { utils } from 'ssh2';
import { RemoteFileItem, RemoteTextFile } from '../../../src/types';
import { PoolEntry } from './types';
import { escapeShellPath, execCommand, execConfirmed } from './remoteExec';
import { listDirectoryViaExec } from './execListing';
import { isPlainFileName } from './remoteNames';
import {
  deleteDirectoryRecursiveSFTP,
  normalizeSftpRemotePath,
  realpathWithTimeout,
  statWithTimeout,
} from './sftpHelpers';

// Remote file-manager operations on one pooled connection.
// Each uses the SFTP subsystem when available, otherwise shell commands over exec.

function cleanAbsolutePath(absPath: string): string {
  return path.posix.normalize(absPath).replace(/(.)\/+$/, '$1');
}

/**
 * Absolute form of a remote directory, so the file manager can navigate above the start
 * directory. Absolute input is only cleaned up lexically (symlinked directories keep their
 * name); `.`, `..`, `~` and other relative paths are resolved by the server. Returns the
 * input unchanged when the server cannot resolve it, leaving the error to the listing.
 */
export async function resolveDirectoryPath(entry: PoolEntry, remotePath: string): Promise<string> {
  const target = (remotePath || '.').trim() || '.';
  if (target.startsWith('/')) {
    return cleanAbsolutePath(target);
  }

  if (entry.mode === 'scp' || !entry.sftp) {
    const res = await execCommand(entry.client, `cd ${escapeShellPath(target)} 2>/dev/null && pwd`, 10000);
    const resolvedLine = res.stdout.trim().split(/\r?\n/)[0] ?? '';
    return res.code === 0 && resolvedLine.startsWith('/') ? cleanAbsolutePath(resolvedLine) : target;
  }

  const expanded = await normalizeSftpRemotePath(entry.sftp, target);
  const resolved = await realpathWithTimeout(entry.sftp, expanded);
  if (resolved?.startsWith('/')) return cleanAbsolutePath(resolved);
  return expanded;
}

export async function listDirectory(entry: PoolEntry, remotePath: string): Promise<RemoteFileItem[]> {
  if (entry.mode === 'scp' || !entry.sftp) {
    return listDirectoryViaExec(entry.client, remotePath);
  }

  const sftp = entry.sftp;
  const basePath = await normalizeSftpRemotePath(sftp, remotePath);

  const rawList = await new Promise<
    Array<{ filename: string; attrs: { mode: number; size: number; mtime: number } }>
  >((resolve, reject) => {
    sftp.readdir(basePath, (err, list) => {
      if (err) return reject(err);
      resolve(list || []);
    });
  });

  const filtered = rawList.filter((item) => isPlainFileName(item.filename));

  const items: RemoteFileItem[] = await Promise.all(
    filtered.map(async (item) => {
      const fileType = item.attrs.mode & 0o170000;
      const isSymlink = fileType === 0o120000;
      let isDirectory = fileType === 0o040000;
      const cleanPath =
        basePath === '.'
          ? item.filename
          : path.posix.join(basePath, item.filename);

      let size = item.attrs.size;
      if (isSymlink) {
        const targetStats = await statWithTimeout(sftp, cleanPath, 2500);
        if (targetStats) {
          isDirectory = (targetStats.mode & 0o170000) === 0o040000;
          if (!isDirectory && typeof targetStats.size === 'number') {
            size = targetStats.size;
          }
        }
      }

      return {
        name: item.filename,
        path: cleanPath,
        isDirectory,
        isSymlink,
        size,
        modifyTime: item.attrs.mtime * 1000,
        permissions: (item.attrs.mode & 0o777).toString(8),
      };
    })
  );

  items.sort((a, b) => {
    if (a.isDirectory === b.isDirectory) {
      return a.name.localeCompare(b.name);
    }
    return a.isDirectory ? -1 : 1;
  });

  return items;
}

/** Whether a file or folder exists; errors other than "not found" are passed on. */
export async function pathExists(entry: PoolEntry, remotePath: string): Promise<boolean> {
  if (entry.mode === 'scp' || !entry.sftp) {
    const answer = await execConfirmed(
      entry.client,
      `[ -e ${escapeShellPath(remotePath)} ] && echo 1 || echo 0`,
      `Der Server hat nicht geantwortet, ob das Ziel existiert: ${remotePath}`
    );
    return answer.toString('utf8').trim() === '1';
  }

  const sftp = entry.sftp;
  const targetPath = await normalizeSftpRemotePath(sftp, remotePath);
  return new Promise<boolean>((resolve, reject) => {
    sftp.stat(targetPath, (err) => {
      if (!err) return resolve(true);
      if ('code' in err && err.code === utils.sftp.STATUS_CODE.NO_SUCH_FILE) return resolve(false);
      reject(err);
    });
  });
}

export async function createDirectory(entry: PoolEntry, remotePath: string): Promise<void> {
  if (entry.mode === 'scp' || !entry.sftp) {
    const res = await execCommand(
      entry.client,
      `mkdir -p ${escapeShellPath(remotePath)}`
    );
    if (res.code !== 0) {
      throw new Error(res.stderr.trim() || `Ordner konnte nicht erstellt werden: ${remotePath}`);
    }
    return;
  }

  const sftp = entry.sftp;
  const targetPath = await normalizeSftpRemotePath(sftp, remotePath);
  await new Promise<void>((resolve, reject) => {
    sftp.mkdir(targetPath, (err) => {
      if (err) return reject(err);
      resolve();
    });
  });
}

export async function deleteFile(entry: PoolEntry, remotePath: string): Promise<void> {
  if (entry.mode === 'scp' || !entry.sftp) {
    const res = await execCommand(
      entry.client,
      `rm -f ${escapeShellPath(remotePath)}`
    );
    if (res.code !== 0) {
      throw new Error(res.stderr.trim() || `Datei konnte nicht gelöscht werden: ${remotePath}`);
    }
    return;
  }

  const sftp = entry.sftp;
  const targetPath = await normalizeSftpRemotePath(sftp, remotePath);
  await new Promise<void>((resolve, reject) => {
    sftp.unlink(targetPath, (err) => {
      if (err) return reject(err);
      resolve();
    });
  });
}

/** Decodes a file for the editor; bytes that are not UTF-8 are reported instead of silently replaced. */
function decodeRemoteText(data: Buffer): RemoteTextFile {
  try {
    // ignoreBOM keeps a byte order mark in the text, so it survives saving.
    const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
    return { content, isUtf8: true };
  } catch {
    return { content: data.toString('utf8'), isUtf8: false };
  }
}

export async function readRemoteFile(entry: PoolEntry, remotePath: string): Promise<RemoteTextFile> {
  if (entry.mode === 'scp' || !entry.sftp) {
    const data = await execConfirmed(
      entry.client,
      `cat ${escapeShellPath(remotePath)}`,
      `Datei konnte nicht vollständig gelesen werden: ${remotePath}`
    );
    return decodeRemoteText(data);
  }

  const sftp = entry.sftp;
  const targetPath = await normalizeSftpRemotePath(sftp, remotePath);
  const data = await new Promise<Buffer>((resolve, reject) => {
    const stream = sftp.createReadStream(targetPath);
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', (err: unknown) => reject(err));
  });
  return decodeRemoteText(data);
}

/** Replaces the content of a remote file; an existing file keeps its permissions. */
export async function writeRemoteFile(entry: PoolEntry, remotePath: string, content: string): Promise<void> {
  const data = Buffer.from(content, 'utf8');
  if (entry.mode === 'scp' || !entry.sftp) {
    await execConfirmed(
      entry.client,
      `cat > ${escapeShellPath(remotePath)}`,
      `Der Server hat das Speichern nicht bestätigt: ${remotePath}`,
      data
    );
    return;
  }

  const sftp = entry.sftp;
  const targetPath = await normalizeSftpRemotePath(sftp, remotePath);
  await new Promise<void>((resolve, reject) => {
    // Not createWriteStream: ssh2 sets the mode to 666 on open and never emits 'finish' on current
    // Node versions. Options without `mode` make ssh2 send no permissions at all.
    sftp.writeFile(targetPath, data, { flag: 'w' }, (err) => {
      if (err) return reject(err);
      resolve();
    });
  });
}

export async function deleteDirectory(entry: PoolEntry, remotePath: string): Promise<void> {
  if (entry.mode === 'scp' || !entry.sftp) {
    const res = await execCommand(
      entry.client,
      `rm -rf ${escapeShellPath(remotePath)}`
    );
    if (res.code !== 0) {
      throw new Error(res.stderr.trim() || `Ordner konnte nicht gelöscht werden: ${remotePath}`);
    }
    return;
  }

  const targetPath = await normalizeSftpRemotePath(entry.sftp, remotePath);
  await deleteDirectoryRecursiveSFTP(entry.sftp, targetPath);
}

export async function renameFile(entry: PoolEntry, oldPath: string, newPath: string): Promise<void> {
  if (entry.mode === 'scp' || !entry.sftp) {
    const res = await execCommand(
      entry.client,
      `mv -f ${escapeShellPath(oldPath)} ${escapeShellPath(newPath)}`
    );
    if (res.code !== 0) {
      throw new Error(
        res.stderr.trim() || `Umbenennen fehlgeschlagen: ${oldPath} -> ${newPath}`
      );
    }
    return;
  }

  const sftp = entry.sftp;
  const resolvedOld = await normalizeSftpRemotePath(sftp, oldPath);
  const resolvedNew = await normalizeSftpRemotePath(sftp, newPath);
  await new Promise<void>((resolve, reject) => {
    sftp.rename(resolvedOld, resolvedNew, (err) => {
      if (err) return reject(err);
      resolve();
    });
  });
}
