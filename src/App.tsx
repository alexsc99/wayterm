import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { flushSync } from 'react-dom';
import { version as appVersion } from '../package.json';
import { LoginChange, LoginEdit, SavedLogin, SSHConnectOptions, SSHHost, SSHKeyFile, SSHSession, SerialConfig, TerminalSessionType, TunnelState } from './types';
import { Navigation, ActiveTab } from './components/Navigation';
import { DashboardPage } from './components/dashboard/DashboardPage';
import { HostManager } from './components/HostManager';
import { KeyManager } from './components/KeyManager';
import { TerminalView, TerminalBridge, SessionConnectionState } from './components/TerminalView';
import { SFTPExplorer } from './components/SFTPExplorer';
import { SCPBuilder } from './components/SCPBuilder';
import { SerialConnectModal } from './components/SerialConnectModal';
import { CommandPalette } from './components/CommandPalette';
import { AppearanceModal } from './components/AppearanceModal';
import { ToastContainer, ToastItem } from './components/Toast';
import { TunnelIndicator } from './components/TunnelIndicator';
import { BackupModal } from './components/BackupModal';
import { LoginsDialog, type LoginsStart } from './components/hosts/LoginsDialog';
import { SavedWorkspaceDialog } from './components/terminal/SavedWorkspaceDialog';
import type { SavedWorkspaceRequest } from './components/terminal/SavedWorkspacesMenu';
import type { ShowToast, Workspace } from './components/terminal/model';
import { HostCommandRunner } from './components/HostCommandRunner';
import { SystemLoadIndicator } from './components/monitor/SystemLoadIndicator';
import { ErrorBoundary } from './components/ErrorBoundary';
import { Search, Activity, Wifi, Terminal, Cable, Laptop, PanelLeft, Palette } from 'lucide-react';
import { loadTerminalSettings } from './utils/terminalSettings';
import { getAppTheme } from './utils/appThemes';
import {
  hostOfTab, hostToRetry, isAuthError, isHostKeyError, isLoginHeldBack, isLoginRejected, isLoginRequired, needsSharedLogin, withCurrentLogin,
} from './utils/credentials';
import { hostName } from './utils/hostGroups';
import { quoteNames } from './utils/hostMarks';
import { assignLogin } from './utils/logins';
import {
  arrangeSessions,
  captureWorkspace,
  createSession,
  describeTab,
  parseSavedTab,
  type SavedTab,
  type SavedWorkspace,
} from './utils/savedWorkspaces';
import { completeProxyCommands, describeImport, selectNewHosts } from './utils/sshConfigImport';
import { TunnelNotices } from './utils/tunnels';
import { useAppearance } from './hooks/useAppearance';
import { useLoginDialogs } from './hooks/useLoginDialogs';
import { useSavedWorkspaces } from './hooks/useSavedWorkspaces';
import { IS_WINDOWS, SYSTEM_WORDS, WINDOW_BUTTONS_WIDTH } from './utils/platform';
import { shortcutKeys, shortcutName } from './utils/shortcuts';
import type { WindowPlacement } from './utils/terminalWindow';

const OPEN_SESSIONS_STORAGE_KEY = 'putty_plus_open_sessions';
const SIDEBAR_COLLAPSED_STORAGE_KEY = 'putty_plus_sidebar_collapsed';
const AUTO_RECONNECT_DELAYS_S = [2, 4, 8, 16, 30];
const AUTO_RECONNECT_MAX_ATTEMPTS = 10;

/** Tab list entry in localStorage. */
interface PersistedSession extends SavedTab {
  neededUser?: boolean;
  /** Id under which the tab's scrollback snapshot was stored on quit. */
  snapshotId?: string;
}

interface PersistedSessionList {
  sessions: PersistedSession[];
  activeIndex: number;
}

/** Long enough to stay unique for all the tabs that are opened in the same moment. */
const newId = (prefix: string) => `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

const newSessionId = (type: TerminalSessionType) => newId(type === 'ssh' ? 'term' : type);

const persistOpenSessions = (sessions: SSHSession[], activeSessionId: string | null) => {
  try {
    if (!loadTerminalSettings().restoreSessions) {
      localStorage.removeItem(OPEN_SESSIONS_STORAGE_KEY);
      return;
    }
    const list: PersistedSessionList = {
      sessions: sessions.map((session) => ({
        ...describeTab(session),
        neededUser: session.neededUser || undefined,
        snapshotId: session.id,
      })),
      activeIndex: sessions.findIndex((session) => session.id === activeSessionId),
    };
    localStorage.setItem(OPEN_SESSIONS_STORAGE_KEY, JSON.stringify(list));
  } catch {
    // Ignore storage quota errors
  }
};

/** Invalid entries become null so indices stay aligned with activeIndex. */
const readPersistedSessions = (): { sessions: (PersistedSession | null)[]; activeIndex: number } | null => {
  try {
    const raw = localStorage.getItem(OPEN_SESSIONS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedSessionList>;
    if (!Array.isArray(parsed.sessions)) return null;
    const sessions = parsed.sessions.map((entry: Partial<PersistedSession> | null): PersistedSession | null => {
      const tab = parseSavedTab(entry);
      return tab && {
        ...tab,
        ...(entry?.neededUser === true ? { neededUser: true } : {}),
        ...(typeof entry?.snapshotId === 'string' ? { snapshotId: entry.snapshotId } : {}),
      };
    });
    return { sessions, activeIndex: typeof parsed.activeIndex === 'number' ? parsed.activeIndex : -1 };
  } catch {
    return null;
  }
};

/** What is being done to connect an SSH tab, or what it waits for. */
interface ConnectJob {
  state: SessionConnectionState;
  /** Aborted when the job is over or the user cancels it. */
  controller: AbortController;
  /** Electron may report the end of a session before the reply to its start. */
  hasSessionEnded?: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

export const App: React.FC = () => {
  const [currentTab, setCurrentTab] = useState<ActiveTab>('dashboard');
  /** False until it is clear whether the app starts with the tabs of the last run. The dashboard must not log in anywhere before that. */
  const [hasStarted, setHasStarted] = useState(false);
  const [hosts, setHosts] = useState<SSHHost[]>([]);
  /** Login data that several hosts share. */
  const [logins, setLogins] = useState<SavedLogin[]>([]);
  const [keys, setKeys] = useState<SSHKeyFile[]>([]);
  const [sessions, setSessions] = useState<SSHSession[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  // Mirrors for listeners/timers registered once; handleCloseTerminal also prunes sessionsRef eagerly.
  const hostsRef = useRef(hosts);
  hostsRef.current = hosts;
  /** Why they could not be read. Then there seem to be none. */
  const [loginsProblem, setLoginsProblem] = useState<string | null>(null);
  const loginsRef = useRef(logins);
  loginsRef.current = logins;
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  // Sessions with a window of their own. None of them is the active one, which is in the main window.
  const [detached, setDetached] = useState<ReadonlyMap<string, WindowPlacement>>(new Map());
  const detachedRef = useRef(detached);
  detachedRef.current = detached;
  const terminalBridgeRef = useRef<TerminalBridge | null>(null);
  // At most one job per tab; a tab without one is connected or given up. The state is their copy for rendering.
  const connectJobsRef = useRef(new Map<string, ConnectJob>());
  const [connectionStates, setConnectionStates] = useState<Record<string, SessionConnectionState>>({});
  const [tunnels, setTunnels] = useState<TunnelState[]>([]);
  const tunnelsRef = useRef(tunnels);
  tunnelsRef.current = tunnels;
  // Hosts whose tunnel has been said to go on without a tab.
  const announcedTunnelsRef = useRef(new Set<string>());
  const restoreStateRef = useRef<'pending' | 'running' | 'done'>('pending');

  // Modal & Selection state
  const [isAddHostModalOpen, setIsAddHostModalOpen] = useState(false);
  const [createAndConnectHost, setCreateAndConnectHost] = useState(false);
  const [newHostRequestId, setNewHostRequestId] = useState(0);
  const hostModalRequestRef = useRef(0);
  const [isSerialModalOpen, setIsSerialModalOpen] = useState(false);
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false);
  const { appearance, updateAppearance, terminalLook } = useAppearance();
  const [isAppearanceOpen, setIsAppearanceOpen] = useState(false);
  const [isBackupOpen, setIsBackupOpen] = useState(false);
  /** Set while the dialog with the saved logins is open. Without `start` it shows them all. */
  const [loginsRequest, setLoginsRequest] = useState<{ start?: LoginsStart } | null>(null);
  const [isMonitorOpen, setIsMonitorOpen] = useState(false);
  const toggleMonitor = () => setIsMonitorOpen((prev) => !prev);
  const [commandRequest, setCommandRequest] = useState<{ hostIds: string[]; nonce: number } | null>(null);
  const { savedWorkspaces, updateWorkspaces } = useSavedWorkspaces();
  const [workspaceRequest, setWorkspaceRequest] = useState<SavedWorkspaceRequest | null>(null);
  const sidebarToggleRef = useRef<HTMLButtonElement>(null);
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(() => {
    try {
      return localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === 'true';
    } catch {
      return false;
    }
  });
  const [searchQuery, setSearchQuery] = useState('');
  const [sftpSelectedHost, setSftpSelectedHost] = useState<SSHHost | null>(null);
  const [scpPreselectedHost, setScpPreselectedHost] = useState<SSHHost | null>(null);
  // Directory the SFTP explorer should open (from a terminal's working directory); nonce re-triggers equal paths.
  const [sftpPathRequest, setSftpPathRequest] = useState<{ hostId: string; path: string; nonce: number } | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const isDialogOpen =
    isAddHostModalOpen || isSerialModalOpen || isCommandPaletteOpen || isAppearanceOpen || isBackupOpen || loginsRequest !== null || workspaceRequest !== null;

  const showToast = (
    message: string,
    type: 'success' | 'error' | 'warning' | 'info' = 'info',
    duration = 4500
  ) => {
    const id = `toast_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    // The reason of an error is often nowhere else, so there has to be time to read it.
    const readingTime = type === 'error' ? message.length * 60 : 0;
    setToasts((prev) => [...prev, { id, type, message, duration: Math.max(duration, readingTime) }]);
  };

  /** In the window of the session, if it has one of its own. */
  const showSessionToast = (sessionId: string, ...toast: Parameters<ShowToast>) => {
    if (!terminalBridgeRef.current?.showToastInWindow(sessionId, ...toast)) showToast(...toast);
  };

  // Stable, because a new function restarts the timers of all toasts.
  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);
  const { withCredentials, loginDialog, secretRequests } = useLoginDialogs({
    hostsRef,
    loginsRef,
    saveHost: (host) => handleSaveHost(host),
    saveLoginSecret: async (secret) => {
      try {
        const { isUnproven } = await changeLogins((api) => api.saveLoginSecret(secret), secret.id);
        if (isUnproven) showToast('Das Passwort wurde nicht gespeichert: Der Server hat dich ohne es angemeldet, es könnte also falsch sein.', 'warning', 8000);
      } catch (err) {
        // The connection is there all the same.
        showToast(`Zugangsdaten konnten nicht gespeichert werden: ${err instanceof Error ? err.message : String(err)}`, 'error', 10000);
      }
    },
    isLoginWrong: async (id) => (await window.electronAPI?.isLoginWrong(id)) ?? false,
    getLoginProof: async (host) => (await window.electronAPI?.getLoginProof(host)) ?? { count: 0, isConnected: false },
    onLogin: (listener) => window.electronAPI?.onLoginSucceeded(listener) ?? (() => {}),
  });

  // Load hosts from the secure store, migrating any legacy browser cache first.
  useEffect(() => {
    if (window.electronAPI) {
      loadData();

      // Listen for closed SSH and Local Terminal connections
      const unsubscribeSSHClosed = window.electronAPI.onSSHClosed?.(({ sessionId, exitCode }) => {
        handleSSHClosed(sessionId, exitCode);
      });
      const unsubscribeLocalClosed = window.electronAPI.onLocalTermClosed?.(({ sessionId }) => {
        setSessions((prev) =>
          prev.map((s) => (s.id === sessionId ? { ...s, connected: false } : s))
        );
      });

      return () => {
        if (typeof unsubscribeSSHClosed === 'function') {
          unsubscribeSSHClosed();
        }
        if (typeof unsubscribeLocalClosed === 'function') {
          unsubscribeLocalClosed();
        }
      };
    }
  }, []);

  const loadData = async () => {
    if (!window.electronAPI) return;
    try {
      const legacy = localStorage.getItem('terminus_hosts');
      let loadedHosts: SSHHost[];
      if (legacy !== null) {
        const parsed: unknown = JSON.parse(legacy);
        if (!Array.isArray(parsed)) throw new Error('Die alten Hostdaten haben ein ungültiges Format.');
        loadedHosts = await window.electronAPI.migrateHosts(parsed);
        localStorage.removeItem('terminus_hosts');
      } else {
        loadedHosts = await window.electronAPI.getHosts();
      }
      updateHosts(loadedHosts);
      await loadLogins();
      void restoreOpenSessions(loadedHosts).finally(() => setHasStarted(true));
      const loadedKeys = await window.electronAPI.listKeys();
      if (Array.isArray(loadedKeys)) setKeys(loadedKeys);
    } catch (err) {
      console.error('Fehler beim Laden der Daten:', err);
      setHasStarted(true);
      showToast('Hostdaten konnten nicht sicher geladen oder migriert werden. Vorhandene Daten bleiben erhalten.', 'error', 10000);
    }
  };

  /** Shows the dialog that manages them. If they could not be read, perhaps the user has replaced the file by now. */
  const openLogins = (start?: LoginsStart) => {
    setLoginsRequest({ start });
    if (loginsProblem) {
      changeLogins(async (api) => ({ logins: await api.getLogins(), hosts: await api.getHosts() }))
        .catch((err: unknown) => console.error('Fehler beim Laden der Zugangsdaten:', err));
    }
  };

  const loadLogins = async () => {
    try {
      setLogins((await window.electronAPI?.getLogins()) ?? []);
    } catch (err) {
      // The hosts go on with what is saved in themselves.
      const message = err instanceof Error ? err.message : String(err);
      setLoginsProblem(message);
      showToast(`${message} Hosts, die sie benutzen, fragen beim Verbinden nach dem Passwort.`, 'error', 15000);
    }
  };

  const refreshKeys = async () => {
    if (window.electronAPI) {
      try {
        const loadedKeys = await window.electronAPI.listKeys();
        setKeys(loadedKeys || []);
      } catch (err) {
        console.error('Fehler beim Aktualisieren der Keys:', err);
      }
    }
  };

  // Host Management
  /**
   * All hosts as they are saved by now. `provenLoginId`: see `SecretRequests`. The refs do not wait for the next rendering,
   * because whoever has just saved something looks there at once.
   */
  const updateHosts = (updated: SSHHost[], provenLoginId?: string) => {
    const former = hostsRef.current;
    hostsRef.current = updated;
    setHosts(updated);
    // Open tabs connect again with their own copy of the host.
    setSessions((prev) => {
      const next = prev.map((session) => {
        const host = session.host && hostOfTab(session.host, updated, session.connected);
        return host === session.host ? session : { ...session, host };
      });
      return next.some((session, index) => session !== prev[index]) ? next : prev;
    });
    // Those that wait for the user because of their login may get through with the new one.
    for (const session of sessionsRef.current) {
      const isWaiting = connectJobsRef.current.get(session.id)?.state.phase === 'login';
      const host = isWaiting && session.host && hostToRetry(session.host, former, updated);
      if (host) void retryAfterLogin(session, host);
    }
    secretRequests.hostsChanged(updated, provenLoginId);
  };

  /** Rejects with a message for the user. */
  const changeLogins = async <T extends LoginChange & { isUnproven?: boolean }>(
    change: (api: NonNullable<typeof window.electronAPI>) => Promise<T>,
    provenLoginId?: string
  ): Promise<T> => {
    if (!window.electronAPI) throw new Error('Hostspeicher nicht verfügbar.');
    if (localStorage.getItem('terminus_hosts') !== null) throw new Error('Die Migration der alten Hostdaten ist noch nicht abgeschlossen.');
    const result = await change(window.electronAPI);
    loginsRef.current = result.logins;
    setLogins(result.logins);
    setLoginsProblem(null);
    updateHosts(result.hosts, result.isUnproven ? undefined : provenLoginId);
    return result;
  };

  const handleSaveLogin = async (edit: LoginEdit, assignTo: string[]) => {
    const { id } = await changeLogins((api) => api.saveLogin(edit));
    // The login is saved, so a failure is not one of the dialog. It is said in a toast.
    if (assignTo.length > 0) await handleSaveHosts(assignLogin(hostsRef.current, assignTo, id));
  };

  const handleDeleteLogin = async (id: string) => {
    await changeLogins((api) => api.deleteLogin(id));
  };

  const handleSaveHost = async (host: SSHHost): Promise<boolean> => {
    try {
      if (!window.electronAPI) throw new Error('Hostspeicher nicht verfügbar.');
      if (localStorage.getItem('terminus_hosts') !== null) throw new Error('Die Migration der alten Hostdaten ist noch nicht abgeschlossen.');
      updateHosts(await window.electronAPI.saveHost(host));
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      showToast(`Host konnte nicht gespeichert werden: ${message}`, 'error', 10000);
      return false;
    }
  };

  const handleSaveHosts = async (changed: SSHHost[]): Promise<boolean> => {
    try {
      if (!window.electronAPI) throw new Error('Hostspeicher nicht verfügbar.');
      if (localStorage.getItem('terminus_hosts') !== null) throw new Error('Die Migration der alten Hostdaten ist noch nicht abgeschlossen.');
      updateHosts(await window.electronAPI.saveHosts(changed));
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      showToast(`Hosts konnten nicht gespeichert werden: ${message}`, 'error', 10000);
      return false;
    }
  };

  const openNewHostModal = (connectAfterSave: boolean) => {
    hostModalRequestRef.current += 1;
    setNewHostRequestId(hostModalRequestRef.current);
    setCreateAndConnectHost(connectAfterSave);
    setIsAddHostModalOpen(true);
  };

  const handleHostModalOpenChange = (open: boolean) => {
    if (!open) {
      hostModalRequestRef.current += 1;
      setCreateAndConnectHost(false);
    }
    setIsAddHostModalOpen(open);
  };

  const handleSaveHostFromModal = async (host: SSHHost): Promise<boolean> => {
    const requestId = hostModalRequestRef.current;
    const connectAfterSave = createAndConnectHost;
    const saved = await handleSaveHost(host);
    if (saved && connectAfterSave && hostModalRequestRef.current === requestId) {
      setCreateAndConnectHost(false);
      // With the data of its login, which the form does not have.
      void handleConnectTerminal(hostsRef.current.find(({ id }) => id === host.id) ?? host);
    }
    return saved;
  };

  const handleDeleteHost = async (id: string) => {
    const hasTunnel = tunnels.some((tunnel) => tunnel.hostId === id);
    if (!confirm(`Diesen Host wirklich löschen?${hasTunnel ? ' Sein Tunnel wird dabei beendet.' : ''}`)) return;
    try {
      if (!window.electronAPI) throw new Error('Hostspeicher nicht verfügbar.');
      if (localStorage.getItem('terminus_hosts') !== null) throw new Error('Die Migration der alten Hostdaten ist noch nicht abgeschlossen.');
      updateHosts(await window.electronAPI.deleteHost(id));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      showToast(`Host konnte nicht gelöscht werden: ${message}`, 'error', 10000);
    }
  };

  const handleImportSshConfig = async () => {
    if (!window.electronAPI) return;
    try {
      if (localStorage.getItem('terminus_hosts') !== null) throw new Error('Die Migration der alten Hostdaten ist noch nicht abgeschlossen.');
      const entries = await window.electronAPI.getSSHConfigHosts();
      if (entries.length === 0) {
        alert('Keine Einträge in ~/.ssh/config gefunden.');
        return;
      }
      const newEntries = selectNewHosts(entries, hosts);
      const completed = completeProxyCommands(entries, hosts);
      for (const host of [...newEntries.map((entry) => entry.host), ...completed]) updateHosts(await window.electronAPI.saveHost(host));
      alert(describeImport(newEntries, completed));
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      alert(`Fehler beim Einlesen von ~/.ssh/config: ${message}`);
    }
  };

  // ── Connecting SSH tabs ───────────────────────────────────────────────
  const publishConnectionStates = () => {
    setConnectionStates(Object.fromEntries(Array.from(connectJobsRef.current, ([sessionId, { state }]) => [sessionId, state])));
  };

  /** Replaces the job of the tab, which must not touch it from then on. */
  const startConnectJob = (sessionId: string, state: SessionConnectionState): ConnectJob => {
    endConnectJob(sessionId);
    const job: ConnectJob = { state, controller: new AbortController() };
    connectJobsRef.current.set(sessionId, job);
    publishConnectionStates();
    return job;
  };

  const endConnectJob = (sessionId: string) => {
    const job = connectJobsRef.current.get(sessionId);
    if (!job) return;
    clearTimeout(job.timer);
    job.controller.abort();
    connectJobsRef.current.delete(sessionId);
    publishConnectionStates();
  };

  /** Directory the shell of a session last reported (OSC 7); reconnects start there again. */
  const reportedCwd = (sessionId: string) => terminalBridgeRef.current?.getCwd(sessionId) ?? undefined;

  const terminalSize = (sessionId: string) => terminalBridgeRef.current?.getSize(sessionId) ?? { cols: 80, rows: 24 };

  /**
   * Connects a tab, which ends its job. False if the user has given up or the job was replaced. In the first case
   * the tab still has the job, and whoever has started it decides what becomes of the tab.
   */
  const connectTab = async (
    { id, neededUser: neededUserBefore }: SSHSession,
    host: SSHHost,
    job: ConnectJob,
    { automatic, cwd = reportedCwd(id), isOneOfMany }: Pick<SSHConnectOptions, 'automatic' | 'cwd' | 'isOneOfMany'> = {}
  ): Promise<boolean> => {
    const api = window.electronAPI;
    if (!api) return false;
    const { signal } = job.controller;
    const connect = async (current: SSHHost): Promise<true | null> => {
      if (signal.aborted) return null;
      const { cols, rows } = terminalSize(id);
      const { neededUser, notice } = await api.connectSSH(id, current, cols, rows, { automatic, cwd, neededUserBefore, isOneOfMany });
      if (signal.aborted) return null;
      endConnectJob(id);
      // Keep entered credentials in memory so later (auto-)reconnects do not prompt again.
      const isConnected = !job.hasSessionEnded;
      const used = hostOfTab(current, hostsRef.current, isConnected);
      setSessions((prev) => prev.map((s) => (s.id === id ? { ...s, host: used, connected: isConnected, neededUser } : s)));
      if (notice) terminalBridgeRef.current?.writeNotice(id, notice, 'warning');
      return true;
    };
    try {
      return !!(await (automatic ? connect(withCurrentLogin(host, hostsRef.current)) : withCredentials(host, connect, signal)));
    } catch (err: unknown) {
      if (signal.aborted) return false;
      throw err;
    }
  };

  /**
   * After an automatic attempt that only the user can help: here with a click, by logging in elsewhere, or by correcting a
   * login that hosts share. False if none of that would do.
   */
  const waitForLogin = ({ id, host }: SSHSession, error: string): boolean => {
    const isSharedRefusal = isLoginHeldBack(error) || (isLoginRejected(error) && !!host && needsSharedLogin(host, hostsRef.current));
    if (!isLoginRequired(error) && !isSharedRefusal) return false;
    startConnectJob(id, { phase: 'login' });
    terminalBridgeRef.current?.writeNotice(
      id,
      isSharedRefusal
        ? `${error} Klicke „Anmelden“, oder ändere die Zugangsdaten. Tabs und Tunnel damit kommen dann von selbst zurück.`
        : 'Für die Anmeldung wirst du gebraucht. Klicke „Anmelden“ – andere Tabs und Tunnel zu diesem Host kommen dann von selbst zurück.',
      'warning'
    );
    return true;
  };

  /** The user has logged in somewhere, which may be all that this tab was waiting for. */
  const retryAfterLogin = async (session: SSHSession, host: SSHHost) => {
    const job = startConnectJob(session.id, { phase: 'login' });
    try {
      if (await connectTab(session, host, job, { automatic: true })) {
        terminalBridgeRef.current?.writeNotice(session.id, 'Verbindung wiederhergestellt.', 'success');
      }
    } catch {
      // It was not: the tab goes on waiting.
    }
  };

  const handleCancelConnect = (sessionId: string) => {
    const job = connectJobsRef.current.get(sessionId);
    if (!job) return;
    // Abort a running handshake so a late success cannot silently revive the session.
    void window.electronAPI?.disconnectSSH(sessionId);
    if (job.state.phase === 'connecting') {
      job.controller.abort();
      return;
    }
    endConnectJob(sessionId);
    terminalBridgeRef.current?.writeNotice(sessionId, 'Automatische Neuverbindung abgebrochen.', 'warning');
  };

  // Terminal Sessions
  const removeTerminalSession = (sessionId: string) => {
    endConnectJob(sessionId);
    setSessions((prev) => {
      const next = prev.filter((session) => session.id !== sessionId);
      const attached = next.filter(({ id }) => !detachedRef.current.has(id));
      setActiveSessionId((current) => (attached.some(({ id }) => id === current) ? current : attached[attached.length - 1]?.id ?? null));
      return next;
    });
    forgetWindow(sessionId);
  };

  // ── Terminals in windows of their own ──────────────────────────────────
  const forgetWindow = (sessionId: string) => {
    if (detachedRef.current.has(sessionId)) setDetached((prev) => new Map(Array.from(prev).filter(([id]) => id !== sessionId)));
  };

  const handleDetachSession = (sessionId: string, placement: WindowPlacement) => {
    if (activeSessionIdRef.current === sessionId) {
      // The next tab takes its place, or else the one before it.
      const all = sessionsRef.current;
      const index = all.findIndex(({ id }) => id === sessionId);
      const isAttached = ({ id }: SSHSession) => id !== sessionId && !detachedRef.current.has(id);
      setActiveSessionId((all.slice(index).find(isAttached) ?? all.slice(0, index).reverse().find(isAttached))?.id ?? null);
    }
    setDetached((prev) => new Map(prev).set(sessionId, placement));
  };

  const handleAttachSession = (sessionId: string) => {
    forgetWindow(sessionId);
    setActiveSessionId(sessionId);
    setCurrentTab('terminal');
  };

  const handleSelectSession = (sessionId: string) => {
    if (detachedRef.current.has(sessionId)) terminalBridgeRef.current?.focusWindow(sessionId);
    else setActiveSessionId(sessionId);
  };

  const handleRenameSession = (id: string, title: string) => {
    const trimmedTitle = title.trim();
    if (!trimmedTitle) return;
    setSessions((prev) =>
      prev.map((session) => session.id === id ? { ...session, title: trimmedTitle, titleLocked: true } : session)
    );
  };

  const handleConnectTerminal = (host: SSHHost) => openSSHTerminal(host);

  /** `cwd` only takes effect for hosts with shell integration (the start directory is set by its bootstrap). */
  const openSSHTerminal = async (host: SSHHost, cwd?: string) => {
    const newSession: SSHSession = {
      id: newSessionId('ssh'),
      type: 'ssh',
      host,
      connected: false,
      title: host.label || host.hostname,
    };
    const formerSessionId = activeSessionIdRef.current;
    setSessions((prev) => [...prev, newSession]);
    setActiveSessionId(newSession.id);
    setCurrentTab('terminal');
    const job = startConnectJob(newSession.id, { phase: 'connecting' });
    try {
      await connectTab(newSession, host, job, { cwd });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err || '');
      showToast(`SSH-Verbindung fehlgeschlagen: ${message}`, 'error');
    }
    // The tab only stays open if something has come of it.
    if (connectJobsRef.current.get(newSession.id) !== job) return;
    // Whoever is still looking at it gets back to where they have opened it.
    if (activeSessionIdRef.current === newSession.id) {
      setCurrentTab((tab) => (tab === 'terminal' ? currentTab : tab));
      setActiveSessionId(formerSessionId && detachedRef.current.has(formerSessionId) ? null : formerSessionId);
    }
    removeTerminalSession(newSession.id);
  };

  const handleConnectLocalTerminal = () => void startLocalTerminal();

  const startLocalTerminal = async (cwd?: string) => {
    const sessionId = newSessionId('local');
    const newSession: SSHSession = {
      id: sessionId,
      type: 'local',
      connected: false,
      title: SYSTEM_WORDS.localShell,
    };

    setSessions((prev) => [...prev, newSession]);
    setActiveSessionId(sessionId);
    setCurrentTab('terminal');

    if (window.electronAPI) {
      try {
        await window.electronAPI.connectLocalTerm(sessionId, 80, 24, {
          shellIntegration: loadTerminalSettings().shellIntegration,
          cwd,
        });
        setSessions((prev) =>
          prev.map((s) => (s.id === sessionId ? { ...s, connected: true } : s))
        );
      } catch (err: unknown) {
        removeTerminalSession(sessionId);
        const message = err instanceof Error ? err.message : String(err);
        showToast(`Lokales Terminal konnte nicht gestartet werden: ${message}`, 'error');
      }
    }
  };

  const handleConnectSerial = async (config: SerialConfig, label?: string) => {
    const sessionId = newSessionId('serial');
    const portName = label || config.path.split('/').pop() || 'Serial';
    const newSession: SSHSession = {
      id: sessionId,
      type: 'serial',
      serialConfig: config,
      connected: false,
      title: `${portName} (${config.baudRate})`,
    };

    setSessions((prev) => [...prev, newSession]);
    setActiveSessionId(sessionId);
    setCurrentTab('terminal');

    if (window.electronAPI) {
      try {
        await window.electronAPI.connectSerial(sessionId, config);
        setSessions((prev) =>
          prev.map((s) => (s.id === sessionId ? { ...s, connected: true } : s))
        );
      } catch (err: unknown) {
        removeTerminalSession(sessionId);
        const message = err instanceof Error ? err.message : String(err);
        showToast(`Serielle Verbindung fehlgeschlagen: ${message}`, 'error');
      }
    }
  };

  const disconnectSessionBackend = (session: SSHSession) => {
    if (!window.electronAPI) return;
    if (session.type === 'local') {
      void window.electronAPI.disconnectLocalTerm(session.id);
    } else if (session.type === 'serial') {
      void window.electronAPI.disconnectSerial(session.id);
    } else {
      void window.electronAPI.disconnectSSH(session.id);
    }
  };

  const handleCloseTerminal = (sessionId: string) => {
    const target = sessionsRef.current.find((s) => s.id === sessionId);
    // Prune eagerly: the ssh:closed caused by this disconnect must never look like a drop.
    sessionsRef.current = sessionsRef.current.filter((s) => s.id !== sessionId);
    if (target) disconnectSessionBackend(target);
    removeTerminalSession(sessionId);
    if (target?.host) announceRemainingTunnel(target.host.id);
  };

  /** Tunnels outlive the tabs they have started with. Said once per host. */
  const announceRemainingTunnel = (hostId: string) => {
    const tunnel = tunnelsRef.current.find((other) => other.hostId === hostId && other.status === 'active');
    if (!tunnel || announcedTunnelsRef.current.has(hostId) || sessionsRef.current.some((s) => s.host?.id === hostId)) return;
    announcedTunnelsRef.current.add(hostId);
    showToast(`Tunnel zu „${tunnel.label}“ läuft weiter. Stoppen: unten in der Statusleiste.`, 'info', 8000);
  };

  const handleReconnectSession = async (sessionId: string) => {
    const target = sessionsRef.current.find((s) => s.id === sessionId);
    if (!target || !window.electronAPI) return;
    if (target.type === 'ssh') {
      if (target.host) await reconnectSSHSession(target, target.host);
      return;
    }
    const { cols, rows } = terminalSize(sessionId);
    try {
      if (target.type === 'local') {
        await window.electronAPI.connectLocalTerm(sessionId, cols, rows, {
          shellIntegration: loadTerminalSettings().shellIntegration,
          cwd: reportedCwd(sessionId),
        });
      } else if (target.serialConfig) {
        await window.electronAPI.connectSerial(sessionId, target.serialConfig);
      } else {
        return;
      }
      setSessions((prev) =>
        prev.map((s) => (s.id === sessionId ? { ...s, connected: true } : s))
      );
      showSessionToast(sessionId, `Sitzung "${target.title}" neu verbunden.`, 'success', 2500);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      showSessionToast(sessionId, `Neuverbindung fehlgeschlagen: ${message}`, 'error');
    }
  };

  // Reconnects an existing SSH tab in place, prompting for credentials when needed. Replaces auto-reconnect.
  const reconnectSSHSession = async (target: SSHSession, host: SSHHost) => {
    const wasWaitingForLogin = connectJobsRef.current.get(target.id)?.state.phase === 'login';
    const job = startConnectJob(target.id, { phase: 'connecting' });
    try {
      if (await connectTab(target, host, job)) showSessionToast(target.id, `Sitzung "${target.title}" neu verbunden.`, 'success', 2500);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      showSessionToast(target.id, `Neuverbindung fehlgeschlagen: ${message}`, 'error');
    }
    if (connectJobsRef.current.get(target.id) !== job) return;
    if (wasWaitingForLogin) startConnectJob(target.id, { phase: 'login' });
    else endConnectJob(target.id);
  };

  const handleDuplicateSession = (sessionId: string, cwd?: string) => {
    const target = sessions.find((s) => s.id === sessionId);
    if (!target) return;
    if (target.type === 'local') {
      void startLocalTerminal(cwd);
    } else if (target.type === 'serial' && target.serialConfig) {
      void handleConnectSerial(target.serialConfig, target.title);
    } else if (target.type === 'ssh' && target.host) {
      void openSSHTerminal(target.host, cwd);
    }
  };

  // ── Auto-reconnect (SSH) ──────────────────────────────────────────────
  // Every step is a job of its own: waiting for the timer or the network, then the attempt.
  // Ends on success, tab close, manual reconnect/cancel, auth/host-key error, or after the last attempt.
  const scheduleReconnectAttempt = (sessionId: string, reason: string, attempt = 1) => {
    const bridge = terminalBridgeRef.current;
    if (!loadTerminalSettings().autoReconnect) {
      endConnectJob(sessionId);
      bridge?.writeNotice(sessionId, `${reason} – automatische Neuverbindung ist deaktiviert.`, 'warning');
      return;
    }
    if (attempt > AUTO_RECONNECT_MAX_ATTEMPTS) {
      endConnectJob(sessionId);
      bridge?.writeNotice(
        sessionId,
        `${reason} – automatische Neuverbindung nach ${AUTO_RECONNECT_MAX_ATTEMPTS} Versuchen beendet. „Neu verbinden“ für einen weiteren Versuch.`,
        'error'
      );
      return;
    }
    const delay = AUTO_RECONNECT_DELAYS_S[Math.min(attempt, AUTO_RECONNECT_DELAYS_S.length) - 1];
    bridge?.writeNotice(
      sessionId,
      `${reason} – neuer Versuch in ${delay} s (${attempt}/${AUTO_RECONNECT_MAX_ATTEMPTS}) …`,
      'warning'
    );
    const job = startConnectJob(sessionId, {
      attempt,
      maxAttempts: AUTO_RECONNECT_MAX_ATTEMPTS,
      phase: 'waiting',
      delaySeconds: delay,
    });
    job.timer = setTimeout(() => void runReconnectAttempt(sessionId, attempt), delay * 1000);
  };

  const runReconnectAttempt = async (sessionId: string, attempt: number) => {
    const session = sessionsRef.current.find((s) => s.id === sessionId);
    if (!session?.host) return;
    const progress = { attempt, maxAttempts: AUTO_RECONNECT_MAX_ATTEMPTS };
    if (!navigator.onLine) {
      // Waiting for the network does not consume an attempt; the `online` event resumes the loop.
      startConnectJob(sessionId, { ...progress, phase: 'offline' });
      return;
    }
    const job = startConnectJob(sessionId, { ...progress, phase: 'retrying' });
    try {
      if (await connectTab(session, session.host, job, { automatic: true })) {
        terminalBridgeRef.current?.writeNotice(sessionId, 'Verbindung wiederhergestellt.', 'success');
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (waitForLogin(session, message)) return;
      if (isAuthError(message) || isHostKeyError(message)) {
        endConnectJob(sessionId);
        terminalBridgeRef.current?.writeNotice(
          sessionId,
          `${message} – automatische Neuverbindung beendet. „Neu verbinden“ für einen weiteren Versuch.`,
          'error'
        );
        showToast(`Automatische Neuverbindung für "${session.title}" beendet: ${message}`, 'error', 8000);
        return;
      }
      scheduleReconnectAttempt(sessionId, `Neuverbindung fehlgeschlagen: ${message}`, attempt + 1);
    }
  };

  const handleSSHClosed = (sessionId: string, exitCode?: number) => {
    // Tab already gone: closed by the user (Cmd+W, close button), not a drop.
    const session = sessionsRef.current.find((s) => s.id === sessionId);
    if (!session) return;
    const job = connectJobsRef.current.get(sessionId);
    // A tab that is still connected has just lost its former session to the new one.
    if (job && !session.connected) job.hasSessionEnded = true;
    setSessions((prev) =>
      prev.map((s) => (s.id === sessionId ? { ...s, connected: false } : s))
    );
    if (exitCode !== undefined) {
      // Ended with `exit` or ⌃D: connecting again is up to the user.
      const status = exitCode === 0 ? '' : ` (Exit-Status ${exitCode})`;
      terminalBridgeRef.current?.writeNotice(sessionId, `Sitzung beendet${status}.`, 'info');
      return;
    }
    // Only drops of an established connection qualify; failed connects reject connectSSH without ssh:closed.
    if (!session.connected || !session.host || job) return;
    if (!loadTerminalSettings().autoReconnect) return;
    scheduleReconnectAttempt(sessionId, 'Verbindung getrennt');
  };

  // ── Several tabs at once ───────────────────────────────────────────────
  /** Commits synchronously so TerminalView creates terminals and data listeners before backends emit output. */
  const addTabs = (tabs: SSHSession[], activeId: string, place: 'first' | 'last') => {
    flushSync(() => {
      setSessions((prev) => (place === 'first' ? [...tabs, ...prev] : [...prev, ...tabs]));
      setActiveSessionId(activeId);
      setCurrentTab('terminal');
      for (const { id, type } of tabs) if (type === 'ssh') startConnectJob(id, { phase: 'connecting' });
    });
  };

  /** Connects a tab added with `addTabs`. False if that failed: it stays open and says why. */
  const connectAddedTab = async (session: SSHSession, options: Pick<SSHConnectOptions, 'automatic' | 'isOneOfMany'>): Promise<boolean> => {
    const api = window.electronAPI;
    try {
      if (session.type === 'ssh') {
        const job = connectJobsRef.current.get(session.id);
        if (session.host && job) await connectTab(session, session.host, job, options);
        // Still there if the user has cancelled it.
        if (connectJobsRef.current.get(session.id) === job) endConnectJob(session.id);
        return true;
      }
      if (session.type === 'local') {
        const { cols, rows } = terminalSize(session.id);
        await api?.connectLocalTerm(session.id, cols, rows, { shellIntegration: loadTerminalSettings().shellIntegration });
      } else if (session.serialConfig) {
        await api?.connectSerial(session.id, session.serialConfig);
      }
      if (!sessionsRef.current.some((s) => s.id === session.id)) {
        disconnectSessionBackend(session);
        return true;
      }
      setSessions((prev) =>
        prev.map((s) => (s.id === session.id ? { ...s, connected: true } : s))
      );
      return true;
    } catch (err: unknown) {
      if (!sessionsRef.current.some((s) => s.id === session.id)) return true;
      const message = err instanceof Error ? err.message : String(err);
      if (waitForLogin(session, message)) return true;
      endConnectJob(session.id);
      terminalBridgeRef.current?.writeNotice(
        session.id,
        `${options.automatic ? 'Wiederherstellung' : 'Verbindung'} fehlgeschlagen: ${message} – „Neu verbinden“ für einen weiteren Versuch.`,
        'error'
      );
      return false;
    }
  };

  /** `automatic`: nobody has asked for these connections, so nobody is asked for a password (`SSHConnectOptions`). */
  const connectAddedTabs = async (tabs: SSHSession[], automatic: boolean) => {
    const isOneOfMany = tabs.filter(({ type }) => type === 'ssh').length > 1;
    const results = await Promise.all(tabs.map((tab) => connectAddedTab(tab, { automatic, isOneOfMany })));
    const failed = results.filter((isDone) => !isDone).length;
    if (failed === 0) return;
    showToast(
      `${failed === 1 ? '1 Sitzung konnte' : `${failed} Sitzungen konnten`} nicht verbunden werden. Der Grund steht im Terminal.`,
      'warning'
    );
  };

  /** Opens tabs the user has asked for and connects them all. `shown`: split view with them in its panes. */
  const openTabs = (tabs: SSHSession[], shown?: Workspace) => {
    if (tabs.length === 0 || !window.electronAPI) return;
    addTabs(tabs, shown?.panes[shown.focused] ?? tabs[0].id, 'last');
    if (shown) terminalBridgeRef.current?.showWorkspace(shown);
    void connectAddedTabs(tabs, false);
  };

  // ── Restore tabs of the last run ───────────────────────────────────────
  const restoreOpenSessions = async (loadedHosts: SSHHost[]) => {
    if (restoreStateRef.current !== 'pending') return;
    restoreStateRef.current = 'running';
    const settings = loadTerminalSettings();
    const saved = settings.restoreSessions ? readPersistedSessions() : null;
    const restored: SSHSession[] = [];
    const snapshotIds = new Map<string, string>();
    let activeId: string | null = null;
    if (saved) {
      for (const [index, entry] of saved.sessions.entries()) {
        // Deleted hosts are skipped.
        const session = entry && createSession(entry, newSessionId(entry.type), loadedHosts);
        if (!session) continue;
        restored.push({ ...session, neededUser: entry.neededUser });
        if (entry.snapshotId) snapshotIds.set(session.id, entry.snapshotId);
        if (index === saved.activeIndex) activeId = session.id;
      }
    }
    const api = window.electronAPI;
    // Snapshots are consumed once; whatever is not restored is deleted.
    const snapshots = new Map<string, string>();
    if (api && settings.restoreScrollback) {
      await Promise.all(
        Array.from(snapshotIds, async ([sessionId, snapshotId]) => {
          const content = await api.takeScrollbackSnapshot(snapshotId).catch(() => null);
          if (content) snapshots.set(sessionId, content);
        })
      );
    }
    api?.replaceScrollbackSnapshots({});
    restoreStateRef.current = 'done';
    // Together with the change of the page, not after the tabs have been connected.
    setHasStarted(true);
    if (restored.length === 0 || !api) return;

    addTabs(restored, activeId ?? restored[restored.length - 1].id, 'first');
    for (const [sessionId, content] of snapshots) {
      terminalBridgeRef.current?.writeSnapshot(sessionId, content);
      terminalBridgeRef.current?.writeNotice(sessionId, 'Inhalt der letzten Sitzung wiederhergestellt', 'info');
    }
    await connectAddedTabs(restored, true);
  };

  // ── Tab groups ─────────────────────────────────────────────────────────
  const handleOpenSavedWorkspace = (workspace: SavedWorkspace) => {
    if (restoreStateRef.current === 'pending' && workspace.tabs.some(({ type }) => type === 'ssh')) {
      showToast('Die Hosts sind noch nicht geladen. Öffne die Tab-Gruppe gleich noch einmal.', 'warning');
      return;
    }
    const opened = workspace.tabs.map((tab) => createSession(tab, newSessionId(tab.type), hostsRef.current));
    const skipped = new Set(workspace.tabs.filter((_, index) => !opened[index]).map(({ title }) => title));
    if (skipped.size > 0) {
      const names = quoteNames(Array.from(skipped));
      showToast(
        skipped.size === 1
          ? `${names} wurde nicht geöffnet, weil es den Host nicht mehr gibt.`
          : `${names} wurden nicht geöffnet, weil es die Hosts nicht mehr gibt.`,
        'warning',
        8000
      );
    }
    openTabs(
      opened.filter((session) => session !== null),
      arrangeSessions(workspace, opened.map((session) => session?.id ?? null))
    );
  };

  const handleSavedWorkspaceConfirm = (request: SavedWorkspaceRequest, name: string): boolean => {
    const content = captureWorkspace(sessionsRef.current, terminalBridgeRef.current?.getWorkspace() ?? null);
    const edit = (change: Partial<SavedWorkspace>) => (workspace: SavedWorkspace) =>
      'workspace' in request && workspace.id === request.workspace.id ? { ...workspace, ...change } : workspace;
    const isSaved = updateWorkspaces((saved) => {
      switch (request.action) {
        case 'save': return [...saved, { id: newId('workspace'), name, ...content }];
        case 'rename': return saved.map(edit({ name }));
        case 'replace': return saved.map(edit(content));
        case 'delete': return saved.filter(({ id }) => id !== request.workspace.id);
      }
    });
    if (isSaved && request.action === 'save') showToast(`Tab-Gruppe „${name}“ gespeichert.`, 'success', 2500);
    if (isSaved && request.action === 'replace') showToast(`Tab-Gruppe „${request.workspace.name}“ ersetzt.`, 'success', 2500);
    return isSaved;
  };

  // Listen for serial port disconnection events (e.g. cable unplugged)
  useEffect(() => {
    if (!window.electronAPI?.onSerialClosed) return;
    const unsubscribe = window.electronAPI.onSerialClosed(({ sessionId, error }) => {
      setSessions((prev) =>
        prev.map((s) => (s.id === sessionId ? { ...s, connected: false } : s))
      );
      if (error) {
        console.warn(`Serial port ${sessionId} disconnected:`, error);
      }
    });
    return () => {
      unsubscribe();
    };
  }, []);

  // Tabs that wait go on as soon as the network is back or the user has logged in; drop timers on unmount.
  useEffect(() => {
    const jobs = connectJobsRef.current;
    const handleOnline = () => {
      for (const [sessionId, { state }] of Array.from(jobs)) {
        if (state.phase === 'waiting' || state.phase === 'offline') void runReconnectAttempt(sessionId, state.attempt);
      }
    };
    window.addEventListener('online', handleOnline);
    const unsubscribeLogin = window.electronAPI?.onLoginSucceeded((isReleased) => {
      if (isReleased) secretRequests.loginReleased();
      for (const session of sessionsRef.current) {
        if (session.host && jobs.get(session.id)?.state.phase === 'login') void retryAfterLogin(session, session.host);
      }
    });
    const unsubscribeHint = window.electronAPI?.onSSHHint(({ sessionId, text }) => {
      const job = jobs.get(sessionId);
      if (job?.state.phase !== 'connecting') return;
      job.state = { phase: 'connecting', hint: text };
      publishConnectionStates();
    });
    return () => {
      window.removeEventListener('online', handleOnline);
      unsubscribeLogin?.();
      unsubscribeHint?.();
      jobs.forEach((job) => clearTimeout(job.timer));
      jobs.clear();
    };
  }, []);

  // Persist the open tab list once restoring is settled (never before, or the saved list would be wiped).
  useEffect(() => {
    if (restoreStateRef.current === 'done') persistOpenSessions(sessions, activeSessionId);
  }, [sessions, activeSessionId]);

  // Also on quit, so toggling the setting with tabs open takes effect.
  useEffect(() => {
    const saveSessions = () => {
      if (restoreStateRef.current !== 'done') return;
      persistOpenSessions(sessionsRef.current, activeSessionIdRef.current);
      const settings = loadTerminalSettings();
      const snapshots: Record<string, string> = {};
      if (settings.restoreSessions && settings.restoreScrollback) {
        for (const session of sessionsRef.current) {
          const content = terminalBridgeRef.current?.serialize(session.id);
          if (content) snapshots[session.id] = content;
        }
      }
      window.electronAPI?.replaceScrollbackSnapshots(snapshots);
    };
    window.addEventListener('beforeunload', saveSessions);
    const unsubscribe = window.electronAPI?.onSaveSessions(saveSessions);
    return () => {
      window.removeEventListener('beforeunload', saveSessions);
      unsubscribe?.();
    };
  }, []);

  // Tunnels belong to the main process; the user hears about their failures.
  useEffect(() => {
    const api = window.electronAPI;
    if (!api) return;
    const notices = new TunnelNotices();
    const show = (next: TunnelState[]) => {
      setTunnels(next);
      for (const { text, type } of notices.update(next)) showToast(text, type, 8000);
    };
    const unsubscribe = api.onTunnelsChanged(show);
    void api.listTunnels().then(show);
    return unsubscribe;
  }, []);

  // The dialogs of a login are in the main window. Whoever connects from another one is taken there and back.
  const loginOriginRef = useRef<string | null>(null);
  const isLoginOpen = !!loginDialog;
  useEffect(() => {
    if (isLoginOpen) {
      const waiting = Array.from(detachedRef.current.keys()).find((id) => connectJobsRef.current.get(id)?.state.phase === 'connecting');
      if (!waiting) return;
      loginOriginRef.current = waiting;
      window.electronAPI?.focusWindow();
    } else if (loginOriginRef.current) {
      terminalBridgeRef.current?.focusWindow(loginOriginRef.current);
      loginOriginRef.current = null;
    }
  }, [isLoginOpen]);

  // Remember the sidebar state across launches
  useEffect(() => {
    try {
      localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, String(isSidebarCollapsed));
    } catch {
      // Storage unavailable: the sidebar state simply is not remembered.
    }
  }, [isSidebarCollapsed]);

  // Global shortcuts, described as on macOS: Cmd+T for a new terminal tab, Cmd+W to close the active one
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const keys = shortcutKeys(e, { isInShell: false });
      // ⌘, must also work while the terminal's hidden textarea has focus.
      if (keys.metaKey && !keys.shiftKey && !keys.altKey && keys.code === 'Comma') {
        e.preventDefault();
        setIsAppearanceOpen((prev) => !prev);
        return;
      }
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (keys.metaKey && keys.shiftKey && keys.code === 'KeyP') {
        e.preventDefault();
        setIsCommandPaletteOpen((prev) => !prev);
      } else if (keys.metaKey && !keys.shiftKey && keys.code === 'KeyK') {
        e.preventDefault();
        setIsCommandPaletteOpen((prev) => !prev);
      } else if (keys.metaKey && keys.code === 'KeyB') {
        e.preventDefault();
        setIsSidebarCollapsed((prev) => !prev);
      } else if (keys.metaKey && keys.code === 'KeyT') {
        e.preventDefault();
        handleConnectLocalTerminal();
      } else if (keys.metaKey && keys.code === 'KeyW' && currentTab === 'terminal' && activeSessionId) {
        e.preventDefault();
        handleCloseTerminal(activeSessionId);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [currentTab, activeSessionId, sessions]);

  // Tunnels
  const handleStartTunnel = async (hostId: string) => {
    const api = window.electronAPI;
    const host = hosts.find((h) => h.id === hostId);
    if (!api || !host) return;
    try {
      await withCredentials(host, (current) => api.startTunnel(current));
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      showToast(`Tunnel zu „${host.label || host.hostname}“ konnte nicht gestartet werden: ${message}`, 'error', 8000);
    }
  };

  const handleStopTunnel = (hostId: string) => void window.electronAPI?.stopTunnel(hostId);

  // SFTP & SCP
  const handleOpenSFTP = (host: SSHHost, path?: string) => {
    setSftpSelectedHost(host);
    setSftpPathRequest(path ? { hostId: host.id, path, nonce: Date.now() } : null);
    setCurrentTab('sftp');
  };

  const handleRunCommand = (hostIds: string[]) => {
    setCommandRequest({ hostIds, nonce: Date.now() });
    setCurrentTab('commands');
  };

  const handleConnectHosts = (targets: SSHHost[]) => {
    openTabs(targets.map((host) => ({ id: newSessionId('ssh'), type: 'ssh', host, connected: false, title: hostName(host) })));
  };

  /** From the command palette, which is available everywhere. */
  const handleMonitorCommand = () => {
    if (!sessions.some(({ id, host }) => id === activeSessionId && host)) {
      showToast('Den Server-Überblick gibt es nur für Tabs mit einer SSH-Verbindung. Öffne zuerst einen.', 'info');
      return;
    }
    // On another page it is not visible, so it can only be meant to appear.
    setIsMonitorOpen((prev) => currentTab !== 'terminal' || !prev);
    setCurrentTab('terminal');
  };

  const handleOpenSCP = (host: SSHHost) => {
    setScpPreselectedHost(host);
    setCurrentTab('scp');
  };

  const handleExecuteSCP = (
    host: SSHHost,
    _localPath: string,
    _remotePath: string,
    _direction: 'upload' | 'download'
  ) => {
    setScpPreselectedHost(host);
    setCurrentTab('scp');
  };

  // Keys
  const handleGenerateKey = async (options: {
    name: string;
    type: 'ed25519' | 'rsa';
    comment?: string;
    passphrase?: string;
  }) => {
    if (window.electronAPI) {
      await window.electronAPI.generateKey(options);
      await refreshKeys();
    }
  };

  const handleDeleteKey = async (keyPath: string): Promise<boolean> => {
    const users = logins.filter((login) => login.keyPath === keyPath).map(({ name }) => name);
    const warning = users.length > 0 ? ` Die Zugangsdaten ${quoteNames(users)} benutzen ihn.` : '';
    if (!window.electronAPI || !confirm(`Diesen Schlüssel wirklich aus ~/.ssh löschen?${warning}`)) return false;
    await window.electronAPI.deleteKey(keyPath);
    await refreshKeys();
    return true;
  };

  const handleOpenFinder = (filePath?: string) => {
    if (window.electronAPI) {
      window.electronAPI.openInFinder(filePath);
    }
  };

  const connectedHostIds = useMemo(() => sessions.flatMap(({ host, connected }) => (host && connected ? [host.id] : [])), [sessions]);

  const tabTitles: Record<ActiveTab, string> = {
    dashboard: 'Dashboard',
    hosts: 'SSH-Hosts & Server',
    terminal: 'Terminal',
    sftp: 'SFTP Dateimanager',
    scp: 'SCP Befehlsgenerator',
    commands: 'Sammelbefehl',
    keys: 'SSH-Schlüsselverwaltung (~/.ssh)',
  };

  return (
    <div className="h-screen w-screen flex flex-row overflow-hidden select-none">
      {/* Collapsed, the sidebar is narrower than the window buttons of macOS. The header then has them and the whole
          width. Only the areas move, so that no terminal is made anew. */}
      <div
        className="flex-1 min-w-0 h-screen grid"
        style={{
          gridTemplateColumns: 'auto minmax(0, 1fr)',
          gridTemplateRows: 'auto minmax(0, 1fr) auto',
          gridTemplateAreas: isSidebarCollapsed ? '"header header" "nav main" "nav footer"' : '"nav header" "nav main" "nav footer"',
        }}
      >
        {/* Sidebar Navigation */}
        <Navigation
          currentTab={currentTab}
          onTabChange={setCurrentTab}
          activeSessionCount={sessions.length}
          onNewHost={() => {
            setCurrentTab('hosts');
            openNewHostModal(false);
          }}
          onOpenSerialModal={() => setIsSerialModalOpen(true)}
          isCollapsed={isSidebarCollapsed}
          onCollapse={() => {
            setIsSidebarCollapsed(true);
            // The button in the sidebar disappears with the focus.
            sidebarToggleRef.current?.focus();
          }}
          onOpenAppearance={() => setIsAppearanceOpen(true)}
        />
        {/* Top window drag bar & breadcrumbs */}
        <header
          style={{ gridArea: 'header', paddingLeft: isSidebarCollapsed && !IS_WINDOWS ? WINDOW_BUTTONS_WIDTH : undefined }}
          className="h-10 border-b border-zinc-800/80 surface-header flex items-center justify-between px-5 titlebar-drag-region window-controls-space select-none"
        >
          <div className="flex items-center gap-2 text-xs">
            <button
              ref={sidebarToggleRef}
              onClick={() => setIsSidebarCollapsed((prev) => !prev)}
              aria-label={isSidebarCollapsed ? 'Seitenleiste ausklappen' : 'Seitenleiste einklappen'}
              aria-expanded={!isSidebarCollapsed}
              aria-controls="main-navigation"
              className="p-1 rounded-lg hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 transition-colors no-drag cursor-pointer mr-1"
              title={`${isSidebarCollapsed ? 'Seitenleiste ausklappen' : 'Seitenleiste einklappen'} (${shortcutName('⌘B')})`}
            >
              <PanelLeft className="w-3.5 h-3.5" />
            </button>
            <span className="text-zinc-500 font-medium">Wayterm</span>
            <span className="text-zinc-700">/</span>
            <span className="text-zinc-200 font-medium">{tabTitles[currentTab]}</span>
          </div>
          <div className="flex items-center gap-3 no-drag">
            <button
              // The focus stays in the terminal, where the dialog gives it back to.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => setIsAppearanceOpen(true)}
              className="p-1 rounded-lg hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 transition-colors no-drag cursor-pointer"
              title={`Erscheinungsbild & Themes (${shortcutName('⌘,')})`}
              aria-label={`Erscheinungsbild & Themes (${shortcutName('⌘,')})`}
            >
              <Palette className="w-3.5 h-3.5" />
            </button>
            <button
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => setIsCommandPaletteOpen(true)}
              className="flex items-center gap-2 px-2.5 py-1 rounded-lg bg-zinc-800/80 hover:bg-zinc-700/80 border border-zinc-700/60 text-xs text-zinc-400 hover:text-zinc-200 transition-colors cursor-pointer"
              title={`Befehlspalette öffnen (${shortcutName('⌘K')})`}
            >
              <Search className="w-3.5 h-3.5 text-zinc-400" />
              <span>Befehl oder Host suchen...</span>
              <span className="px-1.5 py-0.5 rounded bg-zinc-900 border border-zinc-700 font-mono text-[10px] text-zinc-400">
                {shortcutName('⌘K')}
              </span>
            </button>

            <div className="flex items-center gap-2 text-[11px] text-zinc-500 font-mono">
              {currentTab === 'terminal' && sessions.length > 0 && (
                <span className="px-2 py-0.5 rounded-full bg-blue-500/10 text-blue-400 border border-blue-500/20 text-[10px]">
                  {sessions.length} {sessions.length === 1 ? 'Sitzung' : 'Sitzungen'}
                </span>
              )}
              {currentTab === 'hosts' && (
                <span>{hosts.length} {hosts.length === 1 ? 'Host' : 'Hosts'}</span>
              )}
            </div>
          </div>
        </header>
        {/* Viewport */}
        <main style={{ gridArea: 'main' }} className={`min-h-0 relative overflow-hidden ${currentTab === 'terminal' ? '' : 'surface-app'}`}>
          <div className={currentTab === 'dashboard' ? 'h-full w-full' : 'hidden'}>
            <ErrorBoundary area="Dashboard">
              <DashboardPage
                hosts={hosts}
                isActive={hasStarted && currentTab === 'dashboard'}
                connectedHostIds={connectedHostIds}
                withCredentials={withCredentials}
                onConnectTerminal={handleConnectTerminal}
                onNewHost={() => {
                  setCurrentTab('hosts');
                  openNewHostModal(false);
                }}
                onShowRefusedLogin={(loginId) => openLogins({ loginId, isRefused: true })}
                onShowToast={showToast}
              />
            </ErrorBoundary>
          </div>

          <div className={currentTab === 'hosts' ? 'h-full w-full overflow-y-auto' : 'hidden'}>
            <ErrorBoundary area="Host-Verwaltung">
              <HostManager
                hosts={hosts}
                keys={keys}
                logins={logins}
                loginsProblem={loginsProblem}
                onOpenLogins={(isNew) => openLogins(isNew ? {} : undefined)}
                searchQuery={searchQuery}
                onSearchQueryChange={setSearchQuery}
                isAddModalOpen={isAddHostModalOpen}
                setIsAddModalOpen={handleHostModalOpenChange}
                newHostRequestId={newHostRequestId}
                createAndConnect={createAndConnectHost}
                onSaveHost={handleSaveHostFromModal}
                onDeleteHost={handleDeleteHost}
                onConnectTerminal={handleConnectTerminal}
                onOpenSFTP={handleOpenSFTP}
                onOpenSCP={handleOpenSCP}
                onImportSshConfig={handleImportSshConfig}
                onOpenBackup={() => setIsBackupOpen(true)}
                onSaveHosts={handleSaveHosts}
                onConnectHosts={handleConnectHosts}
                onRunCommand={handleRunCommand}
                onOpenSerialModal={() => setIsSerialModalOpen(true)}
                tunnels={tunnels}
                onStartTunnel={handleStartTunnel}
                onStopTunnel={handleStopTunnel}
              />
            </ErrorBoundary>
          </div>

          <div className={currentTab === 'terminal' ? 'h-full w-full' : 'hidden'}>
            <ErrorBoundary area="Terminal">
              <TerminalView
                sessions={sessions}
                activeSessionId={activeSessionId}
                onSelectSession={handleSelectSession}
                detached={detached}
                onDetachSession={handleDetachSession}
                onAttachSession={handleAttachSession}
                onCloseSession={handleCloseTerminal}
                onRenameSession={handleRenameSession}
                onReconnectSession={handleReconnectSession}
                onDuplicateSession={handleDuplicateSession}
                onOpenCommandPalette={() => setIsCommandPaletteOpen(true)}
                onShowToast={showToast}
                hosts={hosts}
                onNewSessionFromHost={handleConnectTerminal}
                onNewLocalSession={handleConnectLocalTerminal}
                savedWorkspaces={savedWorkspaces}
                onOpenSavedWorkspace={handleOpenSavedWorkspace}
                onSavedWorkspaceRequest={setWorkspaceRequest}
                onOpenNewHostModal={() => openNewHostModal(true)}
                onOpenSerialConnectModal={() => setIsSerialModalOpen(true)}
                onOpenSFTPForHost={handleOpenSFTP}
                connectionStates={connectionStates}
                onCancelConnect={handleCancelConnect}
                terminalBridgeRef={terminalBridgeRef}
                isVisible={currentTab === 'terminal'}
                isCovered={isDialogOpen || !!loginDialog}
                terminalLook={terminalLook}
                onOpenAppearance={() => setIsAppearanceOpen(true)}
                onShowTerminal={() => setCurrentTab('terminal')}
                isMonitorOpen={isMonitorOpen}
                onToggleMonitor={toggleMonitor}
                withCredentials={withCredentials}
              />
            </ErrorBoundary>
          </div>

          <div className={currentTab === 'sftp' ? 'h-full w-full' : 'hidden'}>
            <ErrorBoundary area="SFTP-Explorer">
              <SFTPExplorer
                hosts={hosts}
                isActive={currentTab === 'sftp'}
                selectedHost={sftpSelectedHost}
                requestedPath={sftpPathRequest}
                onSelectHost={setSftpSelectedHost}
                withCredentials={withCredentials}
                onOpenTerminal={(host) => {
                  handleConnectTerminal(host);
                  setCurrentTab('terminal');
                }}
                onOpenSCP={(host) => {
                  setScpPreselectedHost(host);
                  setCurrentTab('scp');
                }}
              />
            </ErrorBoundary>
          </div>

          <div className={currentTab === 'scp' ? 'h-full w-full overflow-y-auto' : 'hidden'}>
            <ErrorBoundary area="SCP-Übertragung">
              <SCPBuilder
                hosts={hosts}
                preselectedHost={scpPreselectedHost}
                onExecuteSCP={handleExecuteSCP}
                withCredentials={withCredentials}
              />
            </ErrorBoundary>
          </div>

          <div className={currentTab === 'commands' ? 'h-full w-full' : 'hidden'}>
            <ErrorBoundary area="Sammelbefehl">
              <HostCommandRunner
                hosts={hosts}
                isActive={currentTab === 'commands'}
                request={commandRequest}
                withCredentials={withCredentials}
                onShowToast={showToast}
              />
            </ErrorBoundary>
          </div>

          <div className={currentTab === 'keys' ? 'h-full w-full overflow-y-auto' : 'hidden'}>
            <ErrorBoundary area="SSH-Schlüsselverwaltung">
              <KeyManager
                keys={keys}
                onRefresh={refreshKeys}
                onGenerateKey={handleGenerateKey}
                onDeleteKey={handleDeleteKey}
                onOpenFinder={handleOpenFinder}
                hosts={hosts}
                logins={logins}
                onSaveHost={handleSaveHost}
                withCredentials={withCredentials}
              />
            </ErrorBoundary>
          </div>
        </main>

        {/* Bottom Telemetry & Status Bar */}
        {(() => {
          const activeSession = sessions.find((s) => s.id === activeSessionId);
          return (
            <footer style={{ gridArea: 'footer' }} className="h-6 min-w-0 surface-chrome border-t border-zinc-800 flex items-center gap-4 px-3 text-[11px] font-mono text-zinc-400 select-none">
              {/* Gives way first: what is cut off here is also in the tab. */}
              <div className="flex-1 min-w-0 overflow-hidden whitespace-nowrap">
                {activeSession ? (
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className={`w-2 h-2 rounded-full shrink-0 ${
                        activeSession.connected ? 'bg-emerald-500' : connectionStates[activeSession.id] ? 'bg-amber-400' : 'bg-red-500'
                      }`}
                    />
                    <span className="font-semibold text-zinc-200 shrink-0">
                      {activeSession.type === 'ssh' ? (
                        'SSH-2.0'
                      ) : activeSession.type === 'serial' ? (
                        'Serial'
                      ) : (
                        'Local Shell'
                      )}
                    </span>
                    <span className="text-zinc-600">&bull;</span>
                    <span className="text-zinc-300 truncate" title={activeSession.title}>{activeSession.title}</span>
                    {activeSession.host && (
                      <>
                        <span className="text-zinc-600">&bull;</span>
                        <span
                          className="text-zinc-400 truncate"
                          title={`${activeSession.host.username}@${activeSession.host.hostname}:${activeSession.host.port}`}
                        >
                          {activeSession.host.username}@{activeSession.host.hostname}:{activeSession.host.port}
                        </span>
                        <span className="text-zinc-600 max-[1100px]:hidden">&bull;</span>
                        <span className="text-blue-400 shrink-0 max-[1100px]:hidden">
                          {activeSession.host.authType === 'key' ? 'Key-Auth' : 'Passwort'}
                        </span>
                      </>
                    )}
                    {activeSession.serialConfig && (
                      <>
                        <span className="text-zinc-600">&bull;</span>
                        <span className="text-amber-400 shrink-0">
                          {activeSession.serialConfig.baudRate} bps 8N1
                        </span>
                      </>
                    )}
                  </div>
                ) : (
                  <div className="flex items-center gap-2 text-zinc-500">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-500/80" />
                    <span>Bereit</span>
                    <span className="text-zinc-700">&bull;</span>
                    <span>Keine aktive Sitzung</span>
                  </div>
                )}
              </div>

              <div className="flex items-center gap-3 text-zinc-500 text-[10px] shrink-0">
                {tunnels.length > 0 && (
                  <>
                    <TunnelIndicator tunnels={tunnels} onStart={handleStartTunnel} onStop={handleStopTunnel} />
                    <span className="text-zinc-700">|</span>
                  </>
                )}
                <SystemLoadIndicator
                  session={currentTab === 'terminal' ? activeSession ?? null : null}
                  onToggleMonitor={currentTab === 'terminal' && activeSession?.host ? toggleMonitor : undefined}
                />
                <span className="text-zinc-700">|</span>
                {/* In a small window the session on the left needs the space. */}
                {currentTab === 'terminal' && activeSession && (
                  <span className="flex items-center gap-3 max-[1100px]:hidden">
                    <span className="text-zinc-400">UTF-8</span>
                    <span className="text-zinc-700">|</span>
                    <span className="text-zinc-400">LF</span>
                    <span className="text-zinc-700">|</span>
                  </span>
                )}
                <span className="text-zinc-400">Wayterm v{appVersion}</span>
                <span className="flex items-center gap-3 max-[1100px]:hidden">
                  <span className="text-zinc-700">|</span>
                  <span>{SYSTEM_WORDS.system}</span>
                </span>
              </div>
            </footer>
          );
        })()}
      </div>

      {loginDialog}

      {/* Serial Connection Configuration Modal */}
      <ErrorBoundary area="Serielle Verbindung" variant="overlay">
        <SerialConnectModal
          isOpen={isSerialModalOpen}
          onClose={() => setIsSerialModalOpen(false)}
          onConnect={handleConnectSerial}
        />
      </ErrorBoundary>

      {/* Command Palette (⌘K) */}
      <ErrorBoundary area="Befehlspalette" variant="overlay">
        <CommandPalette
          isOpen={isCommandPaletteOpen}
          onClose={() => setIsCommandPaletteOpen(false)}
          hosts={hosts}
          onConnectSSH={handleConnectTerminal}
          onConnectLocal={handleConnectLocalTerminal}
          onOpenSerialModal={() => setIsSerialModalOpen(true)}
          onSelectTab={setCurrentTab}
          activeSessions={sessions}
          onSelectSession={handleSelectSession}
          savedWorkspaces={savedWorkspaces}
          onOpenSavedWorkspace={handleOpenSavedWorkspace}
          onSaveWorkspace={() => setWorkspaceRequest({ action: 'save' })}
          onToggleMonitor={handleMonitorCommand}
          onOpenLogins={() => openLogins()}
          onOpenBackup={() => setIsBackupOpen(true)}
          onOpenAppearance={() => setIsAppearanceOpen(true)}
          appThemeId={appearance.appTheme}
          onSetAppTheme={(id) => {
            const theme = getAppTheme(id);
            updateAppearance({ ...appearance, appTheme: theme.id, accent: theme.defaultAccent });
          }}
        />
      </ErrorBoundary>

      {/* Appearance & Themes (⌘,) */}
      <ErrorBoundary area="Erscheinungsbild" variant="overlay">
        <AppearanceModal
          isOpen={isAppearanceOpen}
          appearance={appearance}
          onChange={updateAppearance}
          onClose={() => setIsAppearanceOpen(false)}
        />
      </ErrorBoundary>

      {/* Name of a tab group, or whether it may be replaced or deleted */}
      <ErrorBoundary area="Tab-Gruppen" variant="overlay">
        {workspaceRequest && (
          <SavedWorkspaceDialog
            request={workspaceRequest}
            workspaces={savedWorkspaces}
            openTabCount={sessions.length}
            onConfirm={handleSavedWorkspaceConfirm}
            onClose={() => setWorkspaceRequest(null)}
          />
        )}
      </ErrorBoundary>

      {/* Login data that several hosts share */}
      <ErrorBoundary area="Zugangsdaten" variant="overlay">
        {loginsRequest && (
          <LoginsDialog
            logins={logins}
            hosts={hosts}
            keys={keys}
            problem={loginsProblem}
            start={loginsRequest.start}
            onSave={handleSaveLogin}
            onDelete={handleDeleteLogin}
            onClose={() => setLoginsRequest(null)}
          />
        )}
      </ErrorBoundary>

      {/* Export and import of hosts and settings */}
      <ErrorBoundary area="Sicherung" variant="overlay">
        <BackupModal
          isOpen={isBackupOpen}
          hosts={hosts}
          logins={logins}
          onClose={() => setIsBackupOpen(false)}
          onImported={(imported, importedLogins) => {
            loginsRef.current = importedLogins;
            setLogins(importedLogins);
            updateHosts(imported);
          }}
          onShowToast={showToast}
        />
      </ErrorBoundary>

      {/* Toast Notification Container */}
      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
};
