import { BrowserWindow } from 'electron';
import {
  SSHHost,
  RemoteFileItem,
  RemoteTextFile,
  SCPTarget,
  SCPTransferOptions,
  SCPTransferResult,
} from '../../src/types';
import { SshLinks } from './SshLinks';
import { ConnectionPool } from './sftp/ConnectionPool';
import { TransferRegistry } from './sftp/TransferRegistry';
import { SftpTransfers } from './sftp/SftpTransfers';
import { scpDownload, scpUpload } from './sftp/scpTransfer';
import { expandLocalPath } from './sftp/localTree';
import { isScpBinaryMissingError, isSubsystemUnavailableError } from './sftp/connectionErrors';
import { resolveTransferTarget } from './sftp/transferTarget';
import * as remoteFileOps from './sftp/remoteFileOps';
import { changeMode, describeModeFailures, planModeChange } from './sftp/changeMode';
import { ActiveTransferControl, ProgressReceiver } from './sftp/types';

/**
 * Remote file access for the file manager and SCP dialog. Facade over the pooled
 * connections (sftp/ConnectionPool), SFTP-subsystem transfers and the SCP/exec fallback.
 */
export class SFTPService {
  private readonly pool: ConnectionPool;
  private readonly transfers = new TransferRegistry();
  private readonly sftpTransfers: SftpTransfers;

  constructor(links: SshLinks) {
    this.pool = new ConnectionPool(links);
    this.sftpTransfers = new SftpTransfers(this.pool);
  }

  public getHostProtocolMode(host: SSHHost): 'sftp' | 'scp' {
    return this.pool.getHostProtocolMode(host);
  }

  /** Runs a request that `cancelTransfer(id)` can end, even while it is still connecting. */
  private async cancellable<T>(id: string, run: (control: ActiveTransferControl) => Promise<T>): Promise<T> {
    const control = this.transfers.begin(id);
    try {
      return await run(control);
    } finally {
      this.transfers.end(id);
    }
  }

  /** `automatic`: not asked for by the user, so a login that needs them fails (`isLoginRequired`). */
  public async listDirectory(host: SSHHost, remotePath: string = '.', { automatic = false, requestId = '' } = {}): Promise<RemoteFileItem[]> {
    return this.cancellable(requestId, (control) =>
      this.pool.withConnection(host, (entry) => remoteFileOps.listDirectory(entry, remotePath), { control, automatic }));
  }

  /** Absolute form of a remote directory (`.`, `..`, `~` resolved by the server). */
  public async resolveDirectoryPath(host: SSHHost, remotePath: string = '.', requestId = ''): Promise<string> {
    return this.cancellable(requestId, (control) =>
      this.pool.withConnection(host, (entry) => remoteFileOps.resolveDirectoryPath(entry, remotePath), { control }));
  }

  public async findExistingNames(host: SSHHost, directory: string, names: string[]): Promise<string[]> {
    return this.pool.withConnection(host, (entry) => remoteFileOps.findExistingNames(entry, directory, names));
  }

  public async createDirectory(host: SSHHost, remotePath: string): Promise<void> {
    return this.pool.withConnection(host, (entry) => remoteFileOps.createDirectory(entry, remotePath));
  }

  public async deleteFile(host: SSHHost, remotePath: string): Promise<void> {
    return this.pool.withConnection(host, (entry) => remoteFileOps.deleteFile(entry, remotePath));
  }

  public async readRemoteFile(host: SSHHost, remotePath: string): Promise<RemoteTextFile> {
    return this.pool.withConnection(host, (entry) => remoteFileOps.readRemoteFile(entry, remotePath));
  }

  public async writeRemoteFile(host: SSHHost, remotePath: string, content: string): Promise<void> {
    return this.pool.withConnection(host, (entry) =>
      remoteFileOps.writeRemoteFile(entry, remotePath, content)
    );
  }

  public async deleteDirectory(host: SSHHost, remotePath: string): Promise<void> {
    return this.pool.withConnection(host, (entry) => remoteFileOps.deleteDirectory(entry, remotePath));
  }

  /** Changes everything it can; the error at the end names the rest. See changeMode.ts for the special bits. */
  public async changeMode(host: SSHHost, remotePaths: string[], mode: number, recursive: boolean): Promise<void> {
    const change = planModeChange(remotePaths, mode, recursive);
    const failures = await this.pool.withConnection(host, (entry) => changeMode(entry, change));
    // Not before: the pool looks for signs of a lost connection in messages, and this one contains names of files.
    if (failures.length > 0) throw new Error(describeModeFailures(failures, change));
  }

  public async renameFile(host: SSHHost, oldPath: string, newPath: string): Promise<void> {
    return this.pool.withConnection(host, (entry) => remoteFileOps.renameFile(entry, oldPath, newPath));
  }

  public cancelTransfer(transferId: string): boolean {
    return this.transfers.cancel(transferId);
  }

  public async uploadFile(
    host: SSHHost,
    localPath: string,
    remotePath: string,
    transferId: string,
    window: BrowserWindow
  ): Promise<void> {
    const resolvedLocalPath = expandLocalPath(localPath);
    const control = this.transfers.begin(transferId);

    try {
      await this.pool.withConnection(host, async (entry) => {
        if (entry.mode === 'scp' || !entry.sftp) {
          await scpUpload(
            entry.client,
            resolvedLocalPath,
            remotePath,
            transferId,
            false,
            control,
            window
          );
          return;
        }

        await this.sftpTransfers.uploadViaSFTP(
          entry,
          resolvedLocalPath,
          remotePath,
          transferId,
          false,
          control,
          window
        );
      }, { control });
    } finally {
      this.transfers.end(transferId);
    }
  }

  /** Resolves with the entries of a folder that had to be left out. */
  public async downloadFile(
    host: SSHHost,
    remotePath: string,
    localPath: string,
    transferId: string,
    window: ProgressReceiver
  ): Promise<string[]> {
    const resolvedLocalPath = expandLocalPath(localPath);
    const control = this.transfers.begin(transferId);

    try {
      const stats = await this.pool.withConnection(host, (entry) => {
        if (entry.mode === 'scp' || !entry.sftp) {
          return scpDownload(
            entry.client,
            remotePath,
            resolvedLocalPath,
            transferId,
            false,
            false,
            control,
            window
          );
        }

        return this.sftpTransfers.downloadViaSFTP(
          entry,
          remotePath,
          resolvedLocalPath,
          transferId,
          false,
          control,
          window
        );
      }, { control });
      return stats.skipped ?? [];
    } finally {
      this.transfers.end(transferId);
    }
  }

  /** Where a transfer of the SCP dialog would end up, so that the user can be asked before something is replaced. */
  public async resolveSCPTarget(options: SCPTransferOptions): Promise<SCPTarget> {
    return this.cancellable(options.transferId, (control) =>
      this.pool.withConnection(options.host, (entry) => resolveTransferTarget(entry, options), { control }));
  }

  /** SCP dialog transfer: SCP first (unless disabled), SFTP fallback, then SCP again if SFTP vanished. */
  public async executeSCPTransfer(
    options: SCPTransferOptions,
    mainWindow: BrowserWindow
  ): Promise<SCPTransferResult> {
    const {
      host,
      direction,
      localPath,
      remotePath,
      transferId,
      recursive = false,
      preserveTimes = false,
      forceSCPProtocol = true,
    } = options;

    const resolvedLocalPath = expandLocalPath(localPath);
    const startTime = Date.now();
    const control = this.transfers.begin(transferId);

    try {
      return await this.pool.withConnection(host, async (entry) => {
        const preferSCP = forceSCPProtocol !== false || entry.mode === 'scp' || !entry.sftp;

        if (preferSCP) {
          try {
            const stats =
              direction === 'upload'
                ? await scpUpload(
                    entry.client,
                    resolvedLocalPath,
                    remotePath,
                    transferId,
                    preserveTimes,
                    control,
                    mainWindow
                  )
                : await scpDownload(
                    entry.client,
                    remotePath,
                    resolvedLocalPath,
                    transferId,
                    recursive,
                    preserveTimes,
                    control,
                    mainWindow
                  );

            return {
              success: true,
              protocol: 'scp',
              filesTransferred: stats.filesTransferred,
              bytesTransferred: stats.bytesTransferred,
              skipped: stats.skipped,
              durationMs: Math.max(1, Date.now() - startTime),
            };
          } catch (scpErr: unknown) {
            if (control.cancelled || !isScpBinaryMissingError(scpErr) || !entry.sftp) {
              throw scpErr;
            }
            console.warn(
              `[SCP] Remote scp binary unavailable on ${host.hostname}, falling back to SFTP.`
            );
          }
        }

        if (entry.sftp) {
          try {
            const stats =
              direction === 'upload'
                ? await this.sftpTransfers.uploadViaSFTP(
                    entry,
                    resolvedLocalPath,
                    remotePath,
                    transferId,
                    preserveTimes,
                    control,
                    mainWindow
                  )
                : await this.sftpTransfers.downloadViaSFTP(
                    entry,
                    remotePath,
                    resolvedLocalPath,
                    transferId,
                    preserveTimes,
                    control,
                    mainWindow
                  );

            return {
              success: true,
              protocol: 'sftp',
              filesTransferred: stats.filesTransferred,
              bytesTransferred: stats.bytesTransferred,
              skipped: stats.skipped,
              durationMs: Math.max(1, Date.now() - startTime),
            };
          } catch (sftpErr: unknown) {
            if (control.cancelled || !isSubsystemUnavailableError(sftpErr)) {
              throw sftpErr;
            }
            entry.mode = 'scp';
            entry.sftp = null;
            this.pool.setHostProtocolMode(host, 'scp');
          }
        }

        const fallbackStats =
          direction === 'upload'
            ? await scpUpload(
                entry.client,
                resolvedLocalPath,
                remotePath,
                transferId,
                preserveTimes,
                control,
                mainWindow
              )
            : await scpDownload(
                entry.client,
                remotePath,
                resolvedLocalPath,
                transferId,
                recursive,
                preserveTimes,
                control,
                mainWindow
              );

        return {
          success: true,
          protocol: 'scp',
          filesTransferred: fallbackStats.filesTransferred,
          bytesTransferred: fallbackStats.bytesTransferred,
          skipped: fallbackStats.skipped,
          durationMs: Math.max(1, Date.now() - startTime),
        };
      }, { control });
    } finally {
      this.transfers.end(transferId);
    }
  }

  /** Ends the connections that nobody uses at the moment, or only those to one host. */
  public closeIdle(hostId?: string): void {
    this.pool.closeIdle(hostId);
  }

  public closeAll(): void {
    // Cancelled transfers do not try again when their connection ends.
    this.transfers.cancelAll();
    this.pool.closeAll();
  }
}
