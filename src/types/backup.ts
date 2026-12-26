import type { SSHHost } from './index';

/** What the renderer keeps in localStorage and wants in the backup: storage key → raw value. */
export type BackupSettings = Record<string, string>;

export interface BackupExportOptions {
  settings: BackupSettings;
  /** Encrypts passwords and passphrases of the hosts with it. Without one they are left out. */
  password?: string;
}

/** Content of a chosen backup file. The main process keeps the file until it is applied or another one is opened. */
export interface BackupPreview {
  id: string;
  fileName: string;
  /** 0 if the file does not say it. */
  createdAt: number;
  appVersion: string;
  /** Without secrets. */
  hosts: SSHHost[];
  /** Entries that are incomplete or have the id of another one; they are left out. */
  skipped: number;
  /** Encrypted passwords and passphrases are in the file. */
  hasSecrets: boolean;
  settings: BackupSettings;
}

export interface BackupApplyOptions {
  id: string;
  /** Needed for the secrets. Without it the hosts come without them. */
  password?: string;
  /** What to do with hosts that exist here and are different in the file. */
  onConflict: 'keep' | 'replace';
}

export interface BackupResult {
  hosts: SSHHost[];
  added: number;
  replaced: number;
  kept: number;
  /** Hosts that are the same and only got a password or passphrase they did not have. */
  completed: number;
  /** All hosts that were written. */
  savedIds: string[];
}
