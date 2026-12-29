import type { SavedLogin, SSHHost } from './index';

/** What the renderer keeps in localStorage and wants in the backup: storage key → raw value. */
export type BackupSettings = Record<string, string>;

export interface BackupExportOptions {
  settings: BackupSettings;
  /** Encrypts passwords and passphrases of the hosts with it. Without one they are left out. */
  password?: string;
}

/** A login that several hosts share, as it is in a backup. `hasSecret`: its password or passphrase is in the encrypted part. */
export type BackupLogin = Omit<SavedLogin, 'hasSecret' | 'isUnreadable'> & { hasSecret?: boolean };

/** Content of a chosen backup file. The main process keeps the file until it is applied or another one is opened. */
export interface BackupPreview {
  id: string;
  fileName: string;
  /** 0 if the file does not say it. */
  createdAt: number;
  appVersion: string;
  /** Without secrets. */
  hosts: SSHHost[];
  logins: BackupLogin[];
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
  /** What to do with hosts and logins that exist here and are different in the file. */
  onConflict: 'keep' | 'replace';
  /** Hosts of the file may use logins that are saved here, so their servers get my password. Otherwise they have data of their own. */
  mayUseMyLogins?: boolean;
}

export interface BackupResult {
  hosts: SSHHost[];
  /** Missing if there were none in the file. */
  logins?: SavedLogin[];
  loginCounts?: LoginCounts;
  added: number;
  replaced: number;
  kept: number;
  /** Hosts that are the same and only got a password or passphrase they did not have. */
  completed: number;
  /** All hosts that log in with other data now, or that were written. */
  savedIds: string[];
}

export interface LoginCounts {
  added: number;
  replaced: number;
  kept: number;
  /** Those that are the same and only got a password or passphrase they did not have. */
  completed: number;
}
