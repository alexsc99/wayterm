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
  LoginDialogState,
  LoginReply,
  TunnelState,
} from './index';

declare global {
  interface Window {
    electronAPI?: {
      // Hosts
      getHosts: () => Promise<SSHHost[]>;
      migrateHosts: (hosts: SSHHost[]) => Promise<SSHHost[]>;
      saveHost: (host: SSHHost) => Promise<SSHHost[]>;
      deleteHost: (id: string) => Promise<SSHHost[]>;
      getSSHConfigHosts: () => Promise<SSHConfigHost[]>;

      // Keys
      listKeys: () => Promise<SSHKeyFile[]>;
      generateKey: (options: {
        name: string;
        type: 'ed25519' | 'rsa';
        comment?: string;
        passphrase?: string;
      }) => Promise<SSHKeyFile>;
      deleteKey: (keyPath: string) => Promise<boolean>;
      openInFinder: (filePath?: string) => Promise<boolean>;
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

      // Questions of servers during a login
      /** All open dialogs, after every change. */
      onLoginDialogs: (callback: (dialogs: LoginDialogState[]) => void) => () => void;
      answerLogin: (id: number, step: number, reply: LoginReply) => void;
      /** The user has logged in somewhere: tabs that wait for them can try again on their own. */
      onLoginSucceeded: (callback: () => void) => () => void;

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

      // System
      getSystemInfo: () => Promise<{ platform: string; arch: string }>;
      /** Aligns the native window theme and background with the app theme. */
      setWindowAppearance: (appearance: { mode: 'dark' | 'light'; backgroundColor: string }) => void;
      /** Shows, restores and focuses the window (e.g. after a notification click). */
      focusWindow: () => void;
      /** Replaces all stored scrollback snapshots (sync, for beforeunload); false on write errors. */
      replaceScrollbackSnapshots: (snapshots: Record<string, string>) => boolean;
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
