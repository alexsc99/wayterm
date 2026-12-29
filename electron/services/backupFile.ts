import crypto from 'crypto';
import type { SSHHost } from '../../src/types';
import type { BackupLogin, BackupSettings } from '../../src/types/backup';
import { isRecord } from '../../src/utils/backup';

const FORMAT = 'wayterm-backup';
const VERSION = 1;
export const MAX_BACKUP_BYTES = 20 * 1024 * 1024;
/** More of them would block the app while they are compared and saved. */
const MAX_HOSTS = 5000;
const MAX_LOGINS = 500;

const CIPHER = 'aes-256-gcm';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const SALT_BYTES = 32;

const SCRYPT = { N: 2 ** 17, r: 8, p: 1 };
/** Takes 256 MB and about a second. A foreign file must not ask for more. */
const MAX_SCRYPT_N = 2 ** 18;

export type HostSecrets = Pick<SSHHost, 'password' | 'passphrase'>;

/** By the id of the host or login. */
export interface BackupSecrets {
  hosts: Map<string, HostSecrets>;
  logins: Map<string, HostSecrets>;
}

/** With the secret, which only gets into the encrypted part. */
export type LoginWithSecret = BackupLogin & { secret?: string };

interface EncryptedSecrets {
  kdf: 'scrypt';
  N: number;
  r: number;
  p: number;
  salt: string;
  cipher: typeof CIPHER;
  iv: string;
  tag: string;
  data: string;
}

/** The parsed file. Its hosts are not checked yet. */
export interface BackupFile {
  format: typeof FORMAT;
  version: number;
  createdAt: unknown;
  appVersion: unknown;
  hosts: unknown[];
  /** Since 1.17. */
  logins?: unknown[];
  settings: unknown;
  secrets?: unknown;
}

function deriveKey(password: string, salt: Buffer, N: number): Buffer {
  const { r, p } = SCRYPT;
  // The same password can be typed in composed or decomposed characters.
  return crypto.scryptSync(password.normalize('NFC'), salt, 32, { N, r, p, maxmem: 128 * r * (N + p + 2) });
}

/** Everything but the encrypted part itself: passwords open only in the file they were saved with, unchanged. */
const authenticatedPart = (file: object, secrets: object): Buffer =>
  Buffer.from(JSON.stringify({ ...file, secrets: { ...secrets, tag: undefined, data: undefined } }));

function encryptSecrets(file: object, hosts: readonly SSHHost[], logins: readonly LoginWithSecret[], password: string): EncryptedSecrets {
  const salt = crypto.randomBytes(SALT_BYTES);
  const iv = crypto.randomBytes(IV_BYTES);
  const parameters = { kdf: 'scrypt' as const, ...SCRYPT, salt: salt.toString('base64'), cipher: CIPHER, iv: iv.toString('base64') } as const;
  const cipher = crypto.createCipheriv(CIPHER, deriveKey(password, salt, SCRYPT.N), iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(authenticatedPart(file, parameters));
  const secrets = [
    // Also those that come from a login: other versions and Wayterm for Android do not know it.
    ...hosts.flatMap(({ id, password, passphrase }) => (password || passphrase ? [{ id, password, passphrase }] : [])),
    // They belong to no host. Wayterm for Android refuses the whole list if an `id` is missing.
    ...logins.flatMap(({ id: loginId, authType, secret }) =>
      (secret ? [{ id: '', loginId, [authType === 'key' ? 'passphrase' : 'password']: secret }] : [])),
  ];
  const data = Buffer.concat([cipher.update(JSON.stringify(secrets), 'utf8'), cipher.final()]);
  return { ...parameters, tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

/** Content of the file. Passwords and passphrases are only in it with `password`, and only encrypted. */
export function createBackup(
  hosts: readonly SSHHost[], logins: readonly LoginWithSecret[], settings: BackupSettings, appVersion: string, password?: string,
): string {
  const file = {
    format: FORMAT,
    version: VERSION,
    createdAt: Date.now(),
    appVersion,
    hosts: hosts.map((host) => {
      const plainHost = { ...host };
      delete plainHost.password;
      delete plainHost.passphrase;
      delete plainHost.jumpSecrets;
      return plainHost;
    }),
    ...(logins.length > 0
      ? {
        logins: logins.map(({ id, name, username, authType, keyPath, isDefault, createdAt, secret }) => ({
          id, name, username, authType, keyPath, isDefault, createdAt, ...(password !== undefined && secret ? { hasSecret: true } : {}),
        })),
      }
      : {}),
    settings,
  };
  const secrets = password === undefined ? {} : { secrets: encryptSecrets(file, hosts, logins, password) };
  const content = JSON.stringify({ ...file, ...secrets }, null, 2);
  if (hosts.length > MAX_HOSTS || logins.length > MAX_LOGINS || Buffer.byteLength(content) > MAX_BACKUP_BYTES) {
    throw new Error(`Das ist zu viel für eine Sicherung. Möglich sind ${MAX_HOSTS} Hosts, ${MAX_LOGINS} Zugangsdaten und ${MAX_BACKUP_BYTES / 1024 / 1024} MB.`);
  }
  return content;
}

export function parseBackup(content: string): BackupFile {
  let file: unknown;
  try {
    file = JSON.parse(content);
  } catch {
    // Possibly a backup that was cut off
    throw new Error('Diese Datei ist beschädigt oder keine Sicherung von Wayterm. Wähle eine andere aus.');
  }
  if (!isRecord(file) || file.format !== FORMAT) {
    throw new Error('Diese Datei ist keine Sicherung von Wayterm. Wähle eine andere aus.');
  }
  if (typeof file.version === 'number' && file.version > VERSION) {
    throw new Error('Diese Sicherung wurde mit einer neueren Version von Wayterm erstellt. Aktualisiere Wayterm und versuche es noch einmal.');
  }
  if (file.version !== VERSION || !Array.isArray(file.hosts)) {
    throw new Error('Diese Sicherung ist beschädigt und lässt sich nicht lesen. Wähle eine andere aus.');
  }
  if (file.hosts.length > MAX_HOSTS) {
    throw new Error(`Diese Sicherung enthält zu viele Hosts. Möglich sind ${MAX_HOSTS}.`);
  }
  if (Array.isArray(file.logins) && file.logins.length > MAX_LOGINS) {
    throw new Error(`Diese Sicherung enthält zu viele Zugangsdaten. Möglich sind ${MAX_LOGINS}.`);
  }
  return file as unknown as BackupFile;
}

/** Null if the parameters are wrong or would take too much time or memory. */
function readParameters(secrets: unknown): { N: number; salt: Buffer; iv: Buffer; tag: Buffer; data: Buffer } | null {
  if (!isRecord(secrets) || secrets.kdf !== 'scrypt' || secrets.cipher !== CIPHER) return null;
  const { N } = secrets;
  if (secrets.r !== SCRYPT.r || secrets.p !== SCRYPT.p || typeof N !== 'number') return null;
  if (N < 2 || N > MAX_SCRYPT_N || !Number.isInteger(Math.log2(N))) return null;
  const [salt, iv, tag, data] = [secrets.salt, secrets.iv, secrets.tag, secrets.data].map((value) =>
    Buffer.from(typeof value === 'string' ? value : '', 'base64'));
  if (salt.length !== SALT_BYTES || iv.length !== IV_BYTES || tag.length !== TAG_BYTES) return null;
  return { N, salt, iv, tag, data };
}

/** Fails if the password is wrong or the file was changed. */
export function decryptSecrets(file: BackupFile, password: string): BackupSecrets {
  const parameters = readParameters(file.secrets);
  if (!parameters) {
    throw new Error('Die Passwörter in dieser Sicherung sind beschädigt. Lass das Passwort leer, um die Hosts ohne sie zu importieren.');
  }
  const { N, salt, iv, tag, data } = parameters;
  const key = deriveKey(password, salt, N);
  let entries: unknown;
  try {
    const decipher = crypto.createDecipheriv(CIPHER, key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(authenticatedPart(file, file.secrets as object));
    decipher.setAuthTag(tag);
    entries = JSON.parse(Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8'));
  } catch {
    throw new Error('Das Passwort ist falsch, oder die Datei wurde nachträglich geändert. Es wurde nichts importiert.');
  }
  const secrets: BackupSecrets = { hosts: new Map(), logins: new Map() };
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!isRecord(entry)) continue;
    const { id, loginId, password: hostPassword, passphrase } = entry;
    const [owners, ownerId] = typeof loginId === 'string' ? [secrets.logins, loginId] : [secrets.hosts, id];
    if (typeof ownerId !== 'string') continue;
    owners.set(ownerId, {
      ...(typeof hostPassword === 'string' && hostPassword ? { password: hostPassword } : {}),
      ...(typeof passphrase === 'string' && passphrase ? { passphrase } : {}),
    });
  }
  return secrets;
}
