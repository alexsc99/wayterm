import { Client, SFTPWrapper } from 'ssh2';
import { TransferProgressEvent } from '../../../src/types';
import { SshLink } from '../SshLinks';

/** Pooled SSH connection; `sftp` is null when the host only supports SCP/exec. */
export interface PoolEntry {
  key: string;
  hostId: string;
  link: SshLink;
  client: Client;
  sftp: SFTPWrapper | null;
  mode: 'sftp' | 'scp';
  idleTimer: NodeJS.Timeout | null;
  activeOperations: number;
  /** Aborted when the entry is closed or its connection is lost. */
  closed: AbortController;
}

/** Per-transfer cancellation state; abort callbacks tear down in-flight streams. */
export interface ActiveTransferControl {
  transferId: string;
  cancelled: boolean;
  abortCallbacks: Array<() => void>;
}

/** Window that is told about the progress of a transfer. */
export interface ProgressReceiver {
  isDestroyed: () => boolean;
  webContents: { send: (channel: string, event: TransferProgressEvent) => void };
}

export interface TransferStats {
  filesTransferred: number;
  bytesTransferred: number;
  /** Folder downloads: entries left out (dangling links, link loops, special or unreadable files). */
  skipped?: string[];
}
