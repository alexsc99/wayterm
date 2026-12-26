import { app, dialog, type BrowserWindow } from 'electron';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { SSHHost } from '../../src/types';
import type { BackupApplyOptions, BackupExportOptions, BackupPreview, BackupResult } from '../../src/types/backup';
import { MIN_BACKUP_PASSWORD_LENGTH, backupFileName, compareWithSaved, isRecord, pickSettings } from '../../src/utils/backup';
import { serverAddress } from '../../src/utils/credentials';
import type { HostStore } from './HostStore';
import { MAX_BACKUP_BYTES, createBackup, decryptSecrets, parseBackup, type BackupFile, type HostSecrets } from './backupFile';
import { plain } from './serverText';

const FILTERS = [{ name: 'Wayterm-Sicherung', extensions: ['json'] }];
const MAX_VERSION_LENGTH = 20;
/** The latest time a Date can hold. */
const MAX_TIME = 8.64e15;

const REASONS: Readonly<Record<string, string>> = {
  EACCES: 'Wayterm hat dort keinen Zugriff.',
  EPERM: 'Wayterm hat dort keinen Zugriff.',
  EROFS: 'Das Volume ist schreibgeschützt.',
  ENOSPC: 'Auf dem Volume ist kein Platz mehr.',
  ENOENT: 'Datei oder Ordner gibt es nicht mehr.',
};

function describeFileError(error: unknown): string {
  const { code, message } = error as NodeJS.ErrnoException;
  return REASONS[code ?? ''] ?? message;
}

/** The file has its final name only when it is complete, and nobody else may read it. */
async function writePrivately(filePath: string, content: string): Promise<void> {
  const tempPath = `${filePath}.tmp.${crypto.randomBytes(12).toString('hex')}`;
  try {
    await fs.promises.writeFile(tempPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx', flush: true });
    await fs.promises.rename(tempPath, filePath);
  } catch (error) {
    await fs.promises.rm(tempPath, { force: true }).catch(() => {});
    throw new Error(`Die Sicherung wurde nicht gespeichert: ${describeFileError(error)}`, { cause: error });
  }
}

async function readBackup(filePath: string): Promise<BackupFile> {
  let content: string | null;
  try {
    const stats = await fs.promises.stat(filePath);
    content = stats.isFile() && stats.size <= MAX_BACKUP_BYTES ? await fs.promises.readFile(filePath, 'utf8') : null;
  } catch (error) {
    throw new Error(`Die Datei lässt sich nicht öffnen: ${describeFileError(error)}`, { cause: error });
  }
  if (content === null) throw new Error('Diese Datei ist zu groß für eine Sicherung von Wayterm. Wähle eine andere aus.');
  return parseBackup(content);
}

/** `host` with what it lacks of the passwords and passphrases of `source`. */
const fillSecrets = (host: SSHHost, source: HostSecrets = {}): SSHHost => ({
  ...host,
  password: host.password ?? source.password,
  passphrase: host.passphrase ?? source.passphrase,
});

const hasNewSecrets = (host: SSHHost, former: SSHHost): boolean =>
  host.password !== former.password || host.passphrase !== former.passphrase;

/** Hosts and settings as one file. */
export class BackupService {
  private opened: { id: string; file: BackupFile; hosts: SSHHost[] } | null = null;

  constructor(private readonly hostStore: HostStore) {}

  /** Null if the user has cancelled. */
  async export({ settings, password }: BackupExportOptions, window: BrowserWindow): Promise<{ filePath: string; hostCount: number } | null> {
    if (password !== undefined && password.length < MIN_BACKUP_PASSWORD_LENGTH) {
      throw new Error(`Das Passwort ist zu kurz. Nimm mindestens ${MIN_BACKUP_PASSWORD_LENGTH} Zeichen.`);
    }
    const { canceled, filePath } = await dialog.showSaveDialog(window, {
      title: 'Sicherung speichern',
      defaultPath: backupFileName(new Date()),
      filters: FILTERS,
      properties: ['createDirectory'],
    });
    if (canceled || !filePath) return null;
    const hosts = this.hostStore.getHosts();
    await writePrivately(filePath, createBackup(hosts, pickSettings(settings), app.getVersion(), password));
    return { filePath, hostCount: hosts.length };
  }

  /** Lets the user choose a file. Null if they have cancelled. */
  async open(window: BrowserWindow): Promise<BackupPreview | null> {
    const { canceled, filePaths } = await dialog.showOpenDialog(window, {
      title: 'Sicherung öffnen',
      filters: FILTERS,
      properties: ['openFile'],
    });
    if (canceled || filePaths.length === 0) return null;
    const file = await readBackup(filePaths[0]);
    const hosts = this.readHosts(file.hosts);
    this.opened = { id: crypto.randomUUID(), file, hosts };
    const { createdAt, appVersion } = file;
    return {
      id: this.opened.id,
      fileName: path.basename(filePaths[0]),
      createdAt: typeof createdAt === 'number' && createdAt > 0 && createdAt <= MAX_TIME ? createdAt : 0,
      appVersion: typeof appVersion === 'string' ? plain(appVersion).slice(0, MAX_VERSION_LENGTH) : '',
      hosts,
      skipped: file.hosts.length - hosts.length,
      hasSecrets: file.secrets !== undefined,
      settings: pickSettings(file.settings),
    };
  }

  /** Takes over the hosts of the file that was opened last: all that `onConflict` allows or, if it fails, none. */
  apply({ id, password, onConflict }: BackupApplyOptions): BackupResult {
    if (this.opened?.id !== id) throw new Error('Diese Sicherung ist nicht mehr geöffnet. Wähle die Datei noch einmal aus.');
    const { file, hosts } = this.opened;
    const secrets = password && file.secrets !== undefined ? decryptSecrets(file, password) : new Map<string, HostSecrets>();
    const { added, changed, same } = compareWithSaved(hosts, this.hostStore.getHosts());

    const isReplacing = onConflict === 'replace';
    const replaced = (isReplacing ? changed : []).map(({ mine, theirs }) => {
      const host = fillSecrets(theirs, secrets.get(theirs.id));
      // A password must not get to another server or account than the one it was entered for.
      return serverAddress(mine) === serverAddress(theirs) ? fillSecrets(host, mine) : host;
    });
    const completed = same
      .map(({ mine }) => ({ mine, host: fillSecrets(mine, secrets.get(mine.id)) }))
      .filter(({ mine, host }) => hasNewSecrets(host, mine))
      .map(({ host }) => host);
    const saved = [...added.map((host) => fillSecrets(host, secrets.get(host.id))), ...replaced, ...completed];

    const result: BackupResult = {
      hosts: this.hostStore.saveHosts(saved),
      added: added.length,
      replaced: replaced.length,
      kept: isReplacing ? 0 : changed.length,
      completed: completed.length,
      savedIds: saved.map((host) => host.id),
    };
    this.opened = null;
    return result;
  }

  /** The usable entries, as they would be saved. Of several with the same id only the first one counts. */
  private readHosts(entries: unknown[]): SSHHost[] {
    const hosts = new Map<string, SSHHost>();
    for (const entry of entries) {
      const host = this.readHost(entry);
      if (host && !hosts.has(host.id)) hosts.set(host.id, host);
    }
    return [...hosts.values()];
  }

  private readHost(entry: unknown): SSHHost | null {
    if (!isRecord(entry)) return null;
    const { id, hostname, username, port } = entry;
    const isComplete = [id, hostname, username].every((value) => typeof value === 'string' && value.trim() !== '');
    if (!isComplete || !Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) return null;
    // The same rules as for saving, so that the preview shows exactly what will be saved.
    return this.hostStore.sanitizeHost({ ...entry, password: undefined, passphrase: undefined });
  }
}
