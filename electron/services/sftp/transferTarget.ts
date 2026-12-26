import fs from 'fs';
import path from 'path';
import { SCPTarget, SCPTransferOptions } from '../../../src/types';
import { localFileName } from '../../../src/utils/localPath';
import { expandLocalPath } from './localTree';
import { execConfirmed } from './remoteExec';
import { findExistingNames, listNames, pathKind, PathKind } from './remoteFileOps';
import { PoolEntry } from './types';

function localKind(localPath: string): PathKind {
  const stats = fs.statSync(localPath, { throwIfNoEntry: false });
  if (!stats) return null;
  return stats.isDirectory() ? 'directory' : 'file';
}

/** Without input a server that offers nothing but SFTP ends the command at once instead of waiting for more. */
const hasShell = ({ client }: PoolEntry): Promise<boolean> =>
  execConfirmed(client, "sh -c ':'", '', Buffer.alloc(0)).then(() => true, () => false);

/**
 * The connection with the view of the files that the transfer will have. SCP sees what the shell sees, and
 * on some servers (Synology) SFTP shows other folders. Where no shell answers, SFTP is all there is to ask,
 * and null means that there is nothing to ask at all.
 */
async function viewOfTransfer(entry: PoolEntry, forceSCPProtocol: boolean): Promise<PoolEntry | null> {
  if (entry.sftp && !forceSCPProtocol) return entry;
  if (await hasShell(entry)) return { ...entry, mode: 'scp', sftp: null };
  return entry.sftp ? entry : null;
}

/**
 * Where a transfer of the SCP dialog ends up and what it would replace there. Like with scp, a file
 * goes into an existing folder under its own name; the contents of a folder are merged into the target.
 */
export async function resolveTransferTarget(
  entry: PoolEntry,
  { direction, localPath, remotePath, forceSCPProtocol = true }: SCPTransferOptions
): Promise<SCPTarget> {
  const isUpload = direction === 'upload';
  const local = expandLocalPath(localPath);
  const server = await viewOfTransfer(entry, forceSCPProtocol);
  const common = { isUnchecked: isUpload && !server, forceSCPProtocol: forceSCPProtocol && !server?.sftp };
  // Without an answer: a source is there, or the user would not have named it, and of a target nothing is known.
  const remoteKind = async (item: string): Promise<PathKind> => (server ? pathKind(server, item) : isUpload ? null : 'file');
  const [source, target] = isUpload ? [local, remotePath] : [remotePath, local];
  const [kindAtSource, kindAtTarget] = isUpload ? [localKind, remoteKind] : [remoteKind, localKind];

  const sourceKind = await kindAtSource(source);
  if (!sourceKind) throw new Error(`Die Quelle gibt es nicht: ${source}`);
  const targetKind = await kindAtTarget(target);

  if (sourceKind === 'file') {
    const isFolderPath = targetKind === 'directory' || (isUpload ? remotePath.endsWith('/') : /[\\/]$/.test(localPath));
    // The two sides may write their paths differently.
    const { join, dirname, basename } = isUpload ? path.posix : path;
    const name = isUpload ? path.basename(source) : localFileName(path.posix.basename(source));
    const file = isFolderPath ? join(target, name) : target;
    const fileKind = isFolderPath ? await kindAtTarget(file) : targetKind;
    if (fileKind === 'directory') throw new Error(`Am Ziel gibt es einen Ordner mit dem Namen der Datei: ${file}`);
    return { ...common, path: file, directory: dirname(file), existingNames: fileKind ? [basename(file)] : [] };
  }

  if (targetKind === 'file') throw new Error(`Das Ziel ist eine Datei, kein Ordner: ${target}`);
  let existingNames: string[] = [];
  if (targetKind === 'directory') {
    existingNames = isUpload
      ? await findExistingNames(server!, target, (await fs.promises.readdir(local)).filter((name) => name !== '.DS_Store'))
      : (await listNames(server!, source)).filter((name) => localKind(path.join(target, localFileName(name))));
  }
  return { ...common, path: target, directory: target, existingNames };
}
