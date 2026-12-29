import {
  SSHHost,
  SSHConfigHost,
  SSHKeyFile,
  RemoteFileItem,
  RemoteTextFile,
  LocalFileItem,
  TransferProgressEvent,
  SCPTarget,
  SCPTransferOptions,
  SCPTransferResult,
  SerialPortInfo,
  SerialConfig,
  SSHConnectOptions,
  SSHConnectResult,
  AssignmentLoss,
  LoginChange,
  LoginDialogState,
  LoginEdit,
  LoginProof,
  LoginReply,
  LoginSecret,
  SavedLogin,
  TunnelState,
  WindowAppearance,
} from './index';
import type { BackupApplyOptions, BackupExportOptions, BackupPreview, BackupResult } from './backup';
import type { HostCommandRequest, HostCommandResult } from './hostCommand';
import type { ContainerAction, ContainerEngine, ContainerList, ServerStatus, StatusRequest, SystemLoad } from './monitor';

declare global {
  interface Window {
    electronAPI?: {
      // Hosts
      platform: NodeJS.Platform;
      /** E.g. `10.0.26100` for Windows 11. */
      systemVersion: string;
      getHosts: () => Promise<SSHHost[]>;
      migrateHosts: (hosts: SSHHost[]) => Promise<SSHHost[]>;
      saveHost: (host: SSHHost) => Promise<SSHHost[]>;
      /** All of them or, if it fails, none. */
      saveHosts: (hosts: SSHHost[]) => Promise<SSHHost[]>;
      deleteHost: (id: string) => Promise<SSHHost[]>;
      getSSHConfigHosts: () => Promise<SSHConfigHost[]>;

      // Logins that several hosts share
      /** Rejects if their file is damaged. The hosts then go on without them. */
      getLogins: () => Promise<SavedLogin[]>;
      /** Creates or changes one. `id`: of the saved login. */
      saveLogin: (edit: LoginEdit) => Promise<LoginChange & { id: string }>;
      /** `isUnproven`: nothing was saved, because the server has let the user in without the password, which may be wrong. */
      saveLoginSecret: (secret: LoginSecret & { typedAt: number }) => Promise<LoginChange & { isUnproven?: boolean }>;
      /** Its hosts keep a copy of the data as their own. */
      deleteLogin: (id: string) => Promise<LoginChange>;
      /** Whether several servers have refused its password, and none is known where it is right. */
      isLoginWrong: (id: string) => Promise<boolean>;
      /** What these hosts would lose if they got the login. */
      getAssignmentLosses: (loginId: string, hostIds: string[]) => Promise<AssignmentLoss[]>;

      // Backup of hosts and settings
      /** Asks for the place of the file. Null if the user has cancelled. */
      exportBackup: (options: BackupExportOptions) => Promise<{ filePath: string; hostCount: number } | null>;
      /** Asks for the file. Null if the user has cancelled. */
      openBackup: () => Promise<BackupPreview | null>;
      /** Takes over the hosts of the opened file; the settings are up to the renderer. */
      applyBackup: (options: BackupApplyOptions) => Promise<BackupResult>;

      // Keys
      listKeys: () => Promise<SSHKeyFile[]>;
      generateKey: (options: {
        name: string;
        type: 'ed25519' | 'rsa';
        comment?: string;
        passphrase?: string;
      }) => Promise<SSHKeyFile>;
      deleteKey: (keyPath: string) => Promise<boolean>;
      /** Without a path: the folder ~/.ssh. False if the file does not exist. */
      openInFinder: (filePath?: string) => Promise<boolean>;
      /** Adds a public key to `authorized_keys` of the account. `present`: it was there already. `cancelHostCommand(runId)` ends the login. */
      deployKey: (host: SSHHost, publicKey: string, runId: string) => Promise<'added' | 'present'>;
      // Local Terminal (PTY)
      connectLocalTerm: (
        sessionId: string,
        cols: number,
        rows: number,
        options?: { shellIntegration?: boolean; cwd?: string }
      ) => Promise<boolean>;
      writeLocalTerm: (sessionId: string, data: string) => void;
      resizeLocalTerm: (sessionId: string, cols: number, rows: number) => void;
      disconnectLocalTerm: (sessionId: string) => Promise<void>;
      onLocalTermData: (sessionId: string, callback: (data: string) => void) => () => void;
      onLocalTermClosed: (
        callback: (data: { sessionId: string; exitCode?: number; signal?: number }) => void
      ) => () => void;

      // SSH Terminal
      connectSSH: (
        sessionId: string,
        host: SSHHost,
        cols: number,
        rows: number,
        options?: SSHConnectOptions
      ) => Promise<SSHConnectResult>;
      writeSSH: (sessionId: string, data: string | Uint8Array) => void;
      resizeSSH: (sessionId: string, cols: number, rows: number) => void;
      disconnectSSH: (sessionId: string) => Promise<void>;
      onSSHData: (sessionId: string, callback: (data: Uint8Array) => void) => () => void;
      /** `exitCode` is set when the shell has ended by itself, not when the connection was lost. */
      onSSHClosed: (callback: (data: { sessionId: string; exitCode?: number }) => void) => () => void;
      /** Something to do or to know while the connection is being established. */
      onSSHHint: (callback: (data: { sessionId: string; text: string }) => void) => () => void;

      // Servers without a terminal. All of them reject like `connectSSH` if the login fails (`withCredentials`).
      /** Logs in and out again. `cancelHostCommand(runId)` ends it. */
      testLogin: (host: SSHHost, runId: string) => Promise<void>;
      /** About just the passwords and passphrases of `host` and those typed for the way. */
      getLoginProof: (host: SSHHost) => Promise<LoginProof>;
      runHostCommand: (host: SSHHost, request: HostCommandRequest) => Promise<HostCommandResult>;
      cancelHostCommand: (runId: string) => void;
      /** For the status bar: never asks the user for anything (`isLoginRequired`). */
      getServerLoad: (host: SSHHost) => Promise<SystemLoad>;
      /** `automatic`: not asked for by the user, see `SSHConnectOptions`. */
      getServerStatus: (host: SSHHost, options: StatusRequest) => Promise<ServerStatus>;
      listContainers: (host: SSHHost, options: { automatic: boolean }) => Promise<ContainerList>;
      getContainerLogs: (host: SSHHost, engine: ContainerEngine, containerId: string, lines: number) => Promise<string>;
      runContainerAction: (host: SSHHost, engine: ContainerEngine, containerId: string, action: ContainerAction) => Promise<void>;

      // Questions of servers during a login
      /** All open dialogs, after every change. */
      onLoginDialogs: (callback: (dialogs: LoginDialogState[]) => void) => () => void;
      answerLogin: (id: number, step: number, reply: LoginReply) => void;
      /**
       * The user has logged in somewhere: tabs that wait for them can try again on their own. `isReleased`: a password that
       * was held back has turned out to be right.
       */
      onLoginSucceeded: (callback: (isReleased: boolean) => void) => () => void;

      // Port forwards
      listTunnels: () => Promise<TunnelState[]>;
      /** Also tries failed forwards again. Rejects like `connectSSH` if there is no connection. */
      startTunnel: (host: SSHHost) => Promise<void>;
      stopTunnel: (hostId: string) => Promise<void>;
      onTunnelsChanged: (callback: (tunnels: TunnelState[]) => void) => () => void;

      // Serial Terminal
      listSerialPorts: () => Promise<SerialPortInfo[]>;
      connectSerial: (sessionId: string, config: SerialConfig) => Promise<boolean>;
      writeSerial: (sessionId: string, data: string) => void;
      disconnectSerial: (sessionId: string) => Promise<void>;
      onSerialData: (sessionId: string, callback: (data: string) => void) => () => void;
      onSerialClosed: (
        callback: (data: { sessionId: string; error?: string }) => void
      ) => () => void;
      ackTerminalData: (sessionId: string, amount: number) => void;
      configureSessionLog: (config: { enabled: boolean; directory: string }) => void;
      getDefaultSessionLogDirectory: () => Promise<string>;
      // SFTP
      // SFTP & SCP
      /** `automatic`: not asked for by the user, see `SSHConnectOptions`. `requestId`: for `cancelTransfer`, also during the login. */
      listSFTP: (host: SSHHost, remotePath: string, options?: { automatic?: boolean; requestId?: string }) => Promise<RemoteFileItem[]>;
      /** Absolute form of a remote directory (`.`, `..`, `~` resolved by the server). `requestId` as above. */
      resolveSFTPPath: (host: SSHHost, remotePath: string, requestId?: string) => Promise<string>;
      /** Those of the names that are taken in a remote folder. */
      findExistingSFTP: (host: SSHHost, directory: string, names: string[]) => Promise<string[]>;
      uploadSFTP: (host: SSHHost, localPath: string, remotePath: string, transferId: string) => Promise<void>;
      /** Resolves with the entries of a folder that had to be left out. */
      downloadSFTP: (host: SSHHost, remotePath: string, localPath: string, transferId: string) => Promise<string[]>;
      mkdirSFTP: (host: SSHHost, remotePath: string) => Promise<void>;
      deleteFileSFTP: (host: SSHHost, remotePath: string) => Promise<void>;
      deleteDirSFTP: (host: SSHHost, remotePath: string) => Promise<void>;
      /** `mode`: the permission bits, e.g. `0o644`. `recursive` also changes everything inside of folders. */
      chmodSFTP: (host: SSHHost, remotePaths: string[], mode: number, recursive: boolean) => Promise<void>;
      renameSFTP: (host: SSHHost, oldPath: string, newPath: string) => Promise<void>;
      readFileSFTP: (host: SSHHost, remotePath: string) => Promise<RemoteTextFile>;
      writeFileSFTP: (host: SSHHost, remotePath: string, content: string) => Promise<void>;
      getSFTPProtocolMode: (host: SSHHost) => Promise<'sftp' | 'scp'>;
      /** Checks a transfer without starting it: where it ends up and what it would replace. */
      resolveSCPTarget: (options: SCPTransferOptions) => Promise<SCPTarget>;
      executeSCP: (options: SCPTransferOptions) => Promise<SCPTransferResult>;
      cancelTransfer: (transferId: string) => Promise<boolean>;
      onTransferProgress: (callback: (data: TransferProgressEvent) => void) => () => void;

      // Local Files
      getLocalHome: () => Promise<string>;
      listLocalFiles: (dirPath: string) => Promise<LocalFileItem[]>;
      findExistingLocal: (directory: string, names: string[]) => Promise<string[]>;
      /** Path of a file dropped from the Finder; empty for files that do not exist on disk. */
      getPathForFile: (file: File) => string;
      /** Hands a drag that has just begun over to macOS, with files of this Mac. */
      startFileDrag: (paths: string[]) => void;
      /** Why the last drag has not begun. */
      onFileDragFailed: (callback: (message: string) => void) => () => void;
      /**
       * Downloads into a temporary folder, for `startFileDrag`. Reports progress like a download. `skipped`: entries
       * of folders that had to be left out.
       */
      prepareFileDrag: (host: SSHHost, remotePaths: string[], transferId: string) => Promise<{ files: string[]; skipped: string[] }>;

      // System
      getSystemInfo: () => Promise<{ platform: string; arch: string }>;
      /** Load of this Mac. */
      getLocalLoad: () => Promise<SystemLoad>;
      /** Aligns the native window theme and background with the app theme. */
      setWindowAppearance: (appearance: WindowAppearance) => void;
      /** Shows, restores and focuses the window (e.g. after a notification click). */
      focusWindow: () => void;
      /** Brings a window with a single terminal to the front (`useTerminalWindows`). */
      focusTerminalWindow: (id: string) => void;
      /** Closes such a window at once. `close()` of the window itself would only ask for it. */
      closeTerminalWindow: (id: string) => void;
      /** The user closes such a window. The terminal has to leave it before `closeTerminalWindow`. */
      onTerminalWindowClosing: (callback: (id: string) => void) => () => void;
      /** Replaces all stored scrollback snapshots (sync, for beforeunload); false on write errors. */
      replaceScrollbackSnapshots: (snapshots: Record<string, string>) => boolean;
      /** The app may end without `beforeunload`, so the open tabs have to be stored now. */
      onSaveSessions: (callback: () => void) => () => void;
      /** Returns a stored scrollback snapshot once and deletes it. */
      takeScrollbackSnapshot: (id: string) => Promise<string | null>;

      // Dialogs
      showOpenFileDialog: (options?: {
        title?: string;
        defaultPath?: string;
        buttonLabel?: string;
        filters?: { name: string; extensions: string[] }[];
      }) => Promise<string | null>;
      showOpenDirectoryDialog: (options?: {
        title?: string;
        defaultPath?: string;
        buttonLabel?: string;
      }) => Promise<string | null>;

      // Clipboard
      readClipboard: () => Promise<string>;
      writeClipboard: (text: string) => Promise<void>;

      // File Save & External Links
      saveTextFile: (options: {
        defaultName: string;
        content: string;
        title?: string;
      }) => Promise<{ saved: boolean; filePath?: string }>;
      openExternalUrl: (url: string) => Promise<boolean>;
    };
  }
}

export {};
