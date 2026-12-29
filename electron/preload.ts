import { contextBridge, ipcRenderer, webUtils } from 'electron';
import {
  SSHHost,
  SSHConnectOptions,
  SCPTransferOptions,
  TransferProgressEvent,
  SerialConfig,
  LoginDialogState,
  LoginEdit,
  LoginReply,
  LoginSecret,
  TunnelState,
  WindowAppearance,
} from '../src/types';
import type { BackupApplyOptions, BackupExportOptions } from '../src/types/backup';
import type { HostCommandRequest } from '../src/types/hostCommand';
import type { ContainerAction, ContainerEngine, StatusRequest } from '../src/types/monitor';

/** Electron puts the name of the channel in front of the message of every error, which is of no use to anybody. */
const invoke = async (channel: string, ...args: unknown[]): ReturnType<typeof ipcRenderer.invoke> => {
  try {
    return await ipcRenderer.invoke(channel, ...args);
  } catch (error) {
    throw new Error((error as Error).message.replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, ''));
  }
};

/** Runs `callback` for every message on the channel until the returned function is called. */
const subscribe = <T>(channel: string, callback: (data: T) => void): (() => void) => {
  const handler = (_: unknown, data: T) => callback(data);
  ipcRenderer.on(channel, handler);
  return () => {
    ipcRenderer.removeListener(channel, handler);
  };
};

contextBridge.exposeInMainWorld('electronAPI', {
  platform: process.platform,
  /** E.g. `10.0.26100` for Windows 11. */
  systemVersion: process.getSystemVersion(),
  // Hosts
  getHosts: () => invoke('hosts:get'),
  migrateHosts: (hosts: SSHHost[]) => invoke('hosts:migrate', hosts),
  saveHost: (host: SSHHost) => invoke('hosts:save', host),
  saveHosts: (hosts: SSHHost[]) => invoke('hosts:saveMany', hosts),
  deleteHost: (id: string) => invoke('hosts:delete', id),
  getSSHConfigHosts: () => invoke('hosts:importSshConfig'),

  // Logins that several hosts share
  getLogins: () => invoke('logins:get'),
  saveLogin: (edit: LoginEdit) => invoke('logins:save', edit),
  saveLoginSecret: (secret: LoginSecret & { typedAt: number }) => invoke('logins:saveSecret', secret),
  deleteLogin: (id: string) => invoke('logins:delete', id),
  isLoginWrong: (id: string) => invoke('logins:isWrong', id),
  getAssignmentLosses: (loginId: string, hostIds: string[]) => invoke('logins:losses', { loginId, hostIds }),

  // Backup of hosts and settings
  exportBackup: (options: BackupExportOptions) => invoke('backup:export', options),
  openBackup: () => invoke('backup:open'),
  applyBackup: (options: BackupApplyOptions) => invoke('backup:apply', options),

  // Keys in ~/.ssh
  listKeys: () => invoke('keys:list'),
  generateKey: (options: { name: string; type: 'ed25519' | 'rsa'; comment?: string; passphrase?: string }) =>
    invoke('keys:generate', options),
  deleteKey: (keyPath: string) => invoke('keys:delete', keyPath),
  openInFinder: (filePath?: string) => invoke('keys:openInFinder', filePath),
  deployKey: (host: SSHHost, publicKey: string, runId: string) => invoke('keys:deploy', { host, publicKey, runId }),

  // Local Terminal (PTY)
  connectLocalTerm: (sessionId: string, cols: number, rows: number, options?: { shellIntegration?: boolean; cwd?: string }) =>
    invoke('pty:connect', { sessionId, cols, rows, options }),
  // Fire-and-forget: input and resize need no reply, so no promise round trip per keystroke.
  writeLocalTerm: (sessionId: string, data: string) =>
    ipcRenderer.send('pty:write', { sessionId, data }),
  resizeLocalTerm: (sessionId: string, cols: number, rows: number) =>
    ipcRenderer.send('pty:resize', { sessionId, cols, rows }),
  disconnectLocalTerm: (sessionId: string) =>
    invoke('pty:disconnect', { sessionId }),
  onLocalTermData: (sessionId: string, callback: (data: string) => void) =>
    subscribe(`term:data:${sessionId}`, callback),
  onLocalTermClosed: (callback: (data: { sessionId: string; exitCode?: number; signal?: number }) => void) =>
    subscribe('term:closed', callback),

  // SSH Terminal
  connectSSH: (sessionId: string, host: SSHHost, cols: number, rows: number, options?: SSHConnectOptions) =>
    invoke('ssh:connect', { sessionId, host, cols, rows, options }),
  writeSSH: (sessionId: string, data: string | Uint8Array) =>
    ipcRenderer.send('ssh:write', { sessionId, data }),
  resizeSSH: (sessionId: string, cols: number, rows: number) =>
    ipcRenderer.send('ssh:resize', { sessionId, cols, rows }),
  disconnectSSH: (sessionId: string) =>
    invoke('ssh:disconnect', { sessionId }),
  onSSHData: (sessionId: string, callback: (data: Uint8Array) => void) =>
    subscribe(`ssh:data:${sessionId}`, callback),
  onSSHClosed: (callback: (data: { sessionId: string; exitCode?: number }) => void) =>
    subscribe('ssh:closed', callback),
  onSSHHint: (callback: (data: { sessionId: string; text: string }) => void) =>
    subscribe('ssh:hint', callback),

  // Servers without a terminal
  testLogin: (host: SSHHost, runId: string) => invoke('ssh:testLogin', { host, runId }),
  getLoginProof: (host: SSHHost) => invoke('ssh:loginProof', host),
  runHostCommand: (host: SSHHost, request: HostCommandRequest) => invoke('command:run', { host, request }),
  cancelHostCommand: (runId: string) => ipcRenderer.send('command:cancel', runId),
  getServerLoad: (host: SSHHost) => invoke('monitor:load', host),
  getServerStatus: (host: SSHHost, options: StatusRequest) => invoke('monitor:status', { host, options }),
  listContainers: (host: SSHHost, options: { automatic: boolean }) => invoke('monitor:containers', { host, options }),
  getContainerLogs: (host: SSHHost, engine: ContainerEngine, containerId: string, lines: number) =>
    invoke('monitor:containerLogs', { host, engine, containerId, lines }),
  runContainerAction: (host: SSHHost, engine: ContainerEngine, containerId: string, action: ContainerAction) =>
    invoke('monitor:containerAction', { host, engine, containerId, action }),

  // Questions of servers during a login
  onLoginDialogs: (callback: (dialogs: LoginDialogState[]) => void) =>
    subscribe('login:dialogs', callback),
  answerLogin: (id: number, step: number, reply: LoginReply) =>
    ipcRenderer.send('login:answer', { id, step, reply }),
  onLoginSucceeded: (callback: (isReleased: boolean) => void) => subscribe('login:succeeded', callback),

  // Port forwards
  listTunnels: () => invoke('tunnels:list'),
  startTunnel: (host: SSHHost) => invoke('tunnels:start', host),
  stopTunnel: (hostId: string) => invoke('tunnels:stop', hostId),
  onTunnelsChanged: (callback: (tunnels: TunnelState[]) => void) =>
    subscribe('tunnels:changed', callback),

  // Serial Terminal
  listSerialPorts: () => invoke('serial:list'),
  connectSerial: (sessionId: string, config: SerialConfig) =>
    invoke('serial:connect', { sessionId, config }),
  writeSerial: (sessionId: string, data: string) =>
    ipcRenderer.send('serial:write', { sessionId, data }),
  disconnectSerial: (sessionId: string) =>
    invoke('serial:disconnect', { sessionId }),
  onSerialData: (sessionId: string, callback: (data: string) => void) =>
    subscribe(`serial:data:${sessionId}`, callback),

  // Flow control: acknowledge output that xterm has processed (local, SSH and serial sessions)
  ackTerminalData: (sessionId: string, amount: number) =>
    ipcRenderer.send('terminal:ack', { sessionId, amount }),

  // Session logging
  configureSessionLog: (config: { enabled: boolean; directory: string }) =>
    ipcRenderer.send('sessionlog:configure', config),
  getDefaultSessionLogDirectory: () => invoke('sessionlog:defaultDirectory'),
  onSerialClosed: (
    callback: (data: { sessionId: string; error?: string }) => void
  ) =>
    subscribe('serial:closed', callback),

  // SFTP & SCP
  listSFTP: (host: SSHHost, remotePath: string, options?: { automatic?: boolean; requestId?: string }) =>
    invoke('sftp:list', { host, remotePath, options }),
  resolveSFTPPath: (host: SSHHost, remotePath: string, requestId?: string) =>
    invoke('sftp:resolvePath', { host, remotePath, requestId }),
  findExistingSFTP: (host: SSHHost, directory: string, names: string[]) =>
    invoke('sftp:findExisting', { host, directory, names }),
  uploadSFTP: (host: SSHHost, localPath: string, remotePath: string, transferId: string) =>
    invoke('sftp:upload', { host, localPath, remotePath, transferId }),
  downloadSFTP: (host: SSHHost, remotePath: string, localPath: string, transferId: string) =>
    invoke('sftp:download', { host, remotePath, localPath, transferId }),
  mkdirSFTP: (host: SSHHost, remotePath: string) =>
    invoke('sftp:mkdir', { host, remotePath }),
  deleteFileSFTP: (host: SSHHost, remotePath: string) =>
    invoke('sftp:deleteFile', { host, remotePath }),
  deleteDirSFTP: (host: SSHHost, remotePath: string) =>
    invoke('sftp:deleteDir', { host, remotePath }),
  chmodSFTP: (host: SSHHost, remotePaths: string[], mode: number, recursive: boolean) =>
    invoke('sftp:chmod', { host, remotePaths, mode, recursive }),
  renameSFTP: (host: SSHHost, oldPath: string, newPath: string) =>
    invoke('sftp:rename', { host, oldPath, newPath }),
  readFileSFTP: (host: SSHHost, remotePath: string) =>
    invoke('sftp:readFile', { host, remotePath }),
  writeFileSFTP: (host: SSHHost, remotePath: string, content: string) =>
    invoke('sftp:writeFile', { host, remotePath, content }),
  getSFTPProtocolMode: (host: SSHHost) =>
    invoke('sftp:protocolMode', { host }),
  resolveSCPTarget: (options: SCPTransferOptions) =>
    invoke('scp:resolveTarget', options),
  executeSCP: (options: SCPTransferOptions) =>
    invoke('scp:execute', options),
  cancelTransfer: (transferId: string) =>
    invoke('transfer:cancel', { transferId }),
  onTransferProgress: (callback: (data: TransferProgressEvent) => void) =>
    subscribe('transfer:progress', callback),

  // Local Files
  getLocalHome: () => invoke('local:home'),
  listLocalFiles: (dirPath: string) => invoke('local:list', dirPath),
  findExistingLocal: (directory: string, names: string[]) => invoke('local:findExisting', { directory, names }),
  getPathForFile: (file: File) => webUtils.getPathForFile(file),
  startFileDrag: (paths: string[]) => ipcRenderer.send('drag:start', paths),
  onFileDragFailed: (callback: (message: string) => void) => subscribe('drag:failed', callback),
  prepareFileDrag: (host: SSHHost, remotePaths: string[], transferId: string) =>
    invoke('drag:prepare', { host, remotePaths, transferId }),

  // System
  getSystemInfo: () => invoke('system:info'),
  getLocalLoad: () => invoke('system:load'),
  setWindowAppearance: (appearance: WindowAppearance) =>
    ipcRenderer.send('window:setAppearance', appearance),
  focusWindow: () => ipcRenderer.send('window:focus'),
  focusTerminalWindow: (id: string) => ipcRenderer.send('terminalWindow:focus', id),
  closeTerminalWindow: (id: string) => ipcRenderer.send('terminalWindow:close', id),
  onTerminalWindowClosing: (callback: (id: string) => void) => subscribe('terminalWindow:closing', callback),
  // Synchronous: called from beforeunload, which cannot wait for a promise.
  replaceScrollbackSnapshots: (snapshots: Record<string, string>): boolean =>
    ipcRenderer.sendSync('scrollback:replaceAll', snapshots) === true,
  onSaveSessions: (callback: () => void) => subscribe('window:saveSessions', callback),
  takeScrollbackSnapshot: (id: string) => invoke('scrollback:take', id),

  // Dialogs
  showOpenFileDialog: (options?: Electron.OpenDialogOptions) => invoke('dialog:openFile', options),
  showOpenDirectoryDialog: (options?: Electron.OpenDialogOptions) => invoke('dialog:openDirectory', options),

  // Clipboard
  readClipboard: () => invoke('clipboard:read'),
  writeClipboard: (text: string) => invoke('clipboard:write', text),

  // File Save & External Links
  saveTextFile: (options: { defaultName: string; content: string; title?: string }) =>
    invoke('dialog:saveTextFile', options),
  openExternalUrl: (url: string) => invoke('shell:openExternal', url),
});
