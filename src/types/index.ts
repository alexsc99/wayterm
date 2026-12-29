export type HostColor = 'blue' | 'cyan' | 'emerald' | 'lime' | 'amber' | 'orange' | 'rose' | 'violet';

/** Colours of the window itself, which follows the app theme. */
export interface WindowAppearance {
  mode: 'dark' | 'light';
  backgroundColor: string;
  /** Of the header and the window buttons in it, on Windows. */
  headerColor: string;
  symbolColor: string;
  /** What the background shows of the windows behind it. */
  effect: 'none' | 'clear' | 'blur';
  /** Of the whole window with its text, 0.5 to 1. */
  opacity: number;
}

export interface SSHHost {
  id: string;
  label?: string;
  hostname: string;
  port: number;
  username: string;
  authType: 'password' | 'key';
  password?: string;
  keyPath?: string;
  passphrase?: string;
  createdAt: number;
  /**
   * Id of the saved login this host uses. As long as that exists, username, authType, password, keyPath and passphrase
   * are those of the login, whatever is saved here. A copy with a typed secret has none: its data is not that of the login.
   */
  loginId?: string;
  /** ID of another saved host used as ProxyJump (its credentials are used for the hop). */
  jumpHostId?: string;
  /** Command whose input and output replace the TCP connection, like in ~/.ssh/config; not together with jumpHostId. */
  proxyCommand?: string;
  /** Entered secrets of jump hosts by host id; never stored. */
  jumpSecrets?: Record<string, JumpSecrets>;
  /** Forward the local ssh-agent (SSH_AUTH_SOCK) to the server. */
  agentForwarding?: boolean;
  /** Port forwards that start with the first terminal session to this host, or on request without one. */
  portForwards?: PortForward[];
  /** Start the remote shell with Wayterm's shell integration (OSC 7/133); opt-in, uses an exec channel. */
  shellIntegration?: boolean;
  /** Name of the group the host is listed in. Hosts without one come last. */
  group?: string;
  /** Mark in lists and tabs. */
  color?: HostColor;
  favorite?: boolean;
  /** Production server: marked in red wherever something could happen on it. */
  isProduction?: boolean;
  /** One line that is typed into every new shell of this host, e.g. `tmux new -A -s main`. */
  startupCommand?: string;
  /** For the test of a key: nothing may take its place, neither the agent nor a question. Never stored. */
  onlyOwnKey?: boolean;
}

/** Login data that several hosts share. Its secret stays in the main process: the password or, for a key, the passphrase. */
export interface SavedLogin {
  id: string;
  name: string;
  username: string;
  authType: 'password' | 'key';
  keyPath?: string;
  hasSecret: boolean;
  /** There is a secret, but it cannot be decrypted, e.g. because the file comes from another computer. */
  isUnreadable?: boolean;
  /** Chosen for new hosts. One login at most. */
  isDefault?: boolean;
  createdAt: number;
}

/** A new login, or an existing one with its new values. */
export interface LoginEdit extends Pick<SavedLogin, 'name' | 'username' | 'authType' | 'keyPath' | 'isDefault'> {
  /** Missing for a new one. */
  id?: string;
  /** Missing: stays as it is. Empty: gets deleted. */
  secret?: string;
}

/** A secret that has worked, for the login it was asked for. It is only saved if that is still for the same account or key. */
export interface LoginSecret extends Pick<SavedLogin, 'id' | 'username' | 'authType' | 'keyPath'> {
  secret: string;
}

/** What is known about the passwords and passphrases of a host. */
export interface LoginProof {
  /** Grows with every login that works with them. */
  count: number;
  /** A connection that was made with them is open, so what comes next may do without a login. */
  isConnected: boolean;
}

/** What a change of the logins leads to. The hosts are all of them, with the data of their logins. */
export interface LoginChange {
  logins: SavedLogin[];
  hosts: SSHHost[];
}

/** What a host would lose if it got a login. */
export interface AssignmentLoss {
  hostId: string;
  /** Another password or passphrase than the login has. */
  losesSecret: boolean;
  /** Its key file, if the login has another one or none. */
  keyPath?: string;
  /** The user of the host, if it is another one. */
  username?: string;
}

export interface JumpSecrets extends Pick<SSHHost, 'password' | 'passphrase'> {
  /** Account and server they were entered for (`serverAddress`); no other one may get them. */
  server: string;
}

/** Host read from ~/.ssh/config. */
export interface SSHConfigHost {
  host: SSHHost;
  /** Proxy setting of the entry that has no counterpart here, as written in the file. */
  unsupportedProxy?: string;
}

/** local = ssh -L, remote = ssh -R, dynamic = ssh -D (SOCKS5). */
export type PortForwardType = 'local' | 'remote' | 'dynamic';

export interface PortForward {
  id: string;
  type: PortForwardType;
  /** local/dynamic: port on this Mac; remote: port on the server. */
  bindPort: number;
  /** Defaults to 127.0.0.1 (local/dynamic on this Mac, remote on the server). */
  bindAddress?: string;
  /** local: target as seen from the server; remote: target as seen from this Mac. Unused for dynamic. */
  targetHost?: string;
  targetPort?: number;
}

export interface TunnelForwardState {
  forward: PortForward;
  state: 'starting' | 'active' | 'error';
  /** Why the forward does not work. */
  message?: string;
}

/** Port forwards of one saved host. They belong to the main process and outlive tabs and windows. */
export interface TunnelState {
  hostId: string;
  label: string;
  /** `login`: the connection was lost, and only the user can bring it back. `failed`: no further attempts. */
  status: 'connecting' | 'active' | 'retrying' | 'login' | 'failed';
  /** Why there is no connection. */
  message?: string;
  forwards: TunnelForwardState[];
}

export interface LoginPrompt {
  label: string;
  /** False for secrets. */
  echo: boolean;
}

/** Something that only the user can tell the server. All texts come from the server. */
export interface LoginQuestion {
  /** Everything but the labels, to be shown as the words of the server. */
  serverText: string;
  /** Empty if the server waits for something else, usually a confirmation on the phone. */
  prompts: LoginPrompt[];
  /** What the server has not accepted before: the typed answers, or these or the stored password. */
  refused?: 'input' | 'passwordOrInput';
}

/** Dialog of one login. The main process decides what it shows, the renderer draws it. */
export interface LoginDialogState {
  id: number;
  /** Counts the changes of the dialog; a reply to a former state is ignored. */
  step: number;
  host: Pick<SSHHost, 'label' | 'hostname' | 'port' | 'username'>;
  /** Name of the target if `host` is a jump host on the way to it. */
  targetLabel?: string;
  /** Another login although a connection is open, because that one gives no further session. */
  additional: boolean;
  /** `ended`: the server has given up, the user can start again. */
  phase: 'question' | 'waiting' | 'ended';
  /** The current question, or the last one while waiting. After the end only the last words of the server. */
  question: LoginQuestion;
  /** Wayterm's own words: a hint while waiting, or why the login has ended. */
  message?: string;
}

export type LoginReply =
  | { kind: 'answers'; answers: string[] }
  | { kind: 'cancel' }
  | { kind: 'retry' }
  /** The stored password is wrong: end this login and ask for another one. */
  | { kind: 'changePassword' };

export interface SSHConnectOptions {
  /** Directory the shell starts in, if it runs with the shell integration. */
  cwd?: string;
  /** Not started by the user: opens no dialog, but fails if it needs one (`isLoginRequired`). */
  automatic?: boolean;
  /** `neededUser` of the former connection of this tab. */
  neededUserBefore?: boolean;
  /** One of several tabs that were opened together: they do not all send a password they share before one server has accepted it. */
  isOneOfMany?: boolean;
}

export interface SSHConnectResult {
  /** The login does not come back by itself, because it needed the user. */
  neededUser: boolean;
  /** Something the user should know although the session is open. */
  notice?: string;
}

export interface SSHKeyFile {
  name: string;
  path: string;
  publicKeyPath?: string;
  type: string;
  hasPublic: boolean;
  publicKey?: string;
  fingerprint?: string;
  isEncrypted: boolean;
}

export type TerminalSessionType = 'local' | 'ssh' | 'serial';

export type SerialParity = 'none' | 'even' | 'mark' | 'odd' | 'space';
export type SerialStopBits = 1 | 1.5 | 2;
export type SerialDataBits = 5 | 6 | 7 | 8;
export type SerialFlowControl = 'none' | 'rtscts' | 'xonxoff';

export interface SerialPortInfo {
  path: string;
  manufacturer?: string;
  serialNumber?: string;
  pnpId?: string;
  locationId?: string;
  vendorId?: string;
  productId?: string;
  friendlyName?: string;
}

export interface SerialConfig {
  path: string;
  baudRate: number;
  dataBits?: SerialDataBits;
  stopBits?: SerialStopBits;
  parity?: SerialParity;
  flowControl?: SerialFlowControl;
}

export interface SerialProfile {
  id: string;
  label: string;
  path: string;
  baudRate: number;
  dataBits: SerialDataBits;
  stopBits: SerialStopBits;
  parity: SerialParity;
  flowControl: SerialFlowControl;
  createdAt: number;
}

export interface SSHSession {
  id: string;
  type: TerminalSessionType;
  host?: SSHHost;
  serialConfig?: SerialConfig;
  connected: boolean;
  title: string;
  /** Set by a manual rename: titles reported by the shell (OSC 0/2) no longer replace it. */
  titleLocked?: boolean;
  /** The last login of this tab needed the user, so it does not come back by itself. */
  neededUser?: boolean;
}

export interface RemoteFileItem {
  name: string;
  path: string;
  isDirectory: boolean;
  isSymlink?: boolean;
  size: number;
  modifyTime: number;
  permissions: string;
}

/** Content of a remote file opened in the editor. */
export interface RemoteTextFile {
  content: string;
  /** False: the bytes are not valid UTF-8, so saving the decoded text would damage the file. */
  isUtf8: boolean;
}

export interface LocalFileItem {
  name: string;
  path: string;
  isDirectory: boolean;
  isSymlink?: boolean;
  size: number;
  modifyTime: number;
}

export interface TransferProgressEvent {
  transferId: string;
  transferred: number;
  total: number;
  percent: number;
  currentFile?: string;
  speedBytesPerSec?: number;
  protocol?: 'sftp' | 'scp';
}

export interface SCPTransferOptions {
  host: SSHHost;
  direction: 'upload' | 'download';
  localPath: string;
  remotePath: string;
  transferId: string;
  recursive?: boolean;
  preserveTimes?: boolean;
  forceSCPProtocol?: boolean;
}

/** Where a transfer really ends up. */
export interface SCPTarget {
  /** Target path to transfer to: the file itself, or the folder that receives the contents of a folder. */
  path: string;
  directory: string;
  /** Files and folders in `directory` that the transfer would replace or add to. */
  existingNames: string[];
  /** The server cannot be asked what is there, as with many network devices. */
  isUnchecked: boolean;
  /** What to transfer with. False although SCP is wanted if the server has no shell to run it. */
  forceSCPProtocol: boolean;
}

export interface SCPTransferResult {
  success: boolean;
  protocol: 'scp' | 'sftp';
  filesTransferred: number;
  bytesTransferred: number;
  durationMs: number;
  /** Folder downloads: entries that had to be left out. */
  skipped?: string[];
}

export interface SCPJob {
  id: string;
  direction: 'upload' | 'download';
  hostId: string;
  localPath: string;
  remotePath: string;
  recursive?: boolean;
  preserveTimes?: boolean;
  compression?: boolean;
  legacyProtocol?: boolean;
  status?: 'idle' | 'running' | 'completed' | 'error' | 'cancelled';
  progress?: number;
  bytesTransferred?: number;
  totalBytes?: number;
  speedBytesPerSec?: number;
  currentFile?: string;
  protocol?: 'scp' | 'sftp';
  error?: string;
  startedAt?: number;
  completedAt?: number;
}

export type TerminalCursorStyle = 'block' | 'underline' | 'bar';
export type TerminalRightClickMode = 'paste' | 'menu';

export interface TerminalSettings {
  fontSize: number;
  fontFamily: string;
  lineHeight: number;
  cursorStyle: TerminalCursorStyle;
  cursorBlink: boolean;
  scrollback: number;
  copyOnSelect: boolean;
  rightClickMode: TerminalRightClickMode;
  confirmMultilinePaste: boolean;
  openLinksWithCmdClick: boolean;
  /** Write every session's output to a log file. */
  sessionLogging: boolean;
  /** Log directory; empty = ~/Documents/Wayterm Logs. */
  sessionLogDirectory: string;
  /** Reopen the tabs of the last run on startup. */
  restoreSessions: boolean;
  /** Reconnect SSH sessions automatically after an unexpected disconnect. */
  autoReconnect: boolean;
  /** Also restore the terminal contents (scrollback) of restored tabs. */
  restoreScrollback: boolean;
  /** Inject shell integration (OSC 7/133) into local zsh/bash/fish sessions. */
  shellIntegration: boolean;
  /** Show titles set by the shell (OSC 0/2) in tabs that were not renamed manually. */
  useServerTitle: boolean;
  /** Let programs write to the clipboard via OSC 52 (reading is never allowed). */
  allowOsc52: boolean;
  /** Notify when a command running at least `longCommandSeconds` ends in a background tab or unfocused window. */
  notifyLongCommands: boolean;
  longCommandSeconds: number;
  /** Show CPU and memory of the server in the status bar, which needs a connection of its own. */
  showServerLoad: boolean;
}

export interface CommandSnippet {
  id: string;
  title: string;
  command: string;
  category?: string;
  sendEnter: boolean;
}
