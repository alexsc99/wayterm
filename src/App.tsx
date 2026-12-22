import React, { useState, useEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import { version as appVersion } from '../package.json';
import { SSHHost, SSHKeyFile, SSHSession, SerialConfig, TerminalSessionType } from './types';
import { Navigation, ActiveTab } from './components/Navigation';
import { HostManager } from './components/HostManager';
import { KeyManager } from './components/KeyManager';
import { TerminalView, TerminalBridge, SessionReconnectState } from './components/TerminalView';
import { SFTPExplorer } from './components/SFTPExplorer';
import { SCPBuilder } from './components/SCPBuilder';
import { SerialConnectModal } from './components/SerialConnectModal';
import { CommandPalette } from './components/CommandPalette';
import { AppearanceModal } from './components/AppearanceModal';
import { ToastContainer, ToastItem } from './components/Toast';
import { ErrorBoundary } from './components/ErrorBoundary';
import { Search, Activity, Wifi, Terminal, Cable, Laptop, PanelLeft, Palette } from 'lucide-react';
import { loadTerminalSettings } from './utils/terminalSettings';
import { getAppTheme } from './utils/appThemes';
import { findMissingPassword, isAuthError } from './utils/credentials';
import { describeImport, selectNewHosts } from './utils/sshConfigImport';
import { useAppearance } from './hooks/useAppearance';
import { useCredentialPrompt } from './hooks/useCredentialPrompt';

const OPEN_SESSIONS_STORAGE_KEY = 'putty_plus_open_sessions';
const SIDEBAR_COLLAPSED_STORAGE_KEY = 'putty_plus_sidebar_collapsed';
const AUTO_RECONNECT_DELAYS_S = [2, 4, 8, 16, 30];
const AUTO_RECONNECT_MAX_ATTEMPTS = 10;
// Retrying cannot fix an unconfirmed or broken host key.
const HOST_KEY_ERROR_PATTERN = /Host-Schlüssel|Host-Key/;

/** Tab list entry in localStorage: references only (never host objects or secrets). */
interface PersistedSession {
  type: TerminalSessionType;
  hostId?: string;
  serialConfig?: SerialConfig;
  title: string;
  titleLocked?: boolean;
  /** Id under which the tab's scrollback snapshot was stored on quit. */
  snapshotId?: string;
}

interface PersistedSessionList {
  sessions: PersistedSession[];
  activeIndex: number;
}

const newSessionId = (prefix: 'local' | 'serial' | 'term') =>
  `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

const persistOpenSessions = (sessions: SSHSession[], activeSessionId: string | null) => {
  try {
    if (!loadTerminalSettings().restoreSessions) {
      localStorage.removeItem(OPEN_SESSIONS_STORAGE_KEY);
      return;
    }
    const list: PersistedSessionList = {
      sessions: sessions.map((session) => ({
        type: session.type,
        title: session.title,
        titleLocked: session.titleLocked || undefined,
        snapshotId: session.id,
        hostId: session.type === 'ssh' ? session.host?.id : undefined,
        serialConfig: session.type === 'serial' ? session.serialConfig : undefined,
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
      if (!entry || typeof entry.title !== 'string') return null;
      const common = {
        title: entry.title,
        ...(entry.titleLocked === true ? { titleLocked: true } : {}),
        ...(typeof entry.snapshotId === 'string' ? { snapshotId: entry.snapshotId } : {}),
      };
      if (entry.type === 'local') return { type: entry.type, ...common };
      if (entry.type === 'ssh' && typeof entry.hostId === 'string') {
        return { type: entry.type, ...common, hostId: entry.hostId };
      }
      if (
        entry.type === 'serial' &&
        typeof entry.serialConfig?.path === 'string' &&
        typeof entry.serialConfig.baudRate === 'number'
      ) {
        return { type: entry.type, ...common, serialConfig: entry.serialConfig };
      }
      return null;
    });
    return { sessions, activeIndex: typeof parsed.activeIndex === 'number' ? parsed.activeIndex : -1 };
  } catch {
    return null;
  }
};

export const App: React.FC = () => {
  const [currentTab, setCurrentTab] = useState<ActiveTab>('hosts');
  const [hosts, setHosts] = useState<SSHHost[]>([]);
  const [keys, setKeys] = useState<SSHKeyFile[]>([]);
  const [sessions, setSessions] = useState<SSHSession[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  // Mirrors for listeners/timers registered once; handleCloseTerminal also prunes sessionsRef eagerly.
  const hostsRef = useRef(hosts);
  hostsRef.current = hosts;
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const terminalBridgeRef = useRef<TerminalBridge | null>(null);
  const [reconnectStates, setReconnectStates] = useState<Record<string, SessionReconnectState>>({});
  const reconnectJobsRef = useRef(
    new Map<string, { attempt: number; timer: ReturnType<typeof setTimeout> | null; inFlight: boolean }>()
  );
  // Port-forward toasts already shown per session connection (`forwardId:state`).
  const forwardToastsRef = useRef(new Map<string, Set<string>>());
  const restoreStateRef = useRef<'pending' | 'running' | 'done'>('pending');

  // Modal & Selection state
  const [isAddHostModalOpen, setIsAddHostModalOpen] = useState(false);
  const [createAndConnectHost, setCreateAndConnectHost] = useState(false);
  const [newHostRequestId, setNewHostRequestId] = useState(0);
  const hostModalRequestRef = useRef(0);
  const [isSerialModalOpen, setIsSerialModalOpen] = useState(false);
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false);
  const { appearance, updateAppearance, terminalTheme } = useAppearance();
  const [isAppearanceOpen, setIsAppearanceOpen] = useState(false);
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

  const showToast = (
    message: string,
    type: 'success' | 'error' | 'warning' | 'info' = 'info',
    duration = 4500
  ) => {
    const id = `toast_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    setToasts((prev) => [...prev, { id, type, message, duration }]);
  };

  const dismissToast = (id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  };
  const { withCredentials, credentialPrompt } = useCredentialPrompt(hostsRef, (host) => handleSaveHost(host));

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
      setHosts(loadedHosts);
      void restoreOpenSessions(loadedHosts);
      const loadedKeys = await window.electronAPI.listKeys();
      if (Array.isArray(loadedKeys)) setKeys(loadedKeys);
    } catch (err) {
      console.error('Fehler beim Laden der Daten:', err);
      showToast('Hostdaten konnten nicht sicher geladen oder migriert werden. Vorhandene Daten bleiben erhalten.', 'error', 10000);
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
  const handleSaveHost = async (host: SSHHost): Promise<boolean> => {
    try {
      if (!window.electronAPI) throw new Error('Hostspeicher nicht verfügbar.');
      if (localStorage.getItem('terminus_hosts') !== null) throw new Error('Die Migration der alten Hostdaten ist noch nicht abgeschlossen.');
      const updated = await window.electronAPI.saveHost(host);
      setHosts(updated);
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      showToast(`Host konnte nicht gespeichert werden: ${message}`, 'error', 10000);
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
      void handleConnectTerminal(host);
    }
    return saved;
  };

  const handleDeleteHost = async (id: string) => {
    if (!confirm('Diesen Host wirklich löschen?')) return;
    try {
      if (!window.electronAPI) throw new Error('Hostspeicher nicht verfügbar.');
      if (localStorage.getItem('terminus_hosts') !== null) throw new Error('Die Migration der alten Hostdaten ist noch nicht abgeschlossen.');
      const updated = await window.electronAPI.deleteHost(id);
      setHosts(updated);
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
      for (const { host } of newEntries) setHosts(await window.electronAPI.saveHost(host));
      alert(describeImport(newEntries));
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      alert(`Fehler beim Einlesen von ~/.ssh/config: ${message}`);
    }
  };

  // Terminal Sessions
  const removeTerminalSession = (sessionId: string) => {
    forwardToastsRef.current.delete(sessionId);
    setSessions((prev) => {
      const next = prev.filter((session) => session.id !== sessionId);
      setActiveSessionId((current) =>
        next.some((session) => session.id === current)
          ? current
          : next.length > 0 ? next[next.length - 1].id : null
      );
      return next;
    });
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
    try {
      await withCredentials(host, (current) => connectInNewTab(current, cwd));
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err || '');
      showToast(`SSH-Verbindung fehlgeschlagen: ${message}`, 'error');
    }
  };

  const handleConnectLocalTerminal = () => void startLocalTerminal();

  const startLocalTerminal = async (cwd?: string) => {
    const sessionId = newSessionId('local');
    const newSession: SSHSession = {
      id: sessionId,
      type: 'local',
      connected: false,
      title: 'MacBook (zsh)',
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

  /** The tab only stays open if the connection succeeds. */
  const connectInNewTab = async (host: SSHHost, cwd?: string): Promise<true | null> => {
    const sessionId = newSessionId('term');
    const newSession: SSHSession = {
      id: sessionId,
      type: 'ssh',
      host,
      connected: false,
      title: host.label || host.hostname,
    };

    setSessions((prev) => [...prev, newSession]);
    setActiveSessionId(sessionId);
    setCurrentTab('terminal');
    if (!window.electronAPI) return null;
    try {
      await window.electronAPI.connectSSH(sessionId, host, 80, 24, { cwd });
    } catch (err: unknown) {
      removeTerminalSession(sessionId);
      throw err;
    }
    setSessions((prev) =>
      prev.map((s) => (s.id === sessionId ? { ...s, connected: true } : s))
    );
    return true;
  };

  /** Directory the shell of a session last reported (OSC 7); reconnects start there again. */
  const reportedCwd = (sessionId: string) => terminalBridgeRef.current?.getCwd(sessionId) ?? undefined;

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
    stopAutoReconnect(sessionId);
    // Prune eagerly: the ssh:closed caused by this disconnect must never look like a drop.
    sessionsRef.current = sessionsRef.current.filter((s) => s.id !== sessionId);
    if (target) disconnectSessionBackend(target);
    removeTerminalSession(sessionId);
  };

  const handleReconnectSession = async (sessionId: string, cols = 80, rows = 24) => {
    const target = sessionsRef.current.find((s) => s.id === sessionId);
    if (!target || !window.electronAPI) return;
    // Manual reconnect replaces auto-reconnect; the backend cancels any handshake still pending for this id.
    stopAutoReconnect(sessionId);
    if (target.type === 'ssh') {
      if (target.host) await reconnectSSHSession(target, target.host, cols, rows);
      return;
    }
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
      showToast(`Sitzung "${target.title}" neu verbunden.`, 'success', 2500);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      showToast(`Neuverbindung fehlgeschlagen: ${message}`, 'error');
    }
  };

  // Reconnects an existing SSH tab in place, prompting for credentials when needed.
  const reconnectSSHSession = async (target: SSHSession, host: SSHHost, cols: number, rows: number) => {
    const api = window.electronAPI;
    if (!api) return;
    const isOpen = () => sessionsRef.current.some((s) => s.id === target.id);
    try {
      const connected = await withCredentials(host, async (current) => {
        if (!isOpen()) return null;
        await api.connectSSH(target.id, current, cols, rows, { cwd: reportedCwd(target.id) });
        if (!isOpen()) {
          void api.disconnectSSH(target.id);
          return null;
        }
        // Keep entered credentials in memory so later (auto-)reconnects do not prompt again.
        setSessions((prev) =>
          prev.map((s) => (s.id === target.id ? { ...s, host: current, connected: true } : s))
        );
        return true;
      });
      if (connected) showToast(`Sitzung "${target.title}" neu verbunden.`, 'success', 2500);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      showToast(`Neuverbindung fehlgeschlagen: ${message}`, 'error');
    }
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
  // Job present = loop active. Timer pending = waiting; inFlight = connectSSH running.
  // Ends on success, tab close, manual reconnect/cancel, auth/host-key error, or after the last attempt.
  const setReconnectState = (sessionId: string, state: SessionReconnectState | null) => {
    setReconnectStates((prev) => {
      if (state) return { ...prev, [sessionId]: state };
      if (!(sessionId in prev)) return prev;
      const next = { ...prev };
      delete next[sessionId];
      return next;
    });
  };

  const stopAutoReconnect = (sessionId: string) => {
    const job = reconnectJobsRef.current.get(sessionId);
    if (!job) return;
    clearTimeout(job.timer ?? undefined);
    reconnectJobsRef.current.delete(sessionId);
    setReconnectState(sessionId, null);
  };

  const scheduleReconnectAttempt = (sessionId: string, reason: string) => {
    const job = reconnectJobsRef.current.get(sessionId);
    if (!job) return;
    const bridge = terminalBridgeRef.current;
    if (!loadTerminalSettings().autoReconnect) {
      stopAutoReconnect(sessionId);
      bridge?.writeNotice(sessionId, `${reason} – automatische Neuverbindung ist deaktiviert.`, 'warning');
      return;
    }
    if (job.attempt >= AUTO_RECONNECT_MAX_ATTEMPTS) {
      stopAutoReconnect(sessionId);
      bridge?.writeNotice(
        sessionId,
        `${reason} – automatische Neuverbindung nach ${AUTO_RECONNECT_MAX_ATTEMPTS} Versuchen beendet. „Neu verbinden“ für einen weiteren Versuch.`,
        'error'
      );
      return;
    }
    const delay = AUTO_RECONNECT_DELAYS_S[Math.min(job.attempt, AUTO_RECONNECT_DELAYS_S.length - 1)];
    const attempt = job.attempt + 1;
    bridge?.writeNotice(
      sessionId,
      `${reason} – neuer Versuch in ${delay} s (${attempt}/${AUTO_RECONNECT_MAX_ATTEMPTS}) …`,
      'warning'
    );
    setReconnectState(sessionId, {
      attempt,
      maxAttempts: AUTO_RECONNECT_MAX_ATTEMPTS,
      phase: 'waiting',
      delaySeconds: delay,
    });
    job.timer = setTimeout(() => {
      job.timer = null;
      void runReconnectAttempt(sessionId);
    }, delay * 1000);
  };

  const runReconnectAttempt = async (sessionId: string) => {
    const job = reconnectJobsRef.current.get(sessionId);
    if (!job || job.inFlight) return;
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = null;
    }
    const session = sessionsRef.current.find((s) => s.id === sessionId);
    const api = window.electronAPI;
    if (!session?.host || !api) {
      stopAutoReconnect(sessionId);
      return;
    }
    if (!navigator.onLine) {
      // Waiting for the network does not consume an attempt; the `online` event resumes the loop.
      setReconnectState(sessionId, {
        attempt: job.attempt + 1,
        maxAttempts: AUTO_RECONNECT_MAX_ATTEMPTS,
        phase: 'offline',
      });
      return;
    }
    job.attempt += 1;
    job.inFlight = true;
    setReconnectState(sessionId, {
      attempt: job.attempt,
      maxAttempts: AUTO_RECONNECT_MAX_ATTEMPTS,
      phase: 'connecting',
    });
    const size = terminalBridgeRef.current?.getSize(sessionId);
    try {
      await api.connectSSH(sessionId, session.host, size?.cols ?? 80, size?.rows ?? 24, { cwd: reportedCwd(sessionId) });
      // Superseded by tab close/cancel (backend handshake aborted) or a manual reconnect that owns the id now.
      if (reconnectJobsRef.current.get(sessionId) !== job) return;
      stopAutoReconnect(sessionId);
      setSessions((prev) =>
        prev.map((s) => (s.id === sessionId ? { ...s, connected: true } : s))
      );
      terminalBridgeRef.current?.writeNotice(sessionId, 'Verbindung wiederhergestellt.', 'success');
    } catch (err: unknown) {
      if (reconnectJobsRef.current.get(sessionId) !== job) return;
      job.inFlight = false;
      const message = err instanceof Error ? err.message : String(err);
      if (isAuthError(message) || HOST_KEY_ERROR_PATTERN.test(message)) {
        stopAutoReconnect(sessionId);
        terminalBridgeRef.current?.writeNotice(
          sessionId,
          `${message} – automatische Neuverbindung beendet. „Neu verbinden“ für einen weiteren Versuch.`,
          'error'
        );
        showToast(`Automatische Neuverbindung für "${session.title}" beendet: ${message}`, 'error', 8000);
        return;
      }
      scheduleReconnectAttempt(sessionId, `Neuverbindung fehlgeschlagen: ${message}`);
    }
  };

  const handleCancelAutoReconnect = (sessionId: string) => {
    const job = reconnectJobsRef.current.get(sessionId);
    if (!job) return;
    // Abort a running handshake so a late success cannot silently revive the session.
    if (job.inFlight) void window.electronAPI?.disconnectSSH(sessionId);
    stopAutoReconnect(sessionId);
    terminalBridgeRef.current?.writeNotice(sessionId, 'Automatische Neuverbindung abgebrochen.', 'warning');
  };

  const handleSSHClosed = (sessionId: string, exitCode?: number) => {
    forwardToastsRef.current.delete(sessionId);
    // Tab already gone: closed by the user (Cmd+W, close button), not a drop.
    const session = sessionsRef.current.find((s) => s.id === sessionId);
    if (!session) return;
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
    if (!session.connected || !session.host || reconnectJobsRef.current.has(sessionId)) return;
    if (!loadTerminalSettings().autoReconnect || findMissingPassword(session.host, hostsRef.current)) return;
    reconnectJobsRef.current.set(sessionId, { attempt: 0, timer: null, inFlight: false });
    scheduleReconnectAttempt(sessionId, 'Verbindung getrennt');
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
        if (!entry) continue;
        const common = { connected: false, title: entry.title, ...(entry.titleLocked ? { titleLocked: true } : {}) };
        let session: SSHSession | null = null;
        if (entry.type === 'local') {
          session = { id: newSessionId('local'), type: 'local', ...common };
        } else if (entry.type === 'serial' && entry.serialConfig) {
          session = { id: newSessionId('serial'), type: 'serial', serialConfig: entry.serialConfig, ...common };
        } else {
          // Deleted hosts are skipped.
          const host = loadedHosts.find((h) => h.id === entry.hostId);
          if (host) session = { id: newSessionId('term'), type: 'ssh', host, ...common };
        }
        if (!session) continue;
        restored.push(session);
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
    if (restored.length === 0 || !api) return;

    // Commit synchronously so TerminalView creates terminals and data listeners before backends emit output.
    flushSync(() => {
      setSessions((prev) => [...restored, ...prev]);
      setActiveSessionId(activeId ?? restored[restored.length - 1].id);
      setCurrentTab('terminal');
    });
    for (const [sessionId, content] of snapshots) {
      terminalBridgeRef.current?.writeSnapshot(sessionId, content);
      terminalBridgeRef.current?.writeNotice(sessionId, 'Inhalt der letzten Sitzung wiederhergestellt', 'info');
    }

    let failed = 0;
    await Promise.all(
      restored.map(async (session) => {
        const size = terminalBridgeRef.current?.getSize(session.id);
        const cols = size?.cols ?? 80;
        const rows = size?.rows ?? 24;
        try {
          if (session.type === 'local') {
            await api.connectLocalTerm(session.id, cols, rows, { shellIntegration: settings.shellIntegration });
          } else if (session.type === 'serial' && session.serialConfig) {
            await api.connectSerial(session.id, session.serialConfig);
          } else if (session.host) {
            if (findMissingPassword(session.host, loadedHosts)) {
              terminalBridgeRef.current?.writeNotice(
                session.id,
                'Passwort erforderlich – „Neu verbinden“ klicken, um die Sitzung zu öffnen.',
                'warning'
              );
              return;
            }
            await api.connectSSH(session.id, session.host, cols, rows);
          }
          if (!sessionsRef.current.some((s) => s.id === session.id)) {
            disconnectSessionBackend(session);
            return;
          }
          setSessions((prev) =>
            prev.map((s) => (s.id === session.id ? { ...s, connected: true } : s))
          );
        } catch (err: unknown) {
          if (!sessionsRef.current.some((s) => s.id === session.id)) return;
          failed += 1;
          const message = err instanceof Error ? err.message : String(err);
          terminalBridgeRef.current?.writeNotice(
            session.id,
            `Wiederherstellung fehlgeschlagen: ${message} – „Neu verbinden“ für einen weiteren Versuch.`,
            'error'
          );
        }
      })
    );
    if (failed > 0) {
      showToast(
        failed === 1
          ? '1 wiederhergestellte Sitzung konnte nicht verbunden werden.'
          : `${failed} wiederhergestellte Sitzungen konnten nicht verbunden werden.`,
        'warning'
      );
    }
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

  // Auto-reconnect: retry at once when the network returns; drop timers on unmount.
  useEffect(() => {
    const jobs = reconnectJobsRef.current;
    const handleOnline = () => {
      for (const [sessionId, job] of Array.from(jobs)) {
        if (!job.inFlight) void runReconnectAttempt(sessionId);
      }
    };
    window.addEventListener('online', handleOnline);
    return () => {
      window.removeEventListener('online', handleOnline);
      jobs.forEach((job) => clearTimeout(job.timer ?? undefined));
      jobs.clear();
    };
  }, []);

  // Persist the open tab list once restoring is settled (never before, or the saved list would be wiped).
  useEffect(() => {
    if (restoreStateRef.current === 'done') persistOpenSessions(sessions, activeSessionId);
  }, [sessions, activeSessionId]);

  // Also on quit, so toggling the setting with tabs open takes effect.
  useEffect(() => {
    const handleBeforeUnload = () => {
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
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, []);

  // Port-forward status toasts: at most one per forward and state per connection.
  useEffect(() => {
    const unsubscribe = window.electronAPI?.onSSHForwardStatus?.((event) => {
      const session = sessionsRef.current.find((s) => s.id === event.sessionId);
      if (!session) return;
      const shown = forwardToastsRef.current.get(event.sessionId) ?? new Set<string>();
      const key = `${event.forwardId}:${event.state}`;
      if (shown.has(key)) return;
      shown.add(key);
      forwardToastsRef.current.set(event.sessionId, shown);
      const forward = session.host?.portForwards?.find((f) => f.id === event.forwardId);
      let label = 'Portweiterleitung';
      if (forward) {
        const bind =
          forward.bindAddress && forward.bindAddress !== '127.0.0.1'
            ? `${forward.bindAddress}:${forward.bindPort}`
            : String(forward.bindPort);
        label =
          forward.type === 'dynamic'
            ? `-D ${bind} (SOCKS5)`
            : `${forward.type === 'local' ? '-L' : '-R'} ${bind} → ${forward.targetHost ?? '?'}:${forward.targetPort ?? '?'}`;
      }
      if (event.state === 'error') {
        showToast(
          `Weiterleitung fehlgeschlagen (${label})${event.message ? `: ${event.message}` : ''}`,
          'error',
          8000
        );
      } else {
        showToast(`Weiterleitung aktiv: ${label}`, 'info', 3000);
      }
    });
    return () => unsubscribe?.();
  }, []);
  // Remember the sidebar state across launches
  useEffect(() => {
    try {
      localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, String(isSidebarCollapsed));
    } catch {
      // Storage unavailable: the sidebar state simply is not remembered.
    }
  }, [isSidebarCollapsed]);

  // Global Mac shortcuts: Cmd+T for new terminal tab, Cmd+W to close active terminal tab
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // ⌘, must also work while the terminal's hidden textarea has focus.
      if (e.metaKey && !e.shiftKey && !e.altKey && e.code === 'Comma') {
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
      if (e.metaKey && e.shiftKey && e.code === 'KeyP') {
        e.preventDefault();
        setIsCommandPaletteOpen((prev) => !prev);
      } else if (e.metaKey && !e.shiftKey && e.code === 'KeyK') {
        e.preventDefault();
        setIsCommandPaletteOpen((prev) => !prev);
      } else if (e.metaKey && e.code === 'KeyB') {
        e.preventDefault();
        setIsSidebarCollapsed((prev) => !prev);
      } else if (e.metaKey && e.code === 'KeyT') {
        e.preventDefault();
        handleConnectLocalTerminal();
      } else if (e.metaKey && e.code === 'KeyW' && currentTab === 'terminal' && activeSessionId) {
        e.preventDefault();
        handleCloseTerminal(activeSessionId);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [currentTab, activeSessionId, sessions]);

  // SFTP & SCP
  const handleOpenSFTP = (host: SSHHost, path?: string) => {
    setSftpSelectedHost(host);
    setSftpPathRequest(path ? { hostId: host.id, path, nonce: Date.now() } : null);
    setCurrentTab('sftp');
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

  const handleDeleteKey = async (keyPath: string) => {
    if (!confirm('Diesen Schlüssel wirklich aus ~/.ssh löschen?')) return;
    if (window.electronAPI) {
      try {
        await window.electronAPI.deleteKey(keyPath);
        await refreshKeys();
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        alert(`Fehler beim Löschen: ${message}`);
      }
    }
  };

  const handleOpenFinder = (filePath?: string) => {
    if (window.electronAPI) {
      window.electronAPI.openInFinder(filePath);
    }
  };

  const tabTitles: Record<ActiveTab, string> = {
    hosts: 'SSH-Hosts & Server',
    terminal: 'Terminal',
    sftp: 'SFTP Dateimanager',
    scp: 'SCP Befehlsgenerator',
    keys: 'SSH-Schlüsselverwaltung (~/.ssh)',
  };

  return (
    <div className="h-screen w-screen flex flex-row bg-zinc-950 overflow-hidden select-none">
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
        onToggleCollapse={() => setIsSidebarCollapsed((prev) => !prev)}
        onOpenAppearance={() => setIsAppearanceOpen(true)}
      />
      {/* Main Content Area */}
      <div className="flex-1 flex flex-col h-screen overflow-hidden min-w-0 bg-zinc-950">
        {/* Top window drag bar & breadcrumbs */}
        <header className="h-10 shrink-0 border-b border-zinc-800/80 bg-zinc-900/40 flex items-center justify-between px-5 titlebar-drag-region select-none">
          <div className="flex items-center gap-2 text-xs">
            <button
              onClick={() => setIsSidebarCollapsed((prev) => !prev)}
              className="p-1 rounded-lg hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 transition-colors no-drag cursor-pointer mr-1"
              title={isSidebarCollapsed ? 'Seitenleiste ausklappen (⌘B)' : 'Seitenleiste einklappen (⌘B)'}
            >
              <PanelLeft className="w-3.5 h-3.5" />
            </button>
            <span className="text-zinc-500 font-medium">Wayterm</span>
            <span className="text-zinc-700">/</span>
            <span className="text-zinc-200 font-medium">{tabTitles[currentTab]}</span>
          </div>
          <div className="flex items-center gap-3 no-drag">
            <button
              onClick={() => setIsAppearanceOpen(true)}
              className="p-1 rounded-lg hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 transition-colors no-drag cursor-pointer"
              title="Erscheinungsbild & Themes (⌘,)"
              aria-label="Erscheinungsbild & Themes (⌘,)"
            >
              <Palette className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={() => setIsCommandPaletteOpen(true)}
              className="flex items-center gap-2 px-2.5 py-1 rounded-lg bg-zinc-800/80 hover:bg-zinc-700/80 border border-zinc-700/60 text-xs text-zinc-400 hover:text-zinc-200 transition-colors cursor-pointer"
              title="Befehlspalette öffnen (⌘K)"
            >
              <Search className="w-3.5 h-3.5 text-zinc-400" />
              <span>Befehl oder Host suchen...</span>
              <span className="px-1.5 py-0.5 rounded bg-zinc-900 border border-zinc-700 font-mono text-[10px] text-zinc-400">
                ⌘K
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
        <main className="flex-1 min-h-0 relative overflow-hidden">
          <div className={currentTab === 'hosts' ? 'h-full w-full overflow-y-auto' : 'hidden'}>
            <ErrorBoundary area="Host-Verwaltung">
              <HostManager
                hosts={hosts}
                keys={keys}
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
                onOpenSerialModal={() => setIsSerialModalOpen(true)}
              />
            </ErrorBoundary>
          </div>

          <div className={currentTab === 'terminal' ? 'h-full w-full' : 'hidden'}>
            <ErrorBoundary area="Terminal">
              <TerminalView
                sessions={sessions}
                activeSessionId={activeSessionId}
                onSelectSession={setActiveSessionId}
                onCloseSession={handleCloseTerminal}
                onRenameSession={handleRenameSession}
                onReconnectSession={handleReconnectSession}
                onDuplicateSession={handleDuplicateSession}
                onOpenCommandPalette={() => setIsCommandPaletteOpen(true)}
                onShowToast={showToast}
                hosts={hosts}
                onNewSessionFromHost={handleConnectTerminal}
                onNewLocalSession={handleConnectLocalTerminal}
                onOpenNewHostModal={() => openNewHostModal(true)}
                onOpenSerialConnectModal={() => setIsSerialModalOpen(true)}
                onOpenSFTPForHost={handleOpenSFTP}
                reconnectStates={reconnectStates}
                onCancelAutoReconnect={handleCancelAutoReconnect}
                terminalBridgeRef={terminalBridgeRef}
                isVisible={currentTab === 'terminal'}
                terminalTheme={terminalTheme}
                onOpenAppearance={() => setIsAppearanceOpen(true)}
                onShowTerminal={() => setCurrentTab('terminal')}
              />
            </ErrorBoundary>
          </div>

          <div className={currentTab === 'sftp' ? 'h-full w-full' : 'hidden'}>
            <ErrorBoundary area="SFTP-Explorer">
              <SFTPExplorer
                hosts={hosts}
                isActive={currentTab === 'sftp'}
                selectedHost={sftpSelectedHost || (hosts[0] || null)}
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
                preselectedHost={scpPreselectedHost || (hosts[0] || null)}
                onExecuteSCP={handleExecuteSCP}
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
              />
            </ErrorBoundary>
          </div>
        </main>

        {/* Bottom Telemetry & Status Bar */}
        {(() => {
          const activeSession = sessions.find((s) => s.id === activeSessionId);
          return (
            <footer className="h-6 shrink-0 bg-zinc-900 border-t border-zinc-800 flex items-center justify-between px-3 text-[11px] font-mono text-zinc-400 select-none z-10">
              <div className="flex items-center gap-2.5 truncate max-w-[65%]">
                {activeSession ? (
                  <div className="flex items-center gap-2 truncate">
                    <span
                      className={`w-2 h-2 rounded-full shrink-0 ${
                        activeSession.connected ? 'bg-emerald-500' : 'bg-red-500'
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
                    <span className="text-zinc-300 truncate">{activeSession.title}</span>
                    {activeSession.host && (
                      <>
                        <span className="text-zinc-600">&bull;</span>
                        <span className="text-zinc-400 truncate">
                          {activeSession.host.username}@{activeSession.host.hostname}:{activeSession.host.port}
                        </span>
                        <span className="text-zinc-600">&bull;</span>
                        <span className="text-blue-400 shrink-0">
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
                {currentTab === 'terminal' && activeSession && (
                  <>
                    <span className="text-zinc-400">UTF-8</span>
                    <span className="text-zinc-700">|</span>
                    <span className="text-zinc-400">LF</span>
                    <span className="text-zinc-700">|</span>
                  </>
                )}
                <span className="text-zinc-400">Wayterm v{appVersion}</span>
                <span className="text-zinc-700">|</span>
                <span>macOS arm64</span>
              </div>
            </footer>
          );
        })()}
      </div>

      {credentialPrompt}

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
          onSelectSession={setActiveSessionId}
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

      {/* Toast Notification Container */}
      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
};
