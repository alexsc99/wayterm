import React, { useEffect, useRef } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import { SearchAddon } from '@xterm/addon-search';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { SerializeAddon } from '@xterm/addon-serialize';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import type { SSHSession, TerminalSettings } from '../types';
import { SyntaxHighlighterSession } from '../utils/terminalColors';
import type { HighlightRule } from '../utils/highlightRules';
import type { SessionMeta, TerminalBridge, TerminalInstance, TerminalNoticeTone, Workspace } from '../components/terminal/model';
import type { TerminalLook } from '../utils/background';
import { SelectionCopy } from '../components/terminal/selectionCopy';
import { ShellIntegrationTracker, type FinishedCommand } from '../components/terminal/shellIntegration';
import { createTerminalKeyHandler, type TerminalKeyActions } from './useTerminalShortcuts';
import { IS_WINDOWS, windowsPty } from '../utils/platform';
import { hasCommandKey } from '../utils/shortcuts';

/** Scrollback lines kept in a restore snapshot. */
const SNAPSHOT_SCROLLBACK = 5000;
/** Upper bound for one OSC 52 clipboard write (base64 characters). */
const MAX_OSC52_LENGTH = 1024 * 1024;

/** OSC 52 payload `<selection>;<base64>` to text; null for queries (`?`) and malformed data. */
function decodeOsc52(data: string): string | null {
  const separator = data.indexOf(';');
  const encoded = separator >= 0 ? data.slice(separator + 1) : '';
  if (!encoded || encoded === '?' || encoded.length > MAX_OSC52_LENGTH) return null;
  try {
    const binary = atob(encoded);
    return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
  } catch {
    return null;
  }
}

const NOTICE_COLORS: Record<TerminalNoticeTone, string> = {
  info: '36',
  warning: '33',
  error: '31',
  success: '32',
};

type SessionIdSetter = React.Dispatch<React.SetStateAction<Set<string>>>;

interface TerminalInstancesOptions extends TerminalKeyActions {
  sessions: SSHSession[];
  activeSessionId: string | null;
  isVisible: boolean;
  /** A dialog is in front and has the keyboard. */
  isCovered: boolean;
  /** Ids of the sessions in the panes of the main window (stable while unchanged). */
  visibleIds: string[];
  /** Ids of the sessions that are shown in windows of their own (new identity only when these change). */
  windowIds: string[];
  /** What the shortcuts do in a terminal, which depends on the window it is in. */
  keyActionsFor: (sessionId: string) => TerminalKeyActions;
  focusWindow: (sessionId: string) => void;
  showToastInWindow: TerminalBridge['showToastInWindow'];
  settings: TerminalSettings;
  /** Colours and transparency (new identity only when these change). */
  terminalLook: TerminalLook;
  /** Focus guards for the refocus effect (values of the triggering render). */
  renamingId: string | null;
  /** Of whichever menu is open. */
  menuAnchor: HTMLElement | null;
  terminalBridgeRef?: React.MutableRefObject<TerminalBridge | null>;
  containerRefs: React.MutableRefObject<Map<string, HTMLDivElement>>;
  terminalInstances: React.MutableRefObject<Map<string, TerminalInstance>>;
  searchAddonsRef: React.MutableRefObject<Map<string, SearchAddon>>;
  settingsRef: React.MutableRefObject<TerminalSettings>;
  /** Live syntax highlighting toggle, read for every output chunk. */
  syntaxHighlightingRef: React.MutableRefObject<boolean>;
  activeSessionIdRef: React.MutableRefObject<string | null>;
  sessionsRef: React.MutableRefObject<SSHSession[]>;
  scheduleFit: () => void;
  sendInputWithBroadcast: (originSession: SSHSession, data: string) => void;
  setContextMenu: (menu: { x: number; y: number; sessionId: string }) => void;
  setBellSessionIds: SessionIdSetter;
  setActivitySessionIds: SessionIdSetter;
  /** Facts reported by the shell, read by the bridge (cwd) and updated on OSC 0/2/7/133. */
  sessionMetaRef: React.MutableRefObject<Record<string, SessionMeta>>;
  updateSessionMeta: (sessionId: string, patch: SessionMeta) => void;
  onCommandFinished: (sessionId: string, command: FinishedCommand) => void;
  highlightRules: HighlightRule[];
  onHighlightTrigger: (sessionId: string, rule: HighlightRule, match: string) => void;
  /** The user has selected something in a program with mouse support, which has not copied it. */
  onProgramKeepsSelection: (sessionId: string) => void;
  showWorkspace: (workspace: Workspace) => void;
}

/**
 * xterm instance lifecycle per session: creation, addons, input/output wiring with flow-control acks,
 * disposal of closed sessions, one WebGL renderer per visible pane and live settings/colour theme updates.
 */
export function useTerminalInstances(options: TerminalInstancesOptions) {
  const {
    sessions,
    activeSessionId,
    isVisible,
    isCovered,
    visibleIds,
    windowIds,
    settings,
    terminalLook,
    renamingId,
    menuAnchor,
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
    copyTextToClipboard,
    readTextFromClipboard,
    setContextMenu,
    setBellSessionIds,
    setActivitySessionIds,
    sessionMetaRef,
    highlightRules,
  } = options;
  // Callbacks registered once per terminal call the latest props through this ref.
  const latestRef = useRef(options);
  latestRef.current = options;
  // One WebGL renderer per visible pane, keyed by session id.
  const webglAddonsRef = useRef<Map<string, WebglAddon>>(new Map());
  const windowIdsRef = useRef(windowIds);
  windowIdsRef.current = windowIds;
  // Latest theme for terminals created after a theme change.
  const terminalLookRef = useRef(terminalLook);
  terminalLookRef.current = terminalLook;
  const dataListenersRef = useRef<Map<string, () => void>>(new Map());
  // Output received but not yet parsed by xterm, per session (flow control units: bytes for SSH, chars otherwise).
  const unackedOutputRef = useRef<Map<string, number>>(new Map());
  const highlightersRef = useRef<Map<string, SyntaxHighlighterSession>>(new Map());
  const uiCleanupsRef = useRef<Map<string, () => void>>(new Map());

  useEffect(() => {
    if (!terminalBridgeRef) return;
    terminalBridgeRef.current = {
      writeNotice: (sessionId, text, tone = 'info') => {
        terminalInstances.current
          .get(sessionId)
          ?.term.write(`\r\n\x1b[${NOTICE_COLORS[tone]}m[${text}]\x1b[0m\r\n`);
      },
      getSize: (sessionId) => {
        const term = terminalInstances.current.get(sessionId)?.term;
        return term ? { cols: term.cols, rows: term.rows } : null;
      },
      serialize: (sessionId) => {
        const instance = terminalInstances.current.get(sessionId);
        if (!instance) return null;
        const data = instance.serialize.serialize({
          scrollback: SNAPSHOT_SCROLLBACK,
          excludeAltBuffer: true,
          excludeModes: true,
        });
        // eslint-disable-next-line no-control-regex
        return /\S/.test(data.replace(/\x1b\[[0-9;?:]*[ -/]*[@-~]/g, '')) ? data : null;
      },
      writeSnapshot: (sessionId, data) => {
        terminalInstances.current.get(sessionId)?.term.write(`${data}\x1b[0m\r\n`);
      },
      getCwd: (sessionId) => sessionMetaRef.current[sessionId]?.cwd ?? null,
      getWorkspace: () => latestRef.current.workspaceRef.current,
      showWorkspace: (workspace) => latestRef.current.showWorkspace(workspace),
      focusWindow: (sessionId) => latestRef.current.focusWindow(sessionId),
      showToastInWindow: (...args) => latestRef.current.showToastInWindow(...args),
    };
    return () => {
      terminalBridgeRef.current = null;
    };
  }, [terminalBridgeRef, terminalInstances]);

  // Cleanup on component unmount
  useEffect(() => {
    return () => {
      webglAddonsRef.current.forEach((addon) => {
        try {
          addon.dispose();
        } catch {
          // Ignore
        }
      });
      webglAddonsRef.current.clear();

      dataListenersRef.current.forEach((unsubscribe) => {
        try {
          unsubscribe();
        } catch {
          // Ignore
        }
      });
      dataListenersRef.current.clear();
      // Pending write callbacks die with the terminals; release them so the backend does not stay paused.
      unackedOutputRef.current.forEach((amount, id) => window.electronAPI?.ackTerminalData(id, amount));
      unackedOutputRef.current.clear();
      terminalInstances.current.forEach((instance) => {
        try {
          instance.term.dispose();
        } catch {
          // Ignore
        }
      });
      terminalInstances.current.clear();
      searchAddonsRef.current.forEach((addon) => {
        try {
          addon.dispose();
        } catch {
          // Ignore
        }
      });
      searchAddonsRef.current.clear();
      highlightersRef.current.clear();
      uiCleanupsRef.current.forEach((cleanup) => {
        try {
          cleanup();
        } catch {
          // Ignore
        }
      });
      uiCleanupsRef.current.clear();
    };
  }, [searchAddonsRef, terminalInstances]);

  // Setup terminal instance per session
  useEffect(() => {
    sessions.forEach((session) => {
      if (terminalInstances.current.has(session.id)) return;

      const surface = containerRefs.current.get(session.id);
      if (!surface) return;
      const host = document.createElement('div');
      host.className = 'h-full w-full min-w-0 min-h-0 overflow-hidden';
      surface.appendChild(host);

      const highlighter = new SyntaxHighlighterSession({
        onTrigger: (rule, match) => latestRef.current.onHighlightTrigger(session.id, rule, match),
      });
      highlighter.setRules(latestRef.current.highlightRules);
      highlightersRef.current.set(session.id, highlighter);

      const currentSettings = settingsRef.current;
      const openLink = (event: MouseEvent, uri: string) => {
        if (settingsRef.current.openLinksWithCmdClick && !hasCommandKey(event)) return;
        void window.electronAPI?.openExternalUrl(uri);
      };
      const term = new Terminal({
        fontFamily: currentSettings.fontFamily,
        fontSize: currentSettings.fontSize,
        lineHeight: currentSettings.lineHeight,
        cursorBlink: currentSettings.cursorBlink,
        cursorStyle: currentSettings.cursorStyle,
        scrollback: currentSettings.scrollback,
        smoothScrollDuration: 0,
        fastScrollModifier: 'alt',
        allowProposedApi: true,
        // Exit-status marks of shell integration.
        overviewRulerWidth: 8,
        ...(session.type === 'local' ? { windowsPty: windowsPty() } : {}),
        ...terminalLookRef.current.options,
        // Links that programs mark as such (OSC 8). xterm itself would open them in a window of the app.
        linkHandler: { activate: openLink },
      });

      const fitAddon = new FitAddon();
      term.loadAddon(fitAddon);

      const searchAddon = new SearchAddon();
      term.loadAddon(searchAddon);
      searchAddonsRef.current.set(session.id, searchAddon);

      term.loadAddon(new WebLinksAddon(openLink));

      // Correct cell widths for emoji and East Asian characters.
      term.loadAddon(new Unicode11Addon());
      term.unicode.activeVersion = '11';

      const serializeAddon = new SerializeAddon();
      term.loadAddon(serializeAddon);

      term.open(host);

      // Fitting is shared by all visible panes, including the backend resize.
      scheduleFit();

      const shellTracker = new ShellIntegrationTracker(term, {
        onActivated: () => latestRef.current.updateSessionMeta(session.id, { shellIntegration: true }),
        onCwd: (cwd) => latestRef.current.updateSessionMeta(session.id, { cwd }),
        onCommandFinished: (command) => latestRef.current.onCommandFinished(session.id, command),
      });
      const titleDisposable = term.onTitleChange((title) => {
        // Without a title of its own a program gets its path on Windows, `C:\\…\\pwsh.exe`, which says nothing in a tab.
        const isProgramPath = IS_WINDOWS && session.type === 'local' && /\.exe\s*$/i.test(title);
        latestRef.current.updateSessionMeta(session.id, { title: isProgramPath ? undefined : title.trim() || undefined });
      });
      const selectionCopy = new SelectionCopy(term, {
        isEnabled: () => settingsRef.current.copyOnSelect,
        copy: (text) => latestRef.current.copyTextToClipboard(text, true),
        onNothingCopied: () => latestRef.current.onProgramKeepsSelection(session.id),
      });
      // OSC 52: clipboard writes only (queries are never answered), behind a setting or after a selection with the mouse.
      const osc52Disposable = term.parser.registerOscHandler(52, (data) => {
        const isSelection = selectionCopy.acceptsFromProgram();
        if (!settingsRef.current.allowOsc52 && !isSelection) return true;
        const text = decodeOsc52(data);
        if (text) void latestRef.current.copyTextToClipboard(text, true);
        return true;
      });

      /** Neither in the active tab nor in a window of its own. */
      const isInBackground = () => activeSessionIdRef.current !== session.id && !windowIdsRef.current.includes(session.id);

      // Terminal bell indicator for background tabs
      const bellDisposable = term.onBell(() => {
        if (isInBackground()) {
          setBellSessionIds((prev) => {
            if (prev.has(session.id)) return prev;
            const next = new Set(prev);
            next.add(session.id);
            return next;
          });
        }
      });

      // Terminal user input -> send to backend (with optional Split Broadcast)
      term.onData((data) => {
        const liveSession = sessionsRef.current.find((s) => s.id === session.id) || session;
        sendInputWithBroadcast(liveSession, data);
      });

      // PuTTY-style Copy-on-Select & Configurable Right-Click
      const selectionDisposable = term.onSelectionChange(() => {
        // Avoid overwriting clipboard while typing inside ⌘F search box
        if (host.ownerDocument.activeElement?.hasAttribute('data-terminal-search')) return;
        selectionCopy.selected();
      });
      // Before xterm gets the press, and after it has handled the release, wherever that happens.
      const handleMouseDown = (e: MouseEvent) => {
        selectionCopy.pressed(e);
        (host.ownerDocument.defaultView ?? window).addEventListener('mouseup', (release) => setTimeout(() => selectionCopy.released(release)), { capture: true, once: true });
      };
      host.addEventListener('mousedown', handleMouseDown, true);

      const handleContextMenu = async (e: MouseEvent) => {
        e.preventDefault();
        if (settingsRef.current.rightClickMode === 'menu') {
          setContextMenu({ x: e.clientX, y: e.clientY, sessionId: session.id });
          return;
        }
        // Selected and pasted at once: the text has to be in the clipboard by then.
        await selectionCopy.flush();
        const text = await readTextFromClipboard();
        term.clearSelection();
        term.focus();
        if (text) {
          latestRef.current.pasteWithGuard(session.id, text);
        }
      };
      host.addEventListener('contextmenu', handleContextMenu);
      // „Einfügen“ in the menu bar: xterm would take the text without any question.
      const handleNativePaste = (e: ClipboardEvent) => {
        e.preventDefault();
        e.stopPropagation();
        latestRef.current.pasteWithGuard(session.id, e.clipboardData?.getData('text/plain') ?? '');
      };
      host.addEventListener('paste', handleNativePaste, true);

      uiCleanupsRef.current.set(session.id, () => {
        selectionCopy.dispose();
        bellDisposable.dispose();
        selectionDisposable.dispose();
        titleDisposable.dispose();
        osc52Disposable.dispose();
        shellTracker.dispose();
        host.removeEventListener('mousedown', handleMouseDown, true);
        host.removeEventListener('contextmenu', handleContextMenu);
        host.removeEventListener('paste', handleNativePaste, true);
      });

      term.attachCustomKeyEventHandler(createTerminalKeyHandler(term, session.id, {
        get current() {
          return latestRef.current.keyActionsFor(session.id);
        },
      }));

      // Subscribe to incoming stream
      if (window.electronAPI) {
        // Clean up previous listener for this session id if any
        const existingUnsub = dataListenersRef.current.get(session.id);
        if (existingUnsub) {
          try {
            existingUnsub();
          } catch {
            // Ignore
          }
          dataListenersRef.current.delete(session.id);
        }

        const writeStreamChunk = (chunk: string | Uint8Array) => {
          const size = typeof chunk === 'string' ? chunk.length : chunk.byteLength;
          const unacked = unackedOutputRef.current;
          unacked.set(session.id, (unacked.get(session.id) ?? 0) + size);
          const acknowledge = () => {
            const remaining = (unacked.get(session.id) ?? 0) - size;
            if (remaining > 0) unacked.set(session.id, remaining);
            else unacked.delete(session.id);
            window.electronAPI?.ackTerminalData(session.id, size);
          };
          const formatted = highlighter.process(chunk, syntaxHighlightingRef.current);
          if (!formatted) {
            acknowledge();
            return;
          }
          term.write(formatted, acknowledge);
          if (isInBackground()) {
            setActivitySessionIds((prev) => {
              if (prev.has(session.id)) return prev;
              const next = new Set(prev);
              next.add(session.id);
              return next;
            });
          }
        };

        let unsubscribe: (() => void) | undefined;
        if (session.type === 'local') {
          unsubscribe = window.electronAPI.onLocalTermData(session.id, (chunk) => {
            writeStreamChunk(chunk);
          });
        } else if (session.type === 'serial') {
          unsubscribe = window.electronAPI.onSerialData(session.id, (chunk) => {
            writeStreamChunk(chunk);
          });
        } else {
          unsubscribe = window.electronAPI.onSSHData(session.id, (chunk) => {
            writeStreamChunk(chunk);
          });
        }
        if (typeof unsubscribe === 'function') {
          dataListenersRef.current.set(session.id, unsubscribe);
        }
      }

      terminalInstances.current.set(session.id, { term, host, fit: fitAddon, serialize: serializeAddon, shell: shellTracker });
    });

    // Cleanup closed sessions
    const activeIds = new Set(sessions.map((s) => s.id));
    terminalInstances.current.forEach((instance, id) => {
      if (!activeIds.has(id)) {
        const webglAddon = webglAddonsRef.current.get(id);
        if (webglAddon) {
          try {
            webglAddon.dispose();
          } catch {
            // Ignore
          }
          webglAddonsRef.current.delete(id);
        }
        const searchAddon = searchAddonsRef.current.get(id);
        if (searchAddon) {
          try {
            searchAddon.dispose();
          } catch {
            // Ignore
          }
          searchAddonsRef.current.delete(id);
        }
        highlightersRef.current.delete(id);
        unackedOutputRef.current.delete(id);
        const uiCleanup = uiCleanupsRef.current.get(id);
        if (uiCleanup) {
          try {
            uiCleanup();
          } catch {
            // Ignore
          }
          uiCleanupsRef.current.delete(id);
        }
        const unsubscribe = dataListenersRef.current.get(id);
        if (unsubscribe) {
          try {
            unsubscribe();
          } catch {
            // Ignore
          }
          dataListenersRef.current.delete(id);
        }
        try {
          instance.term.dispose();
        } catch {
          // Ignore
        }
        instance.host.remove();
        terminalInstances.current.delete(id);
      }
    });

    dataListenersRef.current.forEach((unsubscribe, id) => {
      if (!activeIds.has(id)) {
        try {
          unsubscribe();
        } catch {
          // Ignore
        }
        dataListenersRef.current.delete(id);
      }
    });
  }, [sessions]);

  // Custom highlight rules apply to every running session.
  useEffect(() => {
    highlightersRef.current.forEach((highlighter) => highlighter.setRules(highlightRules));
  }, [highlightRules]);

  // One WebglAddon per visible pane or window: switching focus between split panes neither disposes nor recreates a
  // renderer.
  useEffect(() => {
    const addons = webglAddonsRef.current;
    const visible = new Set([...(isVisible ? visibleIds : []), ...windowIds]);

    addons.forEach((addon, id) => {
      const instance = terminalInstances.current.get(id);
      if (instance && visible.has(id)) return;
      if (instance?.disposeRenderer) instance.disposeRenderer();
      else addon.dispose();
      addons.delete(id);
      if (instance) {
        try {
          instance.term.refresh(0, instance.term.rows - 1);
        } catch {
          // Ignore
        }
      }
    });

    visible.forEach((id) => {
      if (addons.has(id)) return;
      const instance = terminalInstances.current.get(id);
      if (!instance) return;
      try {
        const webgl = new WebglAddon();
        webgl.onContextLoss(() => {
          try {
            webgl.dispose();
          } catch {
            // Ignore
          }
          if (addons.get(id) === webgl) {
            addons.delete(id);
          }
          try {
            instance.term.refresh(0, instance.term.rows - 1);
          } catch {
            // Ignore
          }
        });
        instance.term.loadAddon(webgl);
        addons.set(id, webgl);
        instance.disposeRenderer = () => {
          instance.disposeRenderer = undefined;
          if (addons.get(id) === webgl) addons.delete(id);
          try {
            webgl.dispose();
          } catch {
            // Ignore
          }
        };
      } catch {
        // Fallback to standard renderer
      }
    });

    scheduleFit();
  }, [visibleIds, windowIds, isVisible, sessions.length]);

  // Re-fit, repaint and refocus the active terminal on session switch, tab visibility change, after renaming a tab,
  // when a menu closes or once it is usable.
  // The end of the login dialog and the connection are reported in any order.
  const isActiveUsable = !isCovered && sessions.some((session) => session.id === activeSessionId && session.connected);
  useEffect(() => {
    if (!isVisible || !activeSessionId) return;

    const instance = terminalInstances.current.get(activeSessionId);
    if (!instance) return;

    scheduleFit();
    try {
      instance.term.refresh(0, instance.term.rows - 1);
      const focused = document.activeElement;
      const isFocusFree = !isCovered && (!focused || focused === document.body);
      if (!renamingId && !menuAnchor && (isFocusFree || focused?.closest('.xterm'))) {
        instance.term.focus();
      }
    } catch {
      // Ignore
    }
    // `visibleIds`: a terminal takes the focus only once its pane is shown, which is later than the choice of the tab.
  }, [activeSessionId, visibleIds, isVisible, sessions.length, isActiveUsable, renamingId, menuAnchor]);

  // Apply persistent Terminal Settings live to all terminal instances
  useEffect(() => {
    terminalInstances.current.forEach(({ term }) => {
      try {
        term.options.fontSize = settings.fontSize;
        term.options.fontFamily = settings.fontFamily;
        term.options.lineHeight = settings.lineHeight;
        term.options.cursorStyle = settings.cursorStyle;
        term.options.cursorBlink = settings.cursorBlink;
        term.options.scrollback = settings.scrollback;
      } catch {
        // Ignore
      }
    });
    webglAddonsRef.current.forEach((addon) => {
      try {
        addon.clearTextureAtlas();
      } catch {
        // Ignore
      }
    });
    scheduleFit();
  }, [settings]);

  // Apply the colour theme live to all terminal instances
  useEffect(() => {
    terminalInstances.current.forEach(({ term }) => {
      try {
        Object.assign(term.options, terminalLook.options);
      } catch {
        // Ignore
      }
    });

    webglAddonsRef.current.forEach((addon) => {
      try {
        addon.clearTextureAtlas();
      } catch {
        // Ignore
      }
    });

    terminalInstances.current.forEach(({ term }) => {
      try {
        if (term.rows > 0) {
          term.refresh(0, term.rows - 1);
        }
      } catch {
        // Ignore
      }
    });
  }, [terminalLook]);
}
