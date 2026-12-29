import crypto from 'crypto';
import fs from 'fs';
import type { LoginEdit, SavedLogin, SSHHost } from '../../src/types';
import { atomicWrite, decryptSecret, encryptSecret, isEncrypted, isSecureStorageAvailable } from './secretStorage';

const MAX_NAME_LENGTH = 60;

/** A login as it is in the file. */
export interface LoginEntry extends Omit<SavedLogin, 'hasSecret' | 'isUnreadable'> {
  /** Encrypted: the password or, for a key, the passphrase. */
  secret?: string;
  /**
   * The hosts that use it, by id, with their `placeOf`. They know that themselves, but versions before 1.17 drop what they
   * do not know as soon as they save a host. See `restoreLogin`.
   */
  hosts: Record<string, string>;
}

/** Address of a host and the way there. Only with both of them is it certainly the same server. */
export const placeOf = ({ hostname, port, jumpHostId = '', proxyCommand = '' }: SSHHost): string =>
  JSON.stringify([hostname.toLowerCase(), port, jumpHostId, proxyCommand]);

/** What a host gets from its login. */
export type LoginData = Pick<SSHHost, 'username' | 'authType' | 'password' | 'keyPath' | 'passphrase'>;

const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

const cleanName = (name: string): string => name.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LENGTH).trim();

/** Null if something is missing that a login cannot do without. */
export function readLogin(value: unknown): Omit<LoginEntry, 'hosts' | 'secret'> | null {
  if (typeof value !== 'object' || value === null) return null;
  const { id, name, username, authType, keyPath, isDefault, createdAt } = value as Record<string, unknown>;
  if (!isText(id) || !isText(name) || !isText(username) || (authType !== 'password' && authType !== 'key')) return null;
  return {
    id,
    name: cleanName(name),
    username: username.trim(),
    authType,
    ...(authType === 'key' && isText(keyPath) ? { keyPath: keyPath.trim() } : {}),
    ...(isDefault === true ? { isDefault } : {}),
    createdAt: typeof createdAt === 'number' && createdAt > 0 ? createdAt : Date.now(),
  };
}

/** Throws if it is none. */
function readEntry(value: unknown): LoginEntry {
  const login = readLogin(value);
  if (!login) throw new Error('Not a login.');
  const { secret, hosts } = value as Record<string, unknown>;
  const isList = typeof hosts === 'object' && hosts !== null;
  return {
    ...login,
    ...(typeof secret === 'string' && isEncrypted(secret) ? { secret } : {}),
    hosts: Object.fromEntries(Object.entries(isList ? hosts : {}).filter(([, place]) => isText(place))),
  };
}

/** Undefined if there is none or if it cannot be read. */
export function openSecret({ secret }: LoginEntry): string | undefined {
  if (secret === undefined || !isSecureStorageAvailable()) return undefined;
  try {
    return decryptSecret(secret);
  } catch {
    return undefined;
  }
}

/** A password belongs to a login with a password, a passphrase to the one with its key. */
export function dataOf(entry: LoginEntry): LoginData {
  const { username, authType, keyPath } = entry;
  const secret = openSecret(entry);
  return {
    username,
    authType,
    ...(keyPath ? { keyPath } : {}),
    ...(secret ? { [authType === 'key' ? 'passphrase' : 'password']: secret } : {}),
  };
}

/** For the interface, which does not get the secret. */
export function describeLogin(entry: LoginEntry): SavedLogin {
  const { secret, hosts: _hosts, ...login } = entry;
  return { ...login, hasSecret: secret !== undefined, ...(secret !== undefined && openSecret(entry) === undefined ? { isUnreadable: true } : {}) };
}

/** The entry with the changes of `edit`. A secret does not stay with another kind of login or another key. */
export function editLogin(edit: LoginEdit, former?: LoginEntry): LoginEntry {
  const login = readLogin({ ...edit, id: former?.id ?? `login_${crypto.randomUUID()}`, createdAt: former?.createdAt ?? Date.now() });
  if (!login) throw new Error('Name und Benutzername dürfen nicht leer sein.');
  const isSameKind = former?.authType === login.authType && former.keyPath === login.keyPath;
  const secret = edit.secret === undefined ? (isSameKind ? former.secret : undefined) : edit.secret && encryptSecret(edit.secret);
  return { ...login, ...(secret ? { secret } : {}), hosts: former?.hosts ?? {} };
}

/** The file with the logins. Read anew every time, like that of the hosts. */
export class LoginStore {
  constructor(private readonly getPath: () => string) {}

  /** Throws if the file is damaged: taken for empty, it would be overwritten. */
  read(): LoginEntry[] {
    const file = this.getPath();
    if (!fs.existsSync(file)) return [];
    try {
      const content = JSON.parse(fs.readFileSync(file, 'utf-8')) as unknown[];
      return content.map(readEntry);
    } catch {
      // Only the user can do something about it.
      throw new Error(`Die Datei mit den Zugangsdaten (${file}) ist beschädigt und wurde nicht überschrieben.`);
    }
  }

  /**
   * For the hosts: without their logins they still have what was saved with them, which is better than nothing. Undefined if
   * the file is damaged. Whoever opens the logins is told.
   */
  readIfPossible(): LoginEntry[] | undefined {
    try {
      return this.read();
    } catch {
      return undefined;
    }
  }

  write(entries: LoginEntry[]): void {
    atomicWrite(this.getPath(), JSON.stringify(entries, null, 2));
  }

  /** Writes `entries` and runs `save`. If that fails, the former ones come back: both are saved or nothing is. */
  writeWith<T>(entries: LoginEntry[], save: () => T): T {
    const former = this.read();
    this.write(entries);
    try {
      return save();
    } catch (error) {
      this.write(former);
      throw error;
    }
  }

  /** Notes which hosts use which login. Only a precaution: without it an older version may cut some of them off. */
  rememberHosts(hosts: readonly SSHHost[]): void {
    try {
      const entries = this.read();
      const updated = entries.map((entry) => ({
        ...entry, hosts: Object.fromEntries(hosts.filter(({ loginId }) => loginId === entry.id).map((host) => [host.id, placeOf(host)])),
      }));
      if (JSON.stringify(updated) !== JSON.stringify(entries)) this.write(updated);
    } catch (error) {
      console.error('Failed to note the hosts of the logins:', error);
    }
  }
}
