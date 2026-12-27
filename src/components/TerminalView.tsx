import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { SearchAddon } from '@xterm/addon-search';
import type { TerminalLook } from '../utils/background';
import '@xterm/xterm/css/xterm.css';
import { SSHSession, SSHHost, CommandSnippet } from '../types';
import { extractSnippetVariables, loadSnippets, saveSnippets, type SnippetVariable } from '../utils/snippets';
import { loadHighlightRules, saveHighlightRules, type HighlightRule } from '../utils/highlightRules';
import { formatDuration, showDesktopNotification } from '../utils/desktopNotification';
import { currentHost, productionNames } from '../utils/hostMarks';
import type { SavedWorkspace } from '../utils/savedWorkspaces';
import { TerminalSettingsPopover } from './TerminalSettingsPopover';
import { TerminalSnippetsPopover } from './TerminalSnippetsPopover';
import { TerminalContextMenu } from './TerminalContextMenu';
import { MultilinePasteModal } from './MultilinePasteModal';
import { SnippetVariablesModal } from './SnippetVariablesModal';
import { HighlightRulesModal } from './HighlightRulesModal';
import type { Pane, SessionConnectionState, SessionMeta, ShowToast, TerminalBridge, TerminalInstance, Workspace } from './terminal/model';
import type { FinishedCommand } from './terminal/shellIntegration';
import { TerminalTabBar } from './terminal/TerminalTabBar';
import { TerminalToolbar } from './terminal/TerminalToolbar';
import { NewSessionMenu } from './terminal/NewSessionMenu';
import { SavedWorkspacesMenu, type SavedWorkspaceRequest } from './terminal/SavedWorkspacesMenu';
import { TerminalSearchOverlay } from './terminal/TerminalSearchOverlay';
import { SessionPane } from './terminal/SessionPane';
import { DetachedTerminal, type TerminalWindowActions } from './terminal/DetachedTerminal';
import { INITIAL_WORKSPACE } from './terminal/workspace';
import { EmptyPane, PaneHeader, SplitDivider } from './terminal/SplitPanes';
import { BroadcastPopover } from './terminal/BroadcastPopover';
import { CommandEditorPanel } from './terminal/CommandEditorPanel';
import { useSplitWorkspace } from '../hooks/useSplitWorkspace';
import { useSessionRename } from '../hooks/useSessionRename';
import { useTerminalPreferences } from '../hooks/useTerminalPreferences';
import { useTerminalSearch } from '../hooks/useTerminalSearch';
import { useAnchoredMenu } from '../hooks/useAnchoredMenu';
import { FORCE_SELECTION_KEY } from './terminal/selectionCopy';
import { useTerminalClipboard } from '../hooks/useTerminalClipboard';
import { useTerminalInstances } from '../hooks/useTerminalInstances';
import { useTerminalShortcuts, type TerminalKeyActions } from '../hooks/useTerminalShortcuts';
import { useTerminalWindows } from '../hooks/useTerminalWindows';
import type { WithCredentials } from '../hooks/useLoginDialogs';
import { SETTINGS_IMPORTED_EVENT } from '../utils/settingsImport';
import type { WindowPlacement } from '../utils/terminalWindow';
import { ServerMonitorPanel } from './monitor/ServerMonitorPanel';

/** Minimum gap between two notifications of the same highlight trigger in one session. */
const TRIGGER_COOLDOWN_MS = 10_000;

/** Height of the header of a window with a single terminal (DetachedTerminal.tsx). */
const WINDOW_HEADER_HEIGHT = 40;
/** From the corner of such a window to the pointer that has dragged a tab there: in the middle of the header. */
const GRAB_POINT = { x: 160, y: 20 };
/** There are no panes in such a window. */
const NO_PANES: { current: Workspace } = { current: INITIAL_WORKSPACE };

/** Command editor history bucket: per saved host, per serial port, one for all local shells. */
const historyKeyFor = (session: SSHSession) =>
  session.type === 'ssh' ? `ssh:${session.host?.id ?? session.title}` : session.type === 'serial' ? `serial:${session.serialConfig?.path ?? ''}` : 'local';

export type { TerminalNoticeTone, TerminalBridge, SessionConnectionState } from './terminal/model';

interface TerminalViewProps {
  sessions: SSHSession[];
  /** One without a window of its own. */
  activeSessionId: string | null;
  onSelectSession: (id: string) => void;
  /** Sessions with a window of their own, and where it opens. */
  detached: ReadonlyMap<string, WindowPlacement>;
  onDetachSession: (id: string, placement: WindowPlacement) => void;
  onAttachSession: (id: string) => void;
  onCloseSession: (id: string) => void;
  onRenameSession: (id: string, title: string) => void;
  onReconnectSession?: (id: string) => void;
  /** `cwd`: working directory reported by the shell, to start the copy there. */
  onDuplicateSession?: (id: string, cwd?: string) => void;
  onOpenCommandPalette?: () => void;
  onShowToast?: ShowToast;
  hosts: SSHHost[];
  onNewSessionFromHost: (host: SSHHost) => void;
  onNewLocalSession: () => void;
  savedWorkspaces: SavedWorkspace[];
  onOpenSavedWorkspace: (workspace: SavedWorkspace) => void;
  onSavedWorkspaceRequest: (request: SavedWorkspaceRequest) => void;
  onOpenNewHostModal?: () => void;
  onOpenSerialConnectModal?: () => void;
  /** `path`: remote working directory reported by the shell. */
  onOpenSFTPForHost?: (host: SSHHost, path?: string) => void;
  connectionStates?: Record<string, SessionConnectionState>;
  onCancelConnect?: (id: string) => void;
  terminalBridgeRef?: React.MutableRefObject<TerminalBridge | null>;
  isVisible?: boolean;
  /** A dialog is in front and has the keyboard. */
  isCovered?: boolean;
  /** Terminal colours and transparency of the selected appearance. */
  terminalLook: TerminalLook;
  onOpenAppearance?: () => void;
  /** Brings the terminal view to the front (notification click). */
  onShowTerminal?: () => void;
  /** Overview of the server next to its terminal. */
  isMonitorOpen: boolean;
  onToggleMonitor: () => void;
  withCredentials: WithCredentials;
}

export const TerminalView: React.FC<TerminalViewProps> = ({
  sessions,
  activeSessionId,
  onSelectSession,
  detached,
  onDetachSession,
  onAttachSession,
  onCloseSession,
  onRenameSession,
  onReconnectSession,
  onDuplicateSession,
  onOpenCommandPalette,
  onShowToast,
  hosts,
  onNewSessionFromHost,
  onNewLocalSession,
  savedWorkspaces,
  onOpenSavedWorkspace,
  onSavedWorkspaceRequest,
  onOpenNewHostModal,
  onOpenSerialConnectModal,
  onOpenSFTPForHost,
  connectionStates = {},
  onCancelConnect,
  terminalBridgeRef,
  isVisible = true,
  isCovered = false,
  terminalLook,
  onOpenAppearance,
  onShowTerminal,
  isMonitorOpen,
  onToggleMonitor,
  withCredentials,
}) => {
  const containerRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const terminalInstances = useRef<Map<string, TerminalInstance>>(new Map());
  const searchAddonsRef = useRef<Map<string, SearchAddon>>(new Map());
  const rootContainerRef = useRef<HTMLDivElement>(null);

  // Latest props for callbacks that outlive the render they were created in.
  const activeSessionIdRef = useRef<string | null>(activeSessionId);
  const sessionsRef = useRef<SSHSession[]>(sessions);
  const onSelectSessionRef = useRef(onSelectSession);
  const onNewLocalSessionRef = useRef(onNewLocalSession);
  const onCloseSessionRef = useRef(onCloseSession);
  const onOpenCommandPaletteRef = useRef(onOpenCommandPalette);
  const onShowToastRef = useRef(onShowToast);
  const isVisibleRef = useRef(isVisible);
  const detachedRef = useRef(detached);
  const onDetachSessionRef = useRef(onDetachSession);
  activeSessionIdRef.current = activeSessionId;
  sessionsRef.current = sessions;
  onSelectSessionRef.current = onSelectSession;
  onNewLocalSessionRef.current = onNewLocalSession;
  onCloseSessionRef.current = onCloseSession;
  onOpenCommandPaletteRef.current = onOpenCommandPalette;
  onShowToastRef.current = onShowToast;
  isVisibleRef.current = isVisible;
  detachedRef.current = detached;
  onDetachSessionRef.current = onDetachSession;

  const windowActionsRef = useRef<Map<string, TerminalWindowActions>>(new Map());
  const focusMainWindow = () => window.electronAPI?.focusWindow();
  const attachSession = (id: string) => {
    onAttachSession(id);
    focusMainWindow();
  };
  const { terminalWindows, focusWindow } = useTerminalWindows(detached, {
    onClosing: attachSession,
    onFailed: (id) => {
      onAttachSession(id);
      onShowToast?.('Das eigene Fenster konnte nicht geöffnet werden.', 'error');
    },
  });
  const windowIds = useMemo(() => Array.from(terminalWindows.keys()), [terminalWindows]);
  /** The user is looking at the window that this session has for itself. */
  const isWindowInFront = (sessionId: string) => terminalWindows.get(sessionId)?.view.document.hasFocus() === true;
  const showToastInWindow: TerminalBridge['showToastInWindow'] = (sessionId, ...toast) => {
    const actions = windowActionsRef.current.get(sessionId);
    actions?.showToast(...toast);
    return actions !== undefined;
  };
  /** Where the user sees it: next to the terminal it is about. */
  const showToastFor = (sessionId: string, ...toast: Parameters<ShowToast>) => {
    if (!showToastInWindow(sessionId, ...toast)) onShowToastRef.current?.(...toast);
  };

  const {
    workspace,
    workspaceRef,
    isSplit,
    viewportRef,
    visibleIds,
    changeLayout,
    selectSession: selectWorkspaceSession,
    assignSessionToPane,
    focusPane,
    swapPanes,
    showWorkspace,
    scheduleFit,
    surfaceRef,
    dividers,
    dragDividerTo,
    stepDivider,
    resetDivider,
    paneStyle,
  } = useSplitWorkspace({
    sessions,
    detached,
    activeSessionId,
    isVisible,
    activeSessionIdRef,
    sessionsRef,
    onSelectSessionRef,
    isVisibleRef,
    terminalInstances,
    containerRefs,
    rootContainerRef,
  });
  const {
    renamingId,
    renameValue,
    renameError,
    renameInputRef,
    startRename,
    changeRenameValue,
    commitRename,
    cancelRename,
  } = useSessionRename(sessions, onRenameSession);
  const {
    settings,
    settingsRef,
    fontSize,
    setFontSize,
    updateSettings,
    syntaxHighlighting,
    setSyntaxHighlighting,
    syntaxHighlightingRef,
  } = useTerminalPreferences();
  const {
    isSearchOpen,
    searchQuery,
    caseSensitive,
    matchWholeWord,
    searchInputRef,
    isSearchOpenRef,
    findNext,
    findPrevious,
    openSearchOverlay,
    closeSearchOverlay,
    changeQuery,
    clearQuery,
    toggleCaseSensitive,
    toggleWholeWord,
  } = useTerminalSearch({ activeSessionIdRef, searchAddonsRef, terminalInstances });
  /** After a menu the keys go to the terminal again. In an empty pane they stay with the button that has opened it. */
  const focusPaneOrTrigger = (trigger: HTMLElement) => {
    const { panes, focused } = workspaceRef.current;
    const term = terminalInstances.current.get(panes[focused] ?? '')?.term;
    if (term) term.focus();
    else trigger.focus();
  };
  const { menuAnchor, setMenuAnchor, leaveMenu, menuRef, menuPosition } = useAnchoredMenu(rootContainerRef, focusPaneOrTrigger);
  const workspacesMenu = useAnchoredMenu(rootContainerRef, focusPaneOrTrigger);
  const { copiedBadgeVisible, copyTextToClipboard, readTextFromClipboard } = useTerminalClipboard();
  const hasSelectionHintRef = useRef(false);
  const handleProgramKeepsSelection = (sessionId: string) => {
    // Once is enough to know it, and not every drag wants to select something.
    if (hasSelectionHintRef.current) return;
    hasSelectionHintRef.current = true;
    showToastFor(sessionId, `Nichts kopiert: Das Programm im Terminal nutzt die Maus selbst. Halte beim Markieren ${FORCE_SELECTION_KEY} gedrückt.`, 'info', 8000);
  };

  // Snippets, Broadcast, Settings Popover, Context Menu, Multiline Paste, Tab Activity
  const [snippets, setSnippets] = useState<CommandSnippet[]>(() => loadSnippets());
  const [pendingSnippet, setPendingSnippet] = useState<{ snippet: CommandSnippet; variables: SnippetVariable[] } | null>(null);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isSnippetsOpen, setIsSnippetsOpen] = useState(false);
  const [isBroadcastOpen, setIsBroadcastOpen] = useState(false);
  const isPopoverOpenRef = useRef(false);
  isPopoverOpenRef.current = isSettingsOpen || isSnippetsOpen || isBroadcastOpen;
  // Sessions mirroring each other's input; active with at least two members.
  const [broadcastIds, setBroadcastIds] = useState<Set<string>>(() => new Set());
  const broadcastIdsRef = useRef(broadcastIds);
  broadcastIdsRef.current = broadcastIds;
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; sessionId: string } | null>(null);
  const [pendingPaste, setPendingPaste] = useState<{ sessionId: string; text: string } | null>(null);
  const [activitySessionIds, setActivitySessionIds] = useState<Set<string>>(() => new Set());
  const [bellSessionIds, setBellSessionIds] = useState<Set<string>>(() => new Set());
  const [sessionMeta, setSessionMeta] = useState<Record<string, SessionMeta>>({});
  const sessionMetaRef = useRef(sessionMeta);
  const [highlightRules, setHighlightRules] = useState<HighlightRule[]>(() => loadHighlightRules());
  const [isHighlightRulesOpen, setIsHighlightRulesOpen] = useState(false);
  const [isCommandEditorOpen, setIsCommandEditorOpen] = useState(false);
  const [commandEditorFocus, setCommandEditorFocus] = useState(0);
  const triggerTimesRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    const reload = () => {
      setSnippets(loadSnippets());
      setHighlightRules(loadHighlightRules());
    };
    window.addEventListener(SETTINGS_IMPORTED_EVENT, reload);
    return () => window.removeEventListener(SETTINGS_IMPORTED_EVENT, reload);
  }, []);

  // Forget broadcast membership and shell facts of closed sessions.
  useEffect(() => {
    const ids = new Set(sessions.map((session) => session.id));
    setBroadcastIds((prev) => ([...prev].every((id) => ids.has(id)) ? prev : new Set([...prev].filter((id) => ids.has(id)))));
    setSessionMeta((prev) => {
      if (Object.keys(prev).every((id) => ids.has(id))) return prev;
      const next = Object.fromEntries(Object.entries(prev).filter(([id]) => ids.has(id)));
      sessionMetaRef.current = next;
      return next;
    });
  }, [sessions]);

  const updateSessionMeta = (sessionId: string, patch: SessionMeta) => {
    const current = sessionMetaRef.current[sessionId] ?? {};
    if ((Object.keys(patch) as (keyof SessionMeta)[]).every((key) => current[key] === patch[key])) return;
    const next = { ...sessionMetaRef.current, [sessionId]: { ...current, ...patch } };
    sessionMetaRef.current = next;
    setSessionMeta(next);
  };

  // A session that becomes the active one has been seen: drop its activity/bell markers.
  useEffect(() => {
    const seenId = activeSessionId;
    if (!seenId) return;
    const withoutSeen = (prev: Set<string>) => {
      if (!prev.has(seenId)) return prev;
      const next = new Set(prev);
      next.delete(seenId);
      return next;
    };
    setActivitySessionIds(withoutSeen);
    setBellSessionIds(withoutSeen);
  }, [activeSessionId]);

  const selectSession = (id: string, focusTerminal = false) => {
    if (detachedRef.current.has(id)) {
      focusWindow(id);
      return;
    }
    selectWorkspaceSession(id);
    if (focusTerminal) {
      requestAnimationFrame(() => {
        if (!renameInputRef.current && !menuRef.current && document.activeElement !== searchInputRef.current && activeSessionIdRef.current === id && isVisibleRef.current) terminalInstances.current.get(id)?.term.focus();
      });
    }
  };

  /** Gives the terminal a window of its own, as large as it is here. `place`: of the pointer that has dragged it there. */
  const detachSession = (id: string, place?: { x: number; y: number }) => {
    if (detachedRef.current.has(id)) return;
    const surface = containerRefs.current.get(id)?.parentElement;
    const area = surface?.clientWidth ? surface : viewportRef.current;
    cancelRename();
    onDetachSessionRef.current(id, {
      width: area?.clientWidth || 900,
      height: (area?.clientHeight || 520) + WINDOW_HEADER_HEIGHT,
      ...(place && { x: place.x - GRAB_POINT.x, y: place.y - GRAB_POINT.y }),
    });
  };
  const toggleWindow = (id: string) => (detachedRef.current.has(id) ? attachSession(id) : detachSession(id));

  const openSessionMenu = (anchor: HTMLElement, pane = workspaceRef.current.focused) => {
    focusPane(pane);
    setMenuAnchor(anchor);
  };

  const beginRename = (session: SSHSession) => {
    setMenuAnchor(null);
    startRename(session);
  };

  const sendInputToSession = (session: SSHSession, data: string) => {
    if (!window.electronAPI || !session.connected) return;
    if (session.type === 'local') {
      window.electronAPI.writeLocalTerm(session.id, data);
    } else if (session.type === 'serial') {
      window.electronAPI.writeSerial(session.id, data);
    } else {
      window.electronAPI.writeSSH(session.id, data);
    }
  };

  const sendInputWithBroadcast = (originSession: SSHSession, data: string) => {
    const group = broadcastIdsRef.current;
    if (group.size > 1 && group.has(originSession.id)) {
      sessionsRef.current.forEach((s) => {
        if (group.has(s.id)) sendInputToSession(s, data);
      });
      return;
    }
    sendInputToSession(originSession, data);
  };

  /** Names of the production servers that get what is typed or pasted into this session. */
  const productionTargets = (sessionId: string) => {
    const isMirrored = broadcastIds.size > 1 && broadcastIds.has(sessionId);
    return productionNames(sessions.filter(({ id }) => (isMirrored ? broadcastIds.has(id) : id === sessionId)), hosts);
  };

  const pasteWithGuard = (sessionId: string, text: string) => {
    if (!text) return;
    const isGuarded = settingsRef.current.confirmMultilinePaste || productionTargets(sessionId).length > 0;
    if (isGuarded && /[\r\n]/.test(text)) {
      setPendingPaste({ sessionId, text });
      return;
    }
    const term = terminalInstances.current.get(sessionId)?.term;
    if (term) {
      term.paste(text);
    }
  };

  const exportSessionLog = async (sessionId: string) => {
    const instance = terminalInstances.current.get(sessionId);
    const session = sessionsRef.current.find((s) => s.id === sessionId);
    if (!instance || !window.electronAPI?.saveTextFile) return;
    const buffer = instance.term.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < buffer.length; i += 1) {
      const line = buffer.getLine(i);
      if (line) {
        lines.push(line.translateToString(true));
      }
    }
    while (lines.length > 0 && lines[lines.length - 1] === '') {
      lines.pop();
    }
    const safeName = (session?.title || 'terminal').replace(/[^a-zA-Z0-9._-]+/g, '_');
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const res = await window.electronAPI.saveTextFile({
      defaultName: `${safeName}_${timestamp}.log`,
      content: lines.join('\n') + '\n',
      title: 'Terminal-Verlauf speichern',
    });
    if (res?.saved) {
      showToastFor(sessionId, 'Terminal-Verlauf erfolgreich gespeichert.', 'success', 3000);
    }
  };

  const runSnippetCommand = (snippet: CommandSnippet, command: string) => {
    const targetId = activeSessionIdRef.current;
    const session = sessionsRef.current.find((s) => s.id === targetId);
    if (!session) return;
    sendInputWithBroadcast(session, snippet.sendEnter ? `${command}\r` : command);
    terminalInstances.current.get(session.id)?.term.focus();
  };

  const handleRunSnippet = (snippet: CommandSnippet) => {
    setIsSnippetsOpen(false);
    const variables = extractSnippetVariables(snippet.command);
    if (variables.length > 0) setPendingSnippet({ snippet, variables });
    else runSnippetCommand(snippet, snippet.command);
  };

  const handleAddSnippet = (input: Omit<CommandSnippet, 'id'>) => {
    const next = [
      ...snippets,
      { ...input, id: `snip_${Date.now()}_${Math.random().toString(36).slice(2, 6)}` },
    ];
    setSnippets(next);
    saveSnippets(next);
  };

  const handleDeleteSnippet = (id: string) => {
    const next = snippets.filter((s) => s.id !== id);
    setSnippets(next);
    saveSnippets(next);
  };

  /** Keyboard pane switch: focuses the pane (even an empty one) and moves keyboard focus into its terminal. */
  const focusPaneFromKeyboard = (pane: Pane) => {
    focusPane(pane);
    const targetId = workspaceRef.current.panes[pane];
    if (targetId) selectSession(targetId, true);
  };

  const focusActiveTerminal = () => {
    const activeId = activeSessionIdRef.current;
    if (activeId) terminalInstances.current.get(activeId)?.term.focus();
  };

  const hidePopovers = () => {
    setIsSettingsOpen(false);
    setIsSnippetsOpen(false);
    setIsBroadcastOpen(false);
  };

  const closePopovers = () => {
    if (!isPopoverOpenRef.current) return;
    hidePopovers();
    focusActiveTerminal();
  };

  const togglePopover = (isOpen: boolean, setIsOpen: (isOpen: boolean) => void) => {
    if (isOpen) {
      closePopovers();
      return;
    }
    // The focus stays on the button, so that Escape closes the popover and does not go to the shell.
    hidePopovers();
    setIsOpen(true);
  };

  /** `fromId`: the terminal with the focus. */
  const switchSessionByKey = (event: KeyboardEvent, fromId = activeSessionIdRef.current) => {
    const all = sessionsRef.current;
    const currentIndex = all.findIndex((session) => session.id === fromId);
    let index: number | null = null;
    if (event.ctrlKey && !event.metaKey && event.key === 'Tab') {
      index = (currentIndex + (event.shiftKey ? -1 : 1) + all.length) % all.length;
    } else if (event.metaKey && event.shiftKey && (event.code === 'BracketLeft' || event.code === 'BracketRight')) {
      index = (currentIndex + (event.code === 'BracketLeft' ? -1 : 1) + all.length) % all.length;
    } else if (event.metaKey && !event.shiftKey && !event.altKey && /^Digit[1-9]$/.test(event.code)) {
      index = Number(event.code.slice(-1)) === 9 ? all.length - 1 : Number(event.code.slice(-1)) - 1;
    }
    if (index === null) return false;
    event.preventDefault();
    event.stopPropagation();
    const target = all[index];
    if (!target || target.id === fromId) return true;
    if (fromId && detached.has(fromId) && !detached.has(target.id)) focusMainWindow();
    selectSession(target.id, true);
    return true;
  };

  const handleClearScreen = () => {
    const currentActiveId = activeSessionIdRef.current;
    if (!currentActiveId) return;
    const instance = terminalInstances.current.get(currentActiveId);
    if (instance) {
      instance.term.clear();
    }
  };

  const handleSerialBreak = () => {
    const currentActiveId = activeSessionIdRef.current;
    if (!currentActiveId) return;
    const active = sessionsRef.current.find((s) => s.id === currentActiveId);
    if (active?.type === 'serial' && window.electronAPI?.writeSerial) {
      window.electronAPI.writeSerial(currentActiveId, '\x03');
    }
  };

  /** From somewhere else, such as a notification. */
  const showSession = (sessionId: string) => {
    if (!detachedRef.current.has(sessionId)) onShowTerminal?.();
    selectSession(sessionId, true);
  };

  const notifyOrToast = (sessionId: string, title: string, body: string) => {
    const seen = isWindowInFront(sessionId) || (isVisibleRef.current && document.hasFocus() && workspaceRef.current.panes.includes(sessionId));
    if (seen) {
      showToastFor(sessionId, `${title}: ${body}`, 'info', 5000);
      return;
    }
    showDesktopNotification(title, body, () => showSession(sessionId));
  };

  const handleCommandFinished = (sessionId: string, command: FinishedCommand) => {
    const current = settingsRef.current;
    if (!current.notifyLongCommands || command.durationMs < current.longCommandSeconds * 1000) return;
    const isFrontmost = isWindowInFront(sessionId) || (isVisibleRef.current && document.hasFocus() && activeSessionIdRef.current === sessionId);
    if (isFrontmost) return;
    const session = sessionsRef.current.find((s) => s.id === sessionId);
    const status = command.exitCode === 0 ? 'erfolgreich' : `mit Exit-Status ${command.exitCode}`;
    showDesktopNotification(
      `Befehl beendet – ${session?.title ?? 'Terminal'}`,
      `${command.commandLine || 'Befehl'}\n${status} nach ${formatDuration(command.durationMs)}`,
      () => {
        showSession(sessionId);
      }
    );
  };

  const handleHighlightTrigger = (sessionId: string, rule: HighlightRule, match: string) => {
    const key = `${sessionId}\n${rule.id}`;
    const now = Date.now();
    if (now - (triggerTimesRef.current.get(key) ?? 0) < TRIGGER_COOLDOWN_MS) return;
    triggerTimesRef.current.set(key, now);
    const session = sessionsRef.current.find((s) => s.id === sessionId);
    notifyOrToast(sessionId, `Trigger in ${session?.title ?? 'Terminal'}`, match.length > 200 ? `${match.slice(0, 200)} …` : match);
  };

  const jumpToPrompt = (sessionId: string, direction: -1 | 1) => {
    const shell = terminalInstances.current.get(sessionId)?.shell;
    if (!shell?.isActive) return false;
    shell.scrollToPrompt(direction);
    return true;
  };

  const copyLastOutput = (sessionId: string) => {
    const output = terminalInstances.current.get(sessionId)?.shell.lastOutput() ?? null;
    if (output === null) {
      showToastFor(sessionId, 'Keine Befehlsmarken vorhanden – Shell-Integration ist in dieser Sitzung nicht aktiv.', 'warning', 4000);
    } else if (!output) {
      showToastFor(sessionId, 'Der letzte Befehl hat keine Ausgabe erzeugt.', 'info', 3000);
    } else {
      void copyTextToClipboard(output, true);
    }
  };

  /** Types the stored SSH password plus Enter into this session only (never broadcast). */
  const sendPassword = (sessionId: string) => {
    const session = sessionsRef.current.find((s) => s.id === sessionId);
    const password = session?.type === 'ssh' ? session.host?.password : undefined;
    if (!session?.connected || !password) {
      showToastFor(sessionId, 'Für diese Sitzung ist kein Passwort gespeichert.', 'warning', 3500);
      return;
    }
    sendInputToSession(session, `${password}\r`);
  };

  /** Opens the command editor, or moves the focus back into it when it is already open. */
  const openCommandEditor = () => {
    setIsCommandEditorOpen(true);
    setCommandEditorFocus((count) => count + 1);
  };

  const closeCommandEditor = () => {
    setIsCommandEditorOpen(false);
    requestAnimationFrame(focusActiveTerminal);
  };

  const sendCommand = (sessionId: string | null, text: string) => {
    const session = sessionsRef.current.find((s) => s.id === sessionId);
    if (!session) return;
    sendInputWithBroadcast(session, `${text.replace(/\r?\n/g, '\r')}\r`);
  };

  const duplicateSession = (sessionId: string) => {
    onDuplicateSession?.(sessionId, sessionMetaRef.current[sessionId]?.cwd);
    // The copy opens there.
    if (detached.has(sessionId)) focusMainWindow();
  };

  useEffect(() => {
    if (!isVisible) {
      setMenuAnchor(null);
      workspacesMenu.setMenuAnchor(null);
      cancelRename();
    }
  }, [isVisible]);

  const keyActions: TerminalKeyActions = {
    switchSessionByKey,
    onOpenCommandPaletteRef,
    changeLayout,
    workspaceRef,
    focusPane: focusPaneFromKeyboard,
    copyTextToClipboard,
    readTextFromClipboard,
    pasteWithGuard,
    onNewLocalSessionRef,
    onCloseSessionRef,
    openSearchOverlay,
    closeSearchOverlay,
    isSearchOpenRef,
    setFontSize,
    jumpToPrompt,
    copyLastOutput,
    sendPassword,
    openCommandEditor,
    toggleWindow,
  };

  /** In a window with a single terminal the same keys work, on this window or by going to the main one. */
  const keyActionsFor = (sessionId: string): TerminalKeyActions => {
    const actions = windowActionsRef.current.get(sessionId);
    if (!actions) return keyActions;
    const inMainWindow = (action: (() => void) | undefined) => ({
      current: () => {
        focusMainWindow();
        action?.();
      },
    });
    return {
      ...keyActions,
      switchSessionByKey: (event) => switchSessionByKey(event, sessionId),
      onOpenCommandPaletteRef: inMainWindow(onOpenCommandPalette),
      onNewLocalSessionRef: inMainWindow(onNewLocalSession),
      changeLayout: () => actions.showToast('Teilen geht nur im Hauptfenster.'),
      workspaceRef: NO_PANES,
      focusPane: () => {},
      openSearchOverlay: actions.openSearch,
      closeSearchOverlay: actions.closeSearch,
      isSearchOpenRef: actions.isSearchOpenRef,
      openCommandEditor: actions.openCommandEditor,
    };
  };

  useTerminalInstances({
    ...keyActions,
    keyActionsFor,
    windowIds,
    focusWindow,
    showToastInWindow,
    sessions,
    activeSessionId,
    isVisible,
    isCovered,
    visibleIds,
    settings,
    terminalLook,
    renamingId,
    menuAnchor: menuAnchor ?? workspacesMenu.menuAnchor,
    terminalBridgeRef,
    containerRefs,
    terminalInstances,
    searchAddonsRef,
    settingsRef,
    syntaxHighlightingRef,
    activeSessionIdRef,
    sessionsRef,
    scheduleFit,
    sendInputWithBroadcast,
    setContextMenu,
    setBellSessionIds,
    setActivitySessionIds,
    sessionMetaRef,
    updateSessionMeta,
    onCommandFinished: handleCommandFinished,
    highlightRules,
    onHighlightTrigger: handleHighlightTrigger,
    onProgramKeepsSelection: handleProgramKeepsSelection,
    showWorkspace,
  });

  useTerminalShortcuts(isVisible, {
    switchSessionByKey,
    isSearchOpenRef,
    closeSearchOverlay,
    closePopovers,
    changeLayout,
    openSearchOverlay,
    setFontSize,
    toggleActiveWindow: () => {
      if (activeSessionIdRef.current) toggleWindow(activeSessionIdRef.current);
    },
  });

  // Re-run search if active session changes while search overlay is open
  useEffect(() => {
    if (isSearchOpen && searchQuery && activeSessionId) {
      findNext(searchQuery, caseSensitive, matchWholeWord);
    }
  }, [activeSessionId]);

  const activeSession = sessions.find((session) => session.id === activeSessionId) || null;
  // Tabs show the title set by the shell (OSC 0/2) unless the tab was renamed manually.
  const displaySessions = useMemo(
    () =>
      settings.useServerTitle
        ? sessions.map((session) => {
            const title = sessionMeta[session.id]?.title;
            return title && !session.titleLocked && title !== session.title ? { ...session, title } : session;
          })
        : sessions,
    [sessions, sessionMeta, settings.useServerTitle]
  );
  const attachedDisplaySessions = displaySessions.filter(({ id }) => !detached.has(id));
  const activeMeta = activeSessionId ? sessionMeta[activeSessionId] : undefined;
  // Sessions keep the host they were opened with; its marks may have changed since.
  const hostsBySession = useMemo(() => {
    const bySession = new Map<string, SSHHost>();
    for (const session of sessions) {
      const host = currentHost(session, hosts);
      if (host) bySession.set(session.id, host);
    }
    return bySession;
  }, [sessions, hosts]);
  const isProductionSession = (sessionId: string | null) => !!sessionId && hostsBySession.get(sessionId)?.isProduction === true;
  // With the secrets the user has entered for this tab, but the mark of today.
  const activeHost = activeSession?.host;
  const isActiveProduction = isProductionSession(activeSessionId);
  const monitoredHost = useMemo(
    () => activeHost && { ...activeHost, isProduction: isActiveProduction },
    [activeHost, isActiveProduction]
  );
  const broadcastActive = broadcastIds.size > 1;
  const paneHeader = (pane: Pane, sessionId: string | null) => (
    <PaneHeader
      pane={pane}
      layout={workspace.layout}
      sessionId={sessionId}
      isProduction={isProductionSession(sessionId)}
      isFocused={workspace.focused === pane}
      sessions={attachedDisplaySessions}
      onDetachSession={detachSession}
      onFocusPane={focusPane}
      onChooseSession={assignSessionToPane}
      onOpenSessionMenu={openSessionMenu}
      onSwapPanes={swapPanes}
      onMaximize={(maximizedPane) => {
        focusPane(maximizedPane);
        changeLayout('single');
      }}
    />
  );

  /** Dialogs and menus of a terminal appear in the window it is in. */
  const inWindowOf = (sessionId: string, element: React.ReactElement) => {
    const own = terminalWindows.get(sessionId);
    return own ? createPortal(element, own.root) : element;
  };

  return (
    <div
      ref={rootContainerRef}
      className="relative h-full min-h-0 min-w-0 flex flex-col"
      onClick={() => {
        if (isSettingsOpen) setIsSettingsOpen(false);
        if (isSnippetsOpen) setIsSnippetsOpen(false);
        if (isBroadcastOpen) setIsBroadcastOpen(false);
      }}
    >
      <TerminalTabBar
        sessions={displaySessions}
        hostsBySession={hostsBySession}
        broadcastIds={broadcastActive ? broadcastIds : null}
        activeSessionId={activeSessionId}
        detached={detached}
        onDetachSession={detachSession}
        onAttachSession={attachSession}
        splitPanes={isSplit ? workspace.panes : null}
        bellSessionIds={bellSessionIds}
        activitySessionIds={activitySessionIds}
        connectionStates={connectionStates}
        renamingId={renamingId}
        renameValue={renameValue}
        renameError={renameError}
        renameInputRef={renameInputRef}
        onRenameValueChange={changeRenameValue}
        onCommitRename={commitRename}
        onCancelRename={cancelRename}
        onBeginRename={beginRename}
        onSelectSession={(id) => selectSession(id, true)}
        onCloseSession={onCloseSession}
        isMenuOpen={!!menuAnchor}
        onMenuButtonClick={(anchor) => menuAnchor ? leaveMenu() : openSessionMenu(anchor)}
        isWorkspacesMenuOpen={!!workspacesMenu.menuAnchor}
        onWorkspacesButtonClick={(anchor) => workspacesMenu.menuAnchor ? workspacesMenu.leaveMenu() : workspacesMenu.setMenuAnchor(anchor)}
      />
      <TerminalToolbar
        layout={workspace.layout}
        onChangeLayout={changeLayout}
        activeSession={activeSession}
        onOpenSFTPForHost={onOpenSFTPForHost && ((host) => onOpenSFTPForHost(host, activeMeta?.cwd))}
        sftpPath={activeSession?.type === 'ssh' ? activeMeta?.cwd : undefined}
        onSerialBreak={handleSerialBreak}
        copiedBadgeVisible={copiedBadgeVisible}
        syntaxHighlighting={syntaxHighlighting}
        onToggleSyntaxHighlighting={() => setSyntaxHighlighting((prev) => !prev)}
        onClearScreen={handleClearScreen}
        fontSize={fontSize}
        onFontSizeChange={setFontSize}
        isSearchOpen={isSearchOpen}
        onOpenSearch={openSearchOverlay}
        isSplit={isSplit}
        broadcastCount={broadcastActive ? broadcastIds.size : 0}
        isBroadcastOpen={isBroadcastOpen}
        onToggleBroadcast={() => togglePopover(isBroadcastOpen, setIsBroadcastOpen)}
        isCommandEditorOpen={isCommandEditorOpen}
        onToggleCommandEditor={() => (isCommandEditorOpen ? closeCommandEditor() : openCommandEditor())}
        onDuplicateSession={onDuplicateSession && duplicateSession}
        isSnippetsOpen={isSnippetsOpen}
        onToggleSnippets={() => togglePopover(isSnippetsOpen, setIsSnippetsOpen)}
        onSaveLog={(sessionId) => void exportSessionLog(sessionId)}
        isSettingsOpen={isSettingsOpen}
        onToggleSettings={() => togglePopover(isSettingsOpen, setIsSettingsOpen)}
        onSwapPanes={swapPanes}
        onDetachSession={detachSession}
        onOpenAppearance={onOpenAppearance}
        isMonitorOpen={isMonitorOpen}
        onToggleMonitor={onToggleMonitor}
      />
      {menuAnchor && isVisible && (
        <NewSessionMenu
          menuRef={menuRef}
          position={menuPosition}
          hosts={hosts}
          onClose={() => setMenuAnchor(null)}
          onLeave={leaveMenu}
          onNewLocalSession={onNewLocalSession}
          onOpenSerialConnectModal={onOpenSerialConnectModal}
          onOpenNewHostModal={onOpenNewHostModal}
          onNewSessionFromHost={onNewSessionFromHost}
        />
      )}
      {workspacesMenu.menuAnchor && isVisible && (
        <SavedWorkspacesMenu
          menuRef={workspacesMenu.menuRef}
          position={workspacesMenu.menuPosition}
          workspaces={savedWorkspaces}
          hosts={hosts}
          hasOpenTabs={sessions.length > 0}
          onLeave={workspacesMenu.leaveMenu}
          onOpen={(workspace) => {
            workspacesMenu.setMenuAnchor(null);
            onOpenSavedWorkspace(workspace);
          }}
          onRequest={(request) => {
            // The dialog gives the focus back to where it was.
            workspacesMenu.leaveMenu();
            onSavedWorkspaceRequest(request);
          }}
        />
      )}

      <div className="flex-1 min-h-0 min-w-0 flex">
        {/* Terminal Containers (One per session to preserve buffer state) */}
        <div
          ref={viewportRef}
          className="flex-1 min-h-0 min-w-0 relative overflow-hidden"
          style={{ backgroundColor: terminalLook.background }}
        >
          {isSearchOpen && (
            <TerminalSearchOverlay
              inputRef={searchInputRef}
              query={searchQuery}
              caseSensitive={caseSensitive}
              matchWholeWord={matchWholeWord}
              onQueryChange={changeQuery}
              onClearQuery={clearQuery}
              onFindNext={findNext}
              onFindPrevious={findPrevious}
              onToggleCaseSensitive={toggleCaseSensitive}
              onToggleWholeWord={toggleWholeWord}
              onClose={closeSearchOverlay}
            />
          )}

          {sessions.map((session) => {
            // Below, once its window is open.
            if (detached.has(session.id)) return null;
            const index = workspace.panes.indexOf(session.id);
            const visible = index >= 0;
            const pane = Math.max(0, index);
            return (
              <SessionPane
                key={session.id}
                session={session}
                visible={visible}
                pane={pane}
                highlightBroadcast={broadcastActive && visible && broadcastIds.has(session.id)}
                style={{ ...paneStyle(pane), display: visible ? 'flex' : 'none' }}
                isFocusedPane={isSplit && visible && workspace.focused === pane}
                isProduction={isProductionSession(session.id)}
                header={isSplit && visible && paneHeader(pane, session.id)}
                connectionState={connectionStates[session.id]}
                surfaceRef={surfaceRef(session.id)}
                onSurfacePointerDown={() => selectSession(session.id)}
                onTerminalFocus={() => {
                  if (activeSessionIdRef.current !== session.id || workspaceRef.current.focused !== pane) selectSession(session.id);
                }}
                onReconnect={onReconnectSession && (() => onReconnectSession(session.id))}
                onCancelConnect={onCancelConnect && (() => onCancelConnect(session.id))}
                onDuplicate={onDuplicateSession && (() => duplicateSession(session.id))}
                onDropPaths={(paths) => {
                  sendInputWithBroadcast(session, paths.join(' ') + ' ');
                  terminalInstances.current.get(session.id)?.term.focus();
                }}
              />
            );
          })}
          {workspace.panes.flatMap((id, pane) => (id ? [] : [pane])).map((pane) => (
            <EmptyPane
              key={`empty-${pane}`}
              pane={pane}
              style={paneStyle(pane)}
              header={isSplit && paneHeader(pane, null)}
              isFocused={isSplit && workspace.focused === pane}
              hasSessions={sessions.length > 0}
              onFocusPane={focusPane}
              onOpenSessionMenu={openSessionMenu}
              onNewLocalSession={onNewLocalSession}
            />
          ))}
          {dividers.map((divider) => (
            <SplitDivider
              key={`${divider.axis}-${divider.index}`}
              divider={divider}
              onDrag={dragDividerTo}
              onStep={stepDivider}
              onReset={resetDivider}
              onDragEnd={focusActiveTerminal}
            />
          ))}
        </div>
        {isMonitorOpen && monitoredHost && (
          <ServerMonitorPanel
            key={monitoredHost.id}
            host={monitoredHost}
            isConnected={activeSession?.connected === true}
            isVisible={isVisible}
            withCredentials={withCredentials}
            onClose={() => {
              onToggleMonitor();
              focusActiveTerminal();
            }}
            onShowToast={onShowToast}
          />
        )}
      </div>

      {displaySessions.map((session) => {
        const own = terminalWindows.get(session.id);
        const isMirrored = broadcastActive && broadcastIds.has(session.id);
        return own && createPortal(
          <DetachedTerminal
            session={session}
            host={hostsBySession.get(session.id)}
            view={own.view}
            background={terminalLook.background}
            highlightBroadcast={isMirrored}
            copiedBadgeVisible={copiedBadgeVisible}
            connectionState={connectionStates[session.id]}
            terminalInstances={terminalInstances}
            searchAddonsRef={searchAddonsRef}
            containerRefs={containerRefs}
            actionsRef={windowActionsRef}
            surfaceRef={surfaceRef(session.id)}
            scheduleFit={scheduleFit}
            commandEditor={{
              historyKey: historyKeyFor(session),
              broadcastCount: isMirrored ? broadcastIds.size : 1,
              isProduction: productionTargets(session.id).length > 0,
              onSend: (text) => sendCommand(session.id, text),
            }}
            onAttach={() => attachSession(session.id)}
            onOpenAppearance={onOpenAppearance && (() => {
              focusMainWindow();
              onOpenAppearance();
            })}
            onReconnect={onReconnectSession && (() => onReconnectSession(session.id))}
            onCancelConnect={onCancelConnect && (() => onCancelConnect(session.id))}
            onDuplicate={onDuplicateSession && (() => duplicateSession(session.id))}
            onDropPaths={(paths) => {
              sendInputWithBroadcast(session, paths.join(' ') + ' ');
              terminalInstances.current.get(session.id)?.term.focus();
            }}
          />,
          own.root,
          session.id
        );
      })}

      {isCommandEditorOpen && activeSession && (
        <CommandEditorPanel
          targetLabel={displaySessions.find((session) => session.id === activeSession.id)?.title ?? activeSession.title}
          historyKey={historyKeyFor(activeSession)}
          broadcastCount={broadcastActive && broadcastIds.has(activeSession.id) ? broadcastIds.size : 1}
          isProduction={productionTargets(activeSession.id).length > 0}
          onSend={(text) => sendCommand(activeSessionIdRef.current, text)}
          onClose={closeCommandEditor}
          focusRequest={commandEditorFocus}
        />
      )}

      {isSettingsOpen && (
        <TerminalSettingsPopover
          settings={settings}
          onChange={updateSettings}
          onClose={closePopovers}
          onOpenHighlightRules={() => {
            setIsSettingsOpen(false);
            setIsHighlightRulesOpen(true);
          }}
          highlightRuleCount={highlightRules.length}
        />
      )}

      {isBroadcastOpen && (
        <BroadcastPopover
          sessions={displaySessions}
          hostsBySession={hostsBySession}
          selectedIds={broadcastIds}
          visibleIds={[...visibleIds, ...windowIds]}
          onChange={setBroadcastIds}
          onClose={closePopovers}
        />
      )}

      {isSnippetsOpen && (
        <TerminalSnippetsPopover
          snippets={snippets}
          onRunSnippet={handleRunSnippet}
          onAddSnippet={handleAddSnippet}
          onDeleteSnippet={handleDeleteSnippet}
          onClose={closePopovers}
        />
      )}

      {contextMenu && (() => {
        const inst = terminalInstances.current.get(contextMenu.sessionId);
        const targetSession = sessions.find((s) => s.id === contextMenu.sessionId);
        if (!inst || !targetSession) return null;
        const own = terminalWindows.get(targetSession.id);
        const actions = keyActionsFor(targetSession.id);
        return inWindowOf(
          targetSession.id,
          <TerminalContextMenu
            view={own?.view ?? window}
            isDetached={own !== undefined}
            onToggleWindow={() => toggleWindow(targetSession.id)}
            x={contextMenu.x}
            y={contextMenu.y}
            hasSelection={inst.term.hasSelection()}
            isConnected={targetSession.connected}
            hasShellIntegration={inst.shell.isActive}
            canSendPassword={targetSession.type === 'ssh' && Boolean(targetSession.host?.password)}
            onCopyLastOutput={() => copyLastOutput(targetSession.id)}
            onSendPassword={() => sendPassword(targetSession.id)}
            onOpenCommandEditor={actions.openCommandEditor}
            onCopy={() => {
              if (inst.term.hasSelection()) {
                void copyTextToClipboard(inst.term.getSelection(), true);
              }
            }}
            onPaste={() => {
              void readTextFromClipboard().then((text) => {
                if (text) pasteWithGuard(targetSession.id, text);
              });
            }}
            onSelectAll={() => inst.term.selectAll()}
            onSearch={actions.openSearchOverlay}
            onClear={() => inst.term.clear()}
            onSaveLog={() => void exportSessionLog(targetSession.id)}
            onReconnect={() => onReconnectSession?.(targetSession.id)}
            onDuplicate={() => duplicateSession(targetSession.id)}
            onSplitColumns={() => changeLayout('columns')}
            onSplitRows={() => changeLayout('rows')}
            onSplitGrid={() => changeLayout('grid')}
            onClose={() => {
              // A click has moved the focus to the entry, which disappears now.
              if (inst.host.ownerDocument.activeElement?.closest('[role="menu"]')) inst.term.focus();
              setContextMenu(null);
            }}
          />
        );
      })()}

      {pendingPaste && inWindowOf(
        pendingPaste.sessionId,
        <MultilinePasteModal
          text={pendingPaste.text}
          productionServers={productionTargets(pendingPaste.sessionId)}
          onConfirm={(disableWarning) => {
            if (disableWarning) {
              updateSettings({ ...settings, confirmMultilinePaste: false });
            }
            const term = terminalInstances.current.get(pendingPaste.sessionId)?.term;
            if (term) {
              term.paste(pendingPaste.text);
              term.focus();
            }
            setPendingPaste(null);
          }}
          onCancel={() => {
            terminalInstances.current.get(pendingPaste.sessionId)?.term.focus();
            setPendingPaste(null);
          }}
        />
      )}

      {pendingSnippet && (
        <SnippetVariablesModal
          snippet={pendingSnippet.snippet}
          variables={pendingSnippet.variables}
          onSubmit={(command) => {
            runSnippetCommand(pendingSnippet.snippet, command);
            setPendingSnippet(null);
          }}
          onCancel={() => {
            setPendingSnippet(null);
            focusActiveTerminal();
          }}
        />
      )}

      {isHighlightRulesOpen && (
        <HighlightRulesModal
          rules={highlightRules}
          onChange={(rules) => {
            setHighlightRules(rules);
            saveHighlightRules(rules);
          }}
          onClose={() => {
            setIsHighlightRulesOpen(false);
            focusActiveTerminal();
          }}
        />
      )}
    </div>
  );
};
