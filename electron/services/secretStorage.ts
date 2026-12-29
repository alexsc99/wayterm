import { safeStorage } from 'electron';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

/** In front of every encrypted value. */
const PREFIX = 'enc:v1:';

export const isEncrypted = (value: string): boolean => value.startsWith(PREFIX);

export const isSecureStorageAvailable = (): boolean =>
  safeStorage.isEncryptionAvailable() &&
  (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text');

export function encryptSecret(value: string): string {
  if (!isSecureStorageAvailable()) {
    throw new Error('Sichere Speicherung ist nicht verfügbar. Zugangsdaten wurden nicht gespeichert.');
  }
  return PREFIX + safeStorage.encryptString(value).toString('base64');
}

/** Throws if the value comes from another computer or is damaged. */
export const decryptSecret = (value: string): string => safeStorage.decryptString(Buffer.from(value.slice(PREFIX.length), 'base64'));

/** Writes to a private temporary file before replacing the original. Flushed, so that two files are written in that order. */
export function atomicWrite(targetPath: string, content: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.tmp.${crypto.randomBytes(12).toString('hex')}`;
  try {
    // As a buffer: Node ignores `flush` for a text with the encoding utf-8.
    fs.writeFileSync(tempPath, Buffer.from(content, 'utf-8'), { mode: 0o600, flag: 'wx', flush: true });
    fs.renameSync(tempPath, targetPath);
  } catch (error) {
    try { fs.unlinkSync(tempPath); } catch {}
    throw error;
  }
}
