import { app, dialog, type BrowserWindow } from 'electron';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { SavedLogin, SSHHost } from '../../src/types';
import type { BackupApplyOptions, BackupExportOptions, BackupLogin, BackupPreview, BackupResult, LoginCounts } from '../../src/types/backup';
import {
  MIN_BACKUP_PASSWORD_LENGTH, backupFileName, compareLogins, hasSameSecret, isRecord, isSameAccount, pickSettings, planImport, uniqueName,
  type ImportOptions, type ImportPlan,
} from '../../src/utils/backup';
import { serverAddress } from '../../src/utils/credentials';
import type { HostStore, ImportedLogin } from './HostStore';
import { readLogin } from './LoginStore';
import {
  MAX_BACKUP_BYTES, createBackup, decryptSecrets, parseBackup, type BackupFile, type BackupSecrets, type HostSecrets,
} from './backupFile';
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

const NO_SECRETS: BackupSecrets = { hosts: new Map(), logins: new Map() };

/** What an import makes of the logins that are saved here. */
function importLogins(
  fileLogins: readonly BackupLogin[], savedLogins: readonly SavedLogin[], isReplacing: boolean, secretOf: (login: BackupLogin) => string | undefined,
): { logins: ImportedLogin[]; counts: LoginCounts } {
  const { added, changed, same } = compareLogins(fileLogins, savedLogins);
  const lacksSecret = ({ hasSecret, isUnreadable }: SavedLogin): boolean => !hasSecret || isUnreadable === true;
  // The names that are given up may be taken.
  const isRenamed = ({ id, name }: SavedLogin): boolean => isReplacing && changed.some(({ mine, theirs }) => mine.id === id && theirs.name !== name);
  const names = savedLogins.filter((login) => !isRenamed(login)).map(({ name }) => name);
  const nameFor = (name: string): string => {
    const free = uniqueName(name, names);
    names.push(free);
    return free;
  };
  // New hosts get it, which on this computer is only up to the file if there is no other login yet.
  const defaultId = savedLogins.length === 0 ? added.find(({ isDefault }) => isDefault)?.id : undefined;
  const replaced = (isReplacing ? changed : []).map(({ mine, theirs }): ImportedLogin => ({
    ...theirs,
    name: isRenamed(mine) ? nameFor(theirs.name) : mine.name,
    isDefault: mine.isDefault,
    createdAt: mine.createdAt,
    // Undefined: mine stays, also if it cannot be read at the moment and there is no other.
    secret: hasSameSecret(mine, theirs) && !(lacksSecret(mine) && secretOf(theirs)) ? undefined : secretOf(theirs) ?? '',
  }));
  const completed = [...same, ...(isReplacing ? [] : changed)].flatMap(({ mine, theirs }): ImportedLogin[] => {
    const secret = lacksSecret(mine) && hasSameSecret(mine, theirs) ? secretOf(theirs) : undefined;
    const { id, name, username, authType, keyPath, isDefault, createdAt } = mine;
    return secret ? [{ id, name, username, authType, keyPath, isDefault, createdAt, secret }] : [];
  });
  return {
    logins: [
      ...added.map((login) => ({ ...login, name: nameFor(login.name), isDefault: login.id === defaultId || undefined, secret: secretOf(login) })),
      ...replaced,
      ...completed,
    ],
    counts: {
      added: added.length,
      replaced: replaced.length,
      kept: isReplacing ? 0 : changed.filter(({ mine }) => !completed.some(({ id }) => id === mine.id)).length,
      completed: completed.length,
    },
  };
}

const hasNewSecrets = (host: SSHHost, former: SSHHost): boolean =>
  host.password !== former.password || host.passphrase !== former.passphrase;

/** Hosts and settings as one file. */
export class BackupService {
  private opened: { id: string; file: BackupFile; hosts: SSHHost[]; logins: BackupLogin[] } | null = null;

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
    // Rather no backup than one that lacks something without a word.
    const logins = this.hostStore.getLoginsWithSecrets();
    const unreadable = password === undefined ? undefined : logins.find(({ isUnreadable }) => isUnreadable);
    if (unreadable) {
      const [secret, pronoun] = unreadable.authType === 'key' ? ['Die Passphrase', 'sie'] : ['Das Passwort', 'es'];
      throw new Error(`${secret} der Zugangsdaten „${unreadable.name}“ ist nicht lesbar und würde in der Sicherung fehlen. Gib ${pronoun} dort neu ein, oder sichere ohne Passwörter.`);
    }
    const hosts = this.hostStore.getHosts();
    await writePrivately(filePath, createBackup(hosts, logins, pickSettings(settings), app.getVersion(), password));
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
    const logins = this.readLogins(file.logins);
    this.opened = { id: crypto.randomUUID(), file, hosts, logins };
    const { createdAt, appVersion } = file;
    return {
      id: this.opened.id,
      fileName: path.basename(filePaths[0]),
      createdAt: typeof createdAt === 'number' && createdAt > 0 && createdAt <= MAX_TIME ? createdAt : 0,
      appVersion: typeof appVersion === 'string' ? plain(appVersion).slice(0, MAX_VERSION_LENGTH) : '',
      hosts,
      logins,
      skipped: file.hosts.length - hosts.length,
      hasSecrets: file.secrets !== undefined,
      settings: pickSettings(file.settings),
    };
  }

  /** Takes over hosts and logins of the file that was opened last: all that `onConflict` allows or, if it fails, none. */
  apply({ id, password, onConflict, mayUseMyLogins = false }: BackupApplyOptions): BackupResult {
    if (this.opened?.id !== id) throw new Error('Diese Sicherung ist nicht mehr geöffnet. Wähle die Datei noch einmal aus.');
    const { file, hosts: fileHosts, logins: fileLogins } = this.opened;
    const secrets = password && file.secrets !== undefined ? decryptSecrets(file, password) : NO_SECRETS;
    const secretOf = ({ id: loginId, authType }: BackupLogin): string | undefined =>
      secrets.logins.get(loginId)?.[authType === 'key' ? 'passphrase' : 'password'];
    const isReplacing = onConflict === 'replace';
    const savedHosts = this.hostStore.getHosts();
    const savedLogins = this.readSavedLogins(fileLogins.length > 0);
    const { logins, counts } = importLogins(fileLogins, savedLogins, isReplacing, secretOf);
    const planFor = (choice: Pick<ImportOptions, 'isReplacing' | 'mayUseMyLogins'>): ImportPlan => planImport({
      fileHosts, fileLogins, savedHosts, savedLogins, ...choice,
      hasFileSecret: (loginId) => fileLogins.some((login) => login.id === loginId && !!secretOf(login)),
    });
    const { added, changed, same, mine: myHosts, staying } = planFor({ isReplacing, mayUseMyLogins });
    const fileSecretsOf = ({ id: hostId }: SSHHost): HostSecrets | undefined => (staying.has(hostId) ? undefined : secrets.hosts.get(hostId));
    // The login that comes back would cover what they have by now.
    const leaving = myHosts.filter((host, index) => host !== savedHosts[index]);

    const replaced = (isReplacing ? changed : []).map(({ mine, theirs }) => {
      const host = fillSecrets(theirs, fileSecretsOf(theirs));
      // A password must not get to another server or account than the one it was entered for. That of a login is not for
      // another way there either.
      const isAllowed = mine.loginId === undefined
        ? mine.username === theirs.username && serverAddress(mine) === serverAddress(theirs) : isSameAccount(mine, theirs);
      return isAllowed ? fillSecrets(host, mine) : host;
    });
    const completed = same
      // Whoever has a login gets its secret from there.
      .filter(({ mine }) => !savedLogins.some((login) => login.id === mine.loginId))
      .map(({ mine }) => ({ mine, host: fillSecrets(mine, fileSecretsOf(mine)) }))
      .filter(({ mine, host }) => hasNewSecrets(host, mine))
      .map(({ host }) => host);
    const saved = [...added.map((host) => fillSecrets(host, fileSecretsOf(host))), ...replaced, ...completed];
    // As the dialog has shown them. Without the consent of the user a host may differ and still have nothing to replace.
    const differing = planFor({ isReplacing: true, mayUseMyLogins: true }).changed.filter(({ mine }) => !saved.some(({ id: savedId }) => savedId === mine.id));

    const { hosts: all, affected } = this.hostStore.importAll(logins, [...leaving, ...saved]);
    const result: BackupResult = {
      hosts: all,
      ...(fileLogins.length > 0 ? { logins: this.hostStore.getLogins(), loginCounts: counts } : {}),
      added: added.length,
      replaced: replaced.length,
      kept: differing.length,
      completed: completed.length,
      savedIds: [...new Set([...saved.map((host) => host.id), ...affected])],
    };
    this.opened = null;
    return result;
  }

  /** If their file is damaged, hosts can still be imported, but no logins. */
  private readSavedLogins(isNeeded: boolean): SavedLogin[] {
    try {
      return this.hostStore.getLogins();
    } catch (error) {
      if (isNeeded) throw error;
      return [];
    }
  }

  /** The usable entries. Of several with the same id only the first one counts. */
  private readLogins(entries: unknown): BackupLogin[] {
    const logins = new Map<string, BackupLogin>();
    for (const entry of Array.isArray(entries) ? entries : []) {
      const login = readLogin(entry);
      if (login && !logins.has(login.id)) logins.set(login.id, { ...login, ...(isRecord(entry) && entry.hasSecret === true ? { hasSecret: true } : {}) });
    }
    return [...logins.values()];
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
