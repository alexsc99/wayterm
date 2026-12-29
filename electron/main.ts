import {
  app, BrowserWindow, ipcMain, dialog, shell, Menu, screen, clipboard, nativeTheme, powerMonitor,
  type BrowserWindowConstructorOptions,
} from 'electron';
import path from 'path';
import fs from 'fs';
import { LoginChange, LoginReply } from '../src/types';
import { LOGIN_CANCELLED } from '../src/utils/credentials';
import { SshLinks } from './services/SshLinks';
import { LoginDialogs } from './services/LoginDialogs';
import { TunnelService } from './services/TunnelService';
import { stopProxyCommands } from './services/proxyCommand';
import { SSHService } from './services/SSHService';
import { SFTPService } from './services/SFTPService';
import { KeyService } from './services/KeyService';
import { HostStore } from './services/HostStore';
import { LocalFileService } from './services/LocalFileService';
import { LocalTerminalService } from './services/LocalTerminalService';
import { sessionLog, DEFAULT_LOG_DIRECTORY } from './services/SessionLogService';
import { SerialService } from './services/SerialService';
import { HostKeyVerifier } from './services/HostKeyVerifier';
import { ScrollbackStore } from './services/ScrollbackStore';
import { RemoteCommands } from './services/RemoteCommands';
import { ServerMonitor } from './services/ServerMonitor';
import { LocalLoad } from './services/LocalLoad';
import { BackupService } from './services/BackupService';
import { DragOutService } from './services/DragOutService';
import { deployKey } from './services/KeyDeployment';
import { applyWindowAppearance, parseWindowAppearance } from './windowAppearance';
import { TerminalWindows } from './terminalWindows';

// The app was called "putty-plus" before the rename to Wayterm. Electron derives the user-data folder,
// the log folder and the Keychain entry that protects stored passwords ("<name> Safe Storage") from this
// name, so it stays pinned: renaming it would hide all saved hosts and make encrypted passwords unreadable.
// What users see (Dock, menu, window title) comes from productName / the strings below.
const APP_DISPLAY_NAME = 'Wayterm';
app?.setName('putty-plus');

const IS_WINDOWS = process.platform === 'win32';
/** Height of the header (App.tsx), which has the window buttons of Windows in it. */
const HEADER_HEIGHT = 40;
// The same as `appId` in package.json. Without it Windows shows no notifications.
if (IS_WINDOWS) app?.setAppUserModelId('com.wayterm.app');

/** Title bar and transparency of every window. */
const WINDOW_FRAME: BrowserWindowConstructorOptions = {
  backgroundColor: '#09090b',
  ...(IS_WINDOWS
    ? { titleBarStyle: 'hidden', titleBarOverlay: { color: '#09090b', symbolColor: '#a1a1aa', height: HEADER_HEIGHT - 1 } }
    // Centred in the header (App.tsx), where they are while the sidebar is collapsed.
    : {
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 12, y: 13 },
      // Only a window made like this can be seen through later. Until then its background is opaque.
      transparent: true,
      // The blur stays while another app is in front.
      visualEffectState: 'active',
    }),
};

let win: BrowserWindow | null = null;
let isQuitting = false;
let hostStore: HostStore;
let sshLinks: SshLinks;
let loginDialogs: LoginDialogs;
let tunnelService: TunnelService;
let sshService: SSHService;
let sftpService: SFTPService;
let localTerminalService: LocalTerminalService;
let serialService: SerialService;
let scrollbackStore: ScrollbackStore;
let remoteCommands: RemoteCommands;
let serverMonitor: ServerMonitor;
let localLoad: LocalLoad;
let backupService: BackupService;
let dragOutService: DragOutService;
const terminalWindows = new TerminalWindows({
  frame: WINDOW_FRAME,
  workAreaAt: (point) => screen.getDisplayNearestPoint(point).workArea,
  applyAppearance: (window, appearance) => applyWindowAppearance(window, appearance, IS_WINDOWS, HEADER_HEIGHT),
  onOpened: (window) => {
    if (IS_WINDOWS) handleWindowsKeys(window);
  },
  onClosing: (id) => sendToWindow('terminalWindow:closing', id),
});
/** Commands on servers that the user can cancel, by `runId`. */
const runningCommands = new Map<string, AbortController>();

/** Returns false if there is no window that could show it. */
function sendToWindow(channel: string, data?: unknown): boolean {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return false;
  win.webContents.send(channel, data);
  return true;
}

/** Tunnels go on without a window. Then the Dock icon is the only place that shows them. */
function updateDock(): void {
  const tunnels = tunnelService.list();
  app.dock?.setMenu(Menu.buildFromTemplate(tunnels.map(({ hostId, label }) => ({
    // A single & would be left out.
    label: `Tunnel zu „${label.replaceAll('&', '&&')}“ stoppen`,
    click: () => tunnelService.stop(hostId),
  }))));
  app.dock?.setBadge(win || tunnels.length === 0 ? '' : String(tunnels.length));
}

/** The user is leaving. Whoever comes back has to log in again, except for what is still running. */
function endUnusedConnections(): void {
  sftpService.closeIdle();
  remoteCommands.closeIdle();
  sshLinks.endUnused();
}

function resolvePreloadPath(): string {
  const candidates = [
    path.join(__dirname, 'preload.js'),
    path.join(__dirname, 'preload.mjs'),
    path.join(__dirname, 'preload.cjs')
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return path.join(__dirname, 'preload.js');
}

/** Reloading ends every terminal session, and ⌘R is easily hit instead of ⌃R (history search). */
async function reloadWindow(ignoreCache: boolean): Promise<void> {
  const target = win;
  if (!target || target.isDestroyed()) return;
  const count = localTerminalService.sessionCount + sshService.sessionCount + serialService.sessionCount;
  if (count > 0) {
    const { response } = await dialog.showMessageBox(target, {
      type: 'warning',
      message: 'Fenster neu laden?',
      detail: `${count === 1 ? 'Die offene Terminal-Sitzung wird' : `Alle ${count} offenen Terminal-Sitzungen werden`} dabei getrennt, laufende Befehle brechen ab.`,
      buttons: ['Abbrechen', 'Neu laden'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    if (response !== 1 || target.isDestroyed()) return;
  }
  if (ignoreCache) target.webContents.reloadIgnoringCache();
  else target.webContents.reload();
}

/** The terminals in windows of their own end with the main window, which is easily taken for just one of them. */
async function confirmClose(target: BrowserWindow): Promise<boolean> {
  const count = terminalWindows.size;
  const { response } = await dialog.showMessageBox(target, {
    type: 'warning',
    message: 'Hauptfenster schließen?',
    detail: `${count === 1 ? 'Das Terminal im eigenen Fenster wird' : `Die ${count} Terminals in eigenen Fenstern werden`} dabei beendet, laufende Befehle brechen ab.`,
    buttons: ['Abbrechen', 'Schließen'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  return response === 1;
}

/** Windows needs no menu bar to copy and paste in text fields, and its shortcuts would get in the way of the shell. */
function handleWindowsKeys(target: BrowserWindow): void {
  target.webContents.on('before-input-event', (event, { type, key, control, shift, alt }) => {
    if (type !== 'keyDown') return;
    // The terminal would send it to the shell.
    if (alt && key === 'F4' && !control && !shift) {
      event.preventDefault();
      target.close();
      return;
    }
    if (alt) return;
    const withShift = control && shift ? key.toUpperCase() : '';
    if (key === 'F11' && !control && !shift) target.setFullScreen(!target.isFullScreen());
    else if (withShift === 'R') void reloadWindow(false);
    else if (withShift === 'I') target.webContents.toggleDevTools();
    else return;
    event.preventDefault();
  });
}

function createMenu() {
  if (IS_WINDOWS) return Menu.setApplicationMenu(null);
  const isMac = process.platform === 'darwin';
  const template: any[] = [
    ...(isMac
      ? [
          {
            label: APP_DISPLAY_NAME,
            submenu: [
              { role: 'about' },
              { type: 'separator' },
              { role: 'services' },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit' }
            ]
          }
        ]
      : []),
    {
      label: 'Bearbeiten',
      submenu: [
        { role: 'undo', label: 'Widerrufen' },
        { role: 'redo', label: 'Wiederholen' },
        { type: 'separator' },
        { role: 'cut', label: 'Ausschneiden' },
        { role: 'copy', label: 'Kopieren' },
        { role: 'paste', label: 'Einfügen' },
        { role: 'selectAll', label: 'Alles auswählen' }
      ]
    },
    {
      label: 'Ansicht',
      submenu: [
        { label: 'Neu laden', accelerator: 'CmdOrCtrl+R', click: () => void reloadWindow(false) },
        { label: 'Vollständig neu laden', accelerator: 'Shift+CmdOrCtrl+R', click: () => void reloadWindow(true) },
        { role: 'toggleDevTools', label: 'Entwicklertools ein/ausblenden' },
        { type: 'separator' },
        { role: 'resetZoom', label: 'Normalgröße' },
        { role: 'zoomIn', label: 'Vergrößern' },
        { role: 'zoomOut', label: 'Verkleinern' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: 'Vollbildmodus' }
      ]
    },
    {
      label: 'Fenster',
      submenu: [
        { role: 'minimize', label: 'Minimieren' },
        { role: 'zoom', label: 'Zoomen' },
        ...(isMac
          ? [
              { type: 'separator' },
              { role: 'front', label: 'Alle nach vorne bringen' }
            ]
          : [{ role: 'close', label: 'Schließen' }])
      ]
    }
  ];

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}
interface WindowBounds {
  width: number;
  height: number;
  x?: number;
  y?: number;
}

let saveStateTimeout: NodeJS.Timeout | null = null;

function loadWindowState(): WindowBounds {
  const defaultBounds: WindowBounds = { width: 1280, height: 840 };
  try {
    const stateFile = path.join(app.getPath('userData'), 'window-state.json');
    if (!fs.existsSync(stateFile)) {
      return defaultBounds;
    }
    const raw = fs.readFileSync(stateFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      return defaultBounds;
    }

    const width = typeof parsed.width === 'number' && parsed.width >= 960 ? parsed.width : defaultBounds.width;
    const height = typeof parsed.height === 'number' && parsed.height >= 600 ? parsed.height : defaultBounds.height;

    if (typeof parsed.x === 'number' && typeof parsed.y === 'number') {
      const savedBounds = { x: parsed.x, y: parsed.y, width, height };
      const display = screen.getDisplayMatching(savedBounds);

      // Validate that the window is positioned within visible screen space
      const isVisible =
        savedBounds.x + 100 > display.bounds.x &&
        savedBounds.x < display.bounds.x + display.bounds.width - 100 &&
        savedBounds.y >= display.bounds.y &&
        savedBounds.y < display.bounds.y + display.bounds.height - 50;

      if (isVisible) {
        return { width, height, x: parsed.x, y: parsed.y };
      }
    }

    return { width, height };
  } catch (err) {
    console.error('Failed to load window state:', err);
    return defaultBounds;
  }
}

function flushWindowState(targetWin: BrowserWindow | null) {
  clearTimeout(saveStateTimeout!);
  saveStateTimeout = null;
  if (!targetWin || targetWin.isDestroyed()) return;
  try {
    if (!targetWin.isMinimized()) {
      const bounds = targetWin.getBounds();
      const stateFile = path.join(app.getPath('userData'), 'window-state.json');
      fs.writeFileSync(stateFile, JSON.stringify(bounds, null, 2), 'utf8');
    }
  } catch (err) {
    console.error('Failed to save window state:', err);
  }
}

function saveWindowState(targetWin: BrowserWindow) {
  clearTimeout(saveStateTimeout!);
  saveStateTimeout = setTimeout(() => {
    flushWindowState(targetWin);
  }, 300);
}

const RENDERER_CRASH_LIMIT = 3;
const RENDERER_CRASH_WINDOW_MS = 60_000;
const rendererCrashTimes: number[] = [];
const MAX_LOG_BYTES = 1024 * 1024;

// Errors are logged instead of crashing or showing Electron's default error dialog;
// ssh2/serialport can emit stray errors after a session has already been cleaned up.
function logMainError(scope: string, error: unknown): void {
  const detail = error instanceof Error ? error.stack || error.message : String(error);
  console.error(`[${scope}]`, detail);
  try {
    const logFile = path.join(app.getPath('logs'), 'main.log');
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > MAX_LOG_BYTES) {
      fs.renameSync(logFile, `${logFile}.1`);
    }
    fs.appendFileSync(logFile, `${new Date().toISOString()} [${scope}] ${detail}\n`, 'utf8');
  } catch {
    // Logging must never throw
  }
}

function createWindow() {
  const preloadPath = resolvePreloadPath();
  const savedState = loadWindowState();

  win = new BrowserWindow({
    title: APP_DISPLAY_NAME,
    show: false,
    width: savedState.width,
    height: savedState.height,
    ...(typeof savedState.x === 'number' && typeof savedState.y === 'number'
      ? { x: savedState.x, y: savedState.y }
      : {}),
    minWidth: 960,
    minHeight: 600,
    ...WINDOW_FRAME,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      // Flow control waits for xterm to acknowledge output; throttled timers in a
      // hidden/minimized window would otherwise stall running remote commands.
      backgroundThrottling: false,
    },
  });

  win.once('ready-to-show', () => {
    win?.show();
  });

  win.on('resize', () => {
    if (win) saveWindowState(win);
  });

  win.on('move', () => {
    if (win) saveWindowState(win);
  });

  if (IS_WINDOWS) handleWindowsKeys(win);

  const webContents = win.webContents;
  terminalWindows.allowIn(win);

  // Reload or navigation discards all renderer state; shells and connections would be orphaned.
  webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) {
      terminalWindows.closeAll();
      teardownTerminalSessions();
    }
  });

  webContents.on('render-process-gone', (_event, details) => {
    logMainError('render-process-gone', `${details.reason} (exitCode ${details.exitCode})`);
    if (details.reason === 'clean-exit') return;
    terminalWindows.closeAll();
    teardownTerminalSessions();
    const target = win;
    if (!target || target.isDestroyed()) return;

    const now = Date.now();
    while (rendererCrashTimes.length > 0 && now - rendererCrashTimes[0] > RENDERER_CRASH_WINDOW_MS) {
      rendererCrashTimes.shift();
    }
    rendererCrashTimes.push(now);
    if (rendererCrashTimes.length < RENDERER_CRASH_LIMIT) {
      // A synchronous reload inside this event produced a second gone event; defer it.
      setTimeout(() => {
        if (!target.isDestroyed()) target.reload();
      }, 250);
      return;
    }

    void dialog
      .showMessageBox(target, {
        type: 'error',
        message: `Die Oberfläche von ${APP_DISPLAY_NAME} ist wiederholt abgestürzt.`,
        detail: `Grund: ${details.reason}. Details stehen in ${path.join(app.getPath('logs'), 'main.log')}.`,
        buttons: ['Neu laden', 'Beenden'],
        defaultId: 0,
        cancelId: 1,
      })
      .then(({ response }) => {
        if (response === 0 && !target.isDestroyed()) {
          rendererCrashTimes.length = 0;
          target.reload();
        } else {
          app.quit();
        }
      });
  });

  if (process.env.VITE_DEV_SERVER_URL) {
    win.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    win.loadFile(path.join(__dirname, '../dist/index.html'));
  }

  let isCloseConfirmed = false;
  win.on('close', (event) => {
    flushWindowState(win);
    if (isQuitting || isCloseConfirmed || terminalWindows.size === 0) return;
    event.preventDefault();
    const target = win;
    if (!target) return;
    // An installer that updates the app does not wait for the answer but ends it.
    sendToWindow('window:saveSessions');
    void confirmClose(target).then((isConfirmed) => {
      if (!isConfirmed || target.isDestroyed()) return;
      isCloseConfirmed = true;
      target.close();
    });
  });

  win.on('closed', () => {
    terminalWindows.closeAll();
    teardownTerminalSessions();
    win = null;
    endUnusedConnections();
    updateDock();
  });
  updateDock();
}

/** Runs something that `command:cancel` can end. */
async function cancellable<T>(runId: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  runningCommands.set(runId, controller);
  try {
    return await run(controller.signal);
  } finally {
    if (runningCommands.get(runId) === controller) runningCommands.delete(runId);
  }
}

/** Enough for a whole access token. */
const MAX_LOGIN_ANSWER_LENGTH = 16_384;

function isLoginReply(reply: unknown): reply is LoginReply {
  const { kind, answers } = (reply ?? {}) as { kind?: unknown; answers?: unknown };
  if (kind !== 'answers') return kind === 'cancel' || kind === 'retry' || kind === 'changePassword';
  return Array.isArray(answers) && answers.every((answer) => typeof answer === 'string' && answer.length <= MAX_LOGIN_ANSWER_LENGTH);
}

/** Tunnels of the hosts that use it take over the changed login, those that wait try it at once. */
function loginSaved<T extends LoginChange & { affected: string[] }>({ affected, ...change }: T): Omit<T, 'affected'> {
  for (const id of affected) tunnelService.hostSaved(id);
  return change;
}

function registerIpcHandlers() {
  // Hosts
  ipcMain.handle('hosts:get', () => hostStore.getHosts());
  ipcMain.handle('hosts:migrate', (_, hosts) => hostStore.migrateHosts(hosts));
  ipcMain.handle('hosts:save', (_, host) => {
    const hosts = hostStore.saveHost(host);
    tunnelService.hostSaved(host.id);
    return hosts;
  });
  ipcMain.handle('hosts:saveMany', (_, changed) => {
    const hosts = hostStore.saveHosts(changed);
    for (const { id } of changed) tunnelService.hostSaved(id);
    return hosts;
  });
  ipcMain.handle('hosts:delete', (_, id) => {
    const hosts = hostStore.deleteHost(id);
    tunnelService.stop(id);
    sftpService.closeIdle(id);
    remoteCommands.closeIdle(id);
    sshLinks.endUnused();
    return hosts;
  });
  ipcMain.handle('hosts:importSshConfig', () => hostStore.getSSHConfigHosts());

  // Logins that several hosts share
  ipcMain.handle('logins:get', () => hostStore.getLogins());
  ipcMain.handle('logins:save', (_, edit) => loginSaved(hostStore.saveLogin(edit)));
  ipcMain.handle('logins:saveSecret', (_, { typedAt, ...secret }) => {
    const { username, authType, secret: password } = secret;
    const isProven = authType !== 'password' || sshLinks.isPasswordProven({ username, password }, typedAt);
    return isProven ? loginSaved(hostStore.saveLoginSecret(secret)) : { logins: hostStore.getLogins(), hosts: hostStore.getHosts(), isUnproven: true };
  });
  ipcMain.handle('logins:isWrong', (_, id) => {
    const login = hostStore.getLoginsWithSecrets().find((other) => other.id === id);
    return login?.authType === 'password' && sshLinks.isWrongPassword({ username: login.username, password: login.secret });
  });
  // The hosts go on with the same data, so no connection has to know.
  ipcMain.handle('logins:delete', (_, id) => hostStore.deleteLogin(id));
  ipcMain.handle('logins:losses', (_, { loginId, hostIds }) => hostStore.assignmentLosses(loginId, hostIds));

  // Backup of hosts and settings
  ipcMain.handle('backup:export', (event, options) => {
    const targetWin = BrowserWindow.fromWebContents(event.sender) || win;
    if (!targetWin) throw new Error('Hauptfenster nicht verfügbar');
    return backupService.export(options, targetWin);
  });
  ipcMain.handle('backup:open', (event) => {
    const targetWin = BrowserWindow.fromWebContents(event.sender) || win;
    if (!targetWin) throw new Error('Hauptfenster nicht verfügbar');
    return backupService.open(targetWin);
  });
  ipcMain.handle('backup:apply', (_, options) => {
    const result = backupService.apply(options);
    for (const id of result.savedIds) tunnelService.hostSaved(id);
    return result;
  });

  // Keys from ~/.ssh
  ipcMain.handle('keys:list', () => KeyService.listKeys());
  ipcMain.handle('keys:generate', (_, options) => KeyService.generateKey(options));
  ipcMain.handle('keys:delete', (_, path) => KeyService.deleteKey(path));
  ipcMain.handle('keys:openInFinder', (_, filePath) => {
    if (!filePath) void shell.openPath(KeyService.getSshDirPath());
    else if (fs.existsSync(filePath)) shell.showItemInFolder(filePath);
    else return false;
    return true;
  });

  // Whoever has closed the dialog of the key must not be asked for a code any more.
  ipcMain.handle('keys:deploy', (_, { host, publicKey, runId }) =>
    cancellable(runId, (signal) => deployKey(remoteCommands, host, publicKey, signal)));

  // Servers without a terminal
  ipcMain.handle('ssh:loginProof', (_, host) => ({ count: sshLinks.countLogins(host), isConnected: remoteCommands.isConnected(host) }));
  ipcMain.handle('ssh:testLogin', (_, { host, runId }) => cancellable(runId, (signal) => remoteCommands.testLogin(host, { signal })));
  ipcMain.handle('command:run', (_, { host, request: { runId, command, timeoutMs, isOneOfMany } }) =>
    cancellable(runId, (signal) => remoteCommands.run(host, command, { signal, timeoutMs, isOneOfMany: isOneOfMany === true })));
  ipcMain.on('command:cancel', (_, runId) => runningCommands.get(runId)?.abort(new Error(LOGIN_CANCELLED)));
  ipcMain.handle('monitor:load', (_, host) => serverMonitor.load(host));
  ipcMain.handle('monitor:status', (_, { host, options }) => serverMonitor.status(host, {
    automatic: options?.automatic === true,
    neededUserBefore: options?.neededUserBefore === true,
    loginTimeoutMs: typeof options?.loginTimeoutMs === 'number' ? options.loginTimeoutMs : undefined,
  }));
  ipcMain.handle('monitor:containers', (_, { host, options }) => serverMonitor.containers(host, { automatic: options?.automatic === true }));
  ipcMain.handle('monitor:containerLogs', (_, { host, engine, containerId, lines }) => serverMonitor.containerLogs(host, engine, containerId, lines));
  ipcMain.handle('monitor:containerAction', (_, { host, engine, containerId, action }) => serverMonitor.containerAction(host, engine, containerId, action));

  // Local Terminal (PTY)
  ipcMain.handle('pty:connect', (event, { sessionId, cols, rows, options }) => {
    return localTerminalService.spawn(sessionId, cols, rows, event.sender, {
      shellIntegration: options?.shellIntegration === true,
      cwd: typeof options?.cwd === 'string' ? options.cwd : undefined,
    });
  });
  ipcMain.on('pty:write', (_, { sessionId, data }) => {
    localTerminalService.write(sessionId, data);
  });
  ipcMain.on('pty:resize', (_, { sessionId, cols, rows }) => {
    localTerminalService.resize(sessionId, cols, rows);
  });
  ipcMain.handle('pty:disconnect', (_, { sessionId }) => {
    localTerminalService.kill(sessionId);
  });

  // SSH Terminal
  ipcMain.handle('ssh:connect', async (event, { sessionId, host, cols, rows, options }) => {
    const targetWin = BrowserWindow.fromWebContents(event.sender) || win;
    if (!targetWin) throw new Error('Hauptfenster nicht verfügbar');
    const automatic = options?.automatic === true;
    const { link, ...result } = await sshService.connect(sessionId, host, cols, rows, targetWin, {
      cwd: typeof options?.cwd === 'string' ? options.cwd : undefined,
      automatic,
      neededUserBefore: options?.neededUserBefore === true,
      isOneOfMany: options?.isOneOfMany === true,
    });
    const tunnelNotice = tunnelService.startWithTerminal(host, link, automatic);
    return { ...result, notice: [result.notice, tunnelNotice].filter(Boolean).join(' ') || undefined };
  });
  ipcMain.on('ssh:write', (_, { sessionId, data }) => {
    sshService.write(sessionId, data);
  });
  ipcMain.on('ssh:resize', (_, { sessionId, cols, rows }) => {
    sshService.resize(sessionId, cols, rows);
  });
  ipcMain.handle('ssh:disconnect', (_, { sessionId }) => {
    sshService.disconnect(sessionId);
  });
  ipcMain.on('login:answer', (_, { id, step, reply }) => {
    if (typeof id !== 'number' || typeof step !== 'number' || !isLoginReply(reply)) return;
    loginDialogs.answer(id, step, reply);
  });

  // Port forwards
  ipcMain.handle('tunnels:list', () => tunnelService.list());
  ipcMain.handle('tunnels:start', (_, host) => tunnelService.start(host));
  ipcMain.handle('tunnels:stop', (_, hostId) => tunnelService.stop(hostId));

  // Serial Terminal
  ipcMain.handle('serial:list', () => serialService.listPorts());
  ipcMain.handle('serial:connect', async (event, { sessionId, config }) => {
    return await serialService.connect(sessionId, config, event.sender);
  });
  ipcMain.on('serial:write', (_, { sessionId, data }) => {
    serialService.write(sessionId, data);
  });
  ipcMain.handle('serial:disconnect', (_, { sessionId }) => {
    serialService.disconnect(sessionId);
  });

  // Flow control acknowledgements; session IDs are unique across all terminal types.
  ipcMain.on('terminal:ack', (_, { sessionId, amount }) => {
    if (typeof sessionId !== 'string' || typeof amount !== 'number' || !(amount > 0)) return;
    localTerminalService.ack(sessionId, amount);
    sshService.ack(sessionId, amount);
    serialService.ack(sessionId, amount);
  });

  // Session logging configuration (pushed by the renderer from the terminal settings)
  ipcMain.on('sessionlog:configure', (_, config) => {
    sessionLog.configure({ enabled: config?.enabled === true, directory: String(config?.directory ?? '') });
  });
  ipcMain.handle('sessionlog:defaultDirectory', () => DEFAULT_LOG_DIRECTORY);
  // SFTP
  ipcMain.handle('sftp:list', async (_, { host, remotePath, options }) => {
    return await sftpService.listDirectory(host, remotePath, { automatic: options?.automatic === true, requestId: options?.requestId });
  });
  ipcMain.handle('sftp:resolvePath', async (_, { host, remotePath, requestId }) => {
    return await sftpService.resolveDirectoryPath(host, remotePath, requestId);
  });
  ipcMain.handle('sftp:findExisting', async (_, { host, directory, names }) => {
    return await sftpService.findExistingNames(host, directory, names);
  });
  ipcMain.handle('sftp:upload', async (event, { host, localPath, remotePath, transferId }) => {
    const targetWin = BrowserWindow.fromWebContents(event.sender) || win;
    if (!targetWin) throw new Error('Hauptfenster nicht verfügbar');
    return await sftpService.uploadFile(host, localPath, remotePath, transferId, targetWin);
  });
  ipcMain.handle('sftp:download', async (event, { host, remotePath, localPath, transferId }) => {
    const targetWin = BrowserWindow.fromWebContents(event.sender) || win;
    if (!targetWin) throw new Error('Hauptfenster nicht verfügbar');
    return await sftpService.downloadFile(host, remotePath, localPath, transferId, targetWin);
  });
  ipcMain.handle('sftp:mkdir', async (_, { host, remotePath }) => {
    return await sftpService.createDirectory(host, remotePath);
  });
  ipcMain.handle('sftp:deleteFile', async (_, { host, remotePath }) => {
    return await sftpService.deleteFile(host, remotePath);
  });
  ipcMain.handle('sftp:deleteDir', async (_, { host, remotePath }) => {
    return await sftpService.deleteDirectory(host, remotePath);
  });
  ipcMain.handle('sftp:chmod', async (_, { host, remotePaths, mode, recursive }) => {
    return await sftpService.changeMode(host, remotePaths, mode, recursive === true);
  });
  ipcMain.handle('sftp:rename', async (_, { host, oldPath, newPath }) => {
    return await sftpService.renameFile(host, oldPath, newPath);
  });
  ipcMain.handle('sftp:readFile', async (_, { host, remotePath }) => {
    return await sftpService.readRemoteFile(host, remotePath);
  });
  ipcMain.handle('sftp:writeFile', async (_, { host, remotePath, content }) => {
    return await sftpService.writeRemoteFile(host, remotePath, content);
  });
  ipcMain.handle('sftp:protocolMode', async (_, { host }) => {
    return sftpService.getHostProtocolMode(host);
  });
  ipcMain.handle('scp:resolveTarget', async (_, options) => {
    return await sftpService.resolveSCPTarget(options);
  });
  ipcMain.handle('scp:execute', async (event, options) => {
    const targetWin = BrowserWindow.fromWebContents(event.sender) || win;
    if (!targetWin) throw new Error('Hauptfenster nicht verfügbar');
    return await sftpService.executeSCPTransfer(options, targetWin);
  });
  ipcMain.handle('transfer:cancel', async (_, { transferId }) => {
    return sftpService.cancelTransfer(transferId);
  });

  // Local Files
  ipcMain.handle('local:home', () => LocalFileService.getHomePath());
  ipcMain.handle('local:list', (_, dirPath) => LocalFileService.listDirectory(dirPath));
  ipcMain.handle('local:findExisting', (_, { directory, names }) =>
    names.filter((name: string) => LocalFileService.exists(path.join(directory, name))));

  ipcMain.on('drag:start', (event, paths) => {
    try {
      dragOutService.start(paths, event.sender);
    } catch (error) {
      event.sender.send('drag:failed', (error as Error).message);
    }
  });
  ipcMain.handle('drag:prepare', (event, { host, remotePaths, transferId }) =>
    dragOutService.prepare(host, remotePaths, transferId, event.sender));

  // System Info
  ipcMain.handle('system:load', () => localLoad.read());
  ipcMain.handle('system:info', () => ({
    platform: process.platform,
    arch: process.arch,
  }));
  ipcMain.on('window:focus', (event) => {
    const target = BrowserWindow.fromWebContents(event.sender);
    if (!target) return;
    if (target.isMinimized()) target.restore();
    target.show();
    target.focus();
  });
  // Windows with a single terminal, which the renderer opens itself.
  ipcMain.on('terminalWindow:focus', (_, id: unknown) => terminalWindows.focus(id));
  ipcMain.on('terminalWindow:close', (_, id: unknown) => terminalWindows.close(id));
  // Scrollback of open tabs: written synchronously from beforeunload, consumed once on restore.
  ipcMain.on('scrollback:replaceAll', (event, snapshots: unknown) => {
    try {
      scrollbackStore.replaceAll(snapshots);
      event.returnValue = true;
    } catch (err) {
      logMainError('scrollback:replaceAll', err instanceof Error ? err.message : String(err));
      event.returnValue = false;
    }
  });
  ipcMain.handle('scrollback:take', (_, id: unknown) => scrollbackStore.take(id));
  // Native window chrome follows the renderer's app theme (traffic lights, resize background).
  ipcMain.on('window:setAppearance', (event, raw: unknown) => {
    const appearance = parseWindowAppearance(raw);
    if (!appearance) return;
    nativeTheme.themeSource = appearance.mode;
    const target = BrowserWindow.fromWebContents(event.sender);
    if (target) applyWindowAppearance(target, appearance, IS_WINDOWS, HEADER_HEIGHT);
    terminalWindows.setAppearance(appearance);
  });
  // File Picker Dialogs. Since Electron 43 macOS no longer remembers the last folder and
  // dialogs without defaultPath open in Downloads, so the last used folder is tracked here.
  let lastDialogDirectory = app.getPath('home');
  ipcMain.handle('dialog:openFile', async (event, options) => {
    const targetWin = BrowserWindow.fromWebContents(event.sender) || win;
    if (!targetWin) return null;
    const res = await dialog.showOpenDialog(targetWin, {
      properties: ['openFile'],
      defaultPath: lastDialogDirectory,
      ...options,
    });
    if (res.canceled) return null;
    lastDialogDirectory = path.dirname(res.filePaths[0]);
    return res.filePaths[0];
  });
  ipcMain.handle('dialog:openDirectory', async (event, options) => {
    const targetWin = BrowserWindow.fromWebContents(event.sender) || win;
    if (!targetWin) return null;
    const res = await dialog.showOpenDialog(targetWin, {
      properties: ['openDirectory'],
      defaultPath: lastDialogDirectory,
      ...options,
    });
    if (res.canceled) return null;
    lastDialogDirectory = res.filePaths[0];
    return res.filePaths[0];
  });

  // Clipboard (PuTTY Copy-on-Select & Right-Click Paste)
  ipcMain.handle('clipboard:read', () => clipboard.readText());
  // clipboard.writeText returns a Promise since Electron 44
  ipcMain.handle('clipboard:write', async (_, text: string) => {
    if (typeof text === 'string') {
      await clipboard.writeText(text);
    }
  });

  // Save Text File (e.g. Terminal Log Export)
  ipcMain.handle(
    'dialog:saveTextFile',
    async (event, options: { defaultName: string; content: string; title?: string }) => {
      const targetWin = terminalWindows.focused() || BrowserWindow.fromWebContents(event.sender) || win;
      if (!targetWin) return { saved: false };
      const res = await dialog.showSaveDialog(targetWin, {
        title: options?.title || 'Terminal-Verlauf speichern',
        defaultPath: path.join(lastDialogDirectory, options?.defaultName || 'terminal.log'),
        filters: [
          { name: 'Log-Dateien', extensions: ['log', 'txt'] },
          { name: 'Alle Dateien', extensions: ['*'] },
        ],
      });
      if (res.canceled || !res.filePath) {
        return { saved: false };
      }
      await fs.promises.writeFile(res.filePath, options?.content ?? '', 'utf8');
      lastDialogDirectory = path.dirname(res.filePath);
      return { saved: true, filePath: res.filePath };
    }
  );

  // Open External URL safely (only http/https)
  ipcMain.handle('shell:openExternal', async (_, url: string) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return false;
      }
      await shell.openExternal(parsed.toString());
      return true;
    } catch {
      return false;
    }
  });
}

// Apple Silicon & GPU Performance Flags
if (app?.commandLine) {
  app.commandLine.appendSwitch('enable-gpu-rasterization');
  app.commandLine.appendSwitch('enable-zero-copy');
  app.commandLine.appendSwitch('ignore-gpu-blocklist');
}
function teardownTerminalSessions() {
  try {
    localTerminalService?.killAll();
  } catch (err) {
    logMainError('teardown local terminals', err);
  }
  try {
    sshService?.disconnectAll();
    for (const controller of runningCommands.values()) controller.abort(new Error(LOGIN_CANCELLED));
    // Nobody can answer their questions any more.
    sshLinks?.cancelLogins();
  } catch (err) {
    logMainError('teardown ssh', err);
  }
  try {
    serialService?.disconnectAll();
  } catch (err) {
    logMainError('teardown serial', err);
  }
}

function teardownServices() {
  teardownTerminalSessions();
  try {
    sftpService?.closeAll();
  } catch (err) {
    logMainError('teardown sftp', err);
  }
  try {
    remoteCommands?.closeAll();
    dragOutService?.cleanUp();
    tunnelService?.stopAll();
    sshLinks?.closeAll();
    stopProxyCommands();
  } catch (err) {
    logMainError('teardown connections', err);
  }
}
if (app) {
  process.on('uncaughtException', (err) => logMainError('uncaughtException', err));
  process.on('unhandledRejection', (reason) => logMainError('unhandledRejection', reason));
  app.on('child-process-gone', (_event, details) => {
    if (details.reason !== 'clean-exit') {
      logMainError('child-process-gone', `${details.type} ${details.reason} (exitCode ${details.exitCode})`);
    }
  });

  // macOS takes care of that itself. Two at once would overwrite each other's hosts and settings.
  const isFirst = !IS_WINDOWS || app.requestSingleInstanceLock();
  if (!isFirst) app.quit();
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  app.whenReady().then(() => {
    if (!isFirst) return;
    createMenu();
    hostStore = new HostStore();
    const resolveHosts = () => hostStore.getHosts();
    loginDialogs = new LoginDialogs((dialogs) => sendToWindow('login:dialogs', dialogs));
    sshLinks = new SshLinks({
      hostKeyVerifier: new HostKeyVerifier(() => terminalWindows.focused() ?? win),
      resolveHosts,
      dialogs: loginDialogs,
      onLogin: (isReleased) => {
        tunnelService.retryWaiting();
        sendToWindow('login:succeeded', isReleased);
      },
    });
    tunnelService = new TunnelService(sshLinks, resolveHosts, (tunnels) => {
      sendToWindow('tunnels:changed', tunnels);
      updateDock();
    });
    sshService = new SSHService(sshLinks);
    sftpService = new SFTPService(sshLinks);
    localTerminalService = new LocalTerminalService();
    scrollbackStore = new ScrollbackStore(path.join(app.getPath('userData'), 'scrollback'));
    serialService = new SerialService();
    remoteCommands = new RemoteCommands(sshLinks);
    serverMonitor = new ServerMonitor(remoteCommands);
    localLoad = new LocalLoad();
    backupService = new BackupService(hostStore);
    dragOutService = new DragOutService(sftpService);
    registerIpcHandlers();
    createWindow();
    powerMonitor.on('lock-screen', endUnusedConnections);
    powerMonitor.on('suspend', endUnusedConnections);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
    if (process.env.SMOKE_TEST) {
      setTimeout(() => {
        console.log('SMOKE_TEST: Startup and initialization succeeded');
        app.quit();
      }, 1500);
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  app.on('before-quit', () => {
    isQuitting = true;
    terminalWindows.closeAll();
    flushWindowState(win);
    teardownServices();
  });

  app.on('will-quit', () => {
    teardownServices();
  });
}
