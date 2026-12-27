import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { SearchAddon } from '@xterm/addon-search';
import { Search, SquareArrowOutDownLeft, SquareTerminal } from 'lucide-react';
import type { SSHHost, SSHSession } from '../../types';
import { useTerminalSearch } from '../../hooks/useTerminalSearch';
import type { TerminalWindow } from '../../hooks/useTerminalWindows';
import { HOST_COLOR_CLASSES, HOST_COLOR_NAMES } from '../../utils/hostGroups';
import { IS_WINDOWS, WINDOW_BUTTONS_WIDTH } from '../../utils/platform';
import { shortcutKeys, shortcutName } from '../../utils/shortcuts';
import { ProductionBadge } from '../hosts/ProductionBadge';
import { ToastContainer, type ToastItem } from '../Toast';
import { CommandEditorPanel } from './CommandEditorPanel';
import { keepTerminalFocus } from './keepFocus';
import type { SessionConnectionState, ShowToast, TerminalInstance } from './model';
import { SessionPane } from './SessionPane';
import { TerminalSearchOverlay } from './TerminalSearchOverlay';

/** What shortcuts and messages of a terminal need from the window it is in. */
export interface TerminalWindowActions {
  openSearch: () => void;
  closeSearch: () => void;
  isSearchOpenRef: React.MutableRefObject<boolean>;
  openCommandEditor: () => void;
  showToast: ShowToast;
}

interface DetachedTerminalProps {
  session: SSHSession;
  /** As it is saved now. */
  host?: SSHHost;
  view: TerminalWindow['view'];
  /** Of the terminal, as in the panes of the main window. */
  background: string;
  highlightBroadcast: boolean;
  copiedBadgeVisible: boolean;
  connectionState?: SessionConnectionState;
  terminalInstances: React.MutableRefObject<Map<string, TerminalInstance>>;
  searchAddonsRef: React.MutableRefObject<Map<string, SearchAddon>>;
  containerRefs: React.MutableRefObject<Map<string, HTMLDivElement>>;
  /** Where the window registers what it can do, by session. */
  actionsRef: React.MutableRefObject<Map<string, TerminalWindowActions>>;
  surfaceRef: (element: HTMLDivElement | null) => void;
  scheduleFit: () => void;
  commandEditor: { historyKey: string; broadcastCount: number; isProduction: boolean; onSend: (text: string) => void };
  onAttach: () => void;
  onOpenAppearance?: () => void;
  onReconnect?: () => void;
  onCancelConnect?: () => void;
  onDuplicate?: () => void;
  onDropPaths: (paths: string[]) => void;
}

const HEADER_BUTTON = 'no-drag shrink-0 flex items-center gap-1.5 p-1.5 rounded-lg text-[11px] text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 transition-colors cursor-pointer';
const NO_OP = () => {};

/** Content of a window with a single terminal. */
export const DetachedTerminal: React.FC<DetachedTerminalProps> = ({
  session,
  host,
  view,
  background,
  highlightBroadcast,
  copiedBadgeVisible,
  connectionState,
  terminalInstances,
  searchAddonsRef,
  containerRefs,
  actionsRef,
  surfaceRef,
  scheduleFit,
  commandEditor,
  onAttach,
  onOpenAppearance,
  onReconnect,
  onCancelConnect,
  onDuplicate,
  onDropPaths,
}) => {
  const { id, title } = session;
  const isProduction = host?.isProduction === true;
  const search = useTerminalSearch({ activeSessionIdRef: useRef<string | null>(id), searchAddonsRef, terminalInstances });
  const [editorFocus, setEditorFocus] = useState<number | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  // Stable, because a new function restarts the timers of all toasts.
  const dismissToast = useCallback((toastId: string) => setToasts((prev) => prev.filter((toast) => toast.id !== toastId)), []);

  const focusTerminal = () => terminalInstances.current.get(id)?.term.focus();
  const openCommandEditor = () => setEditorFocus((count) => (count ?? 0) + 1);
  const closeCommandEditor = () => {
    setEditorFocus(null);
    focusTerminal();
  };

  useLayoutEffect(() => {
    actionsRef.current.set(id, {
      openSearch: search.openSearchOverlay,
      closeSearch: search.closeSearchOverlay,
      isSearchOpenRef: search.isSearchOpenRef,
      openCommandEditor,
      showToast: (message, type = 'info', duration) =>
        setToasts((prev) => [...prev, { id: `toast_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, type, message, duration }]),
    });
  });
  useLayoutEffect(() => {
    const actions = actionsRef.current;
    return () => {
      actions.delete(id);
    };
  }, [actionsRef, id]);

  // For the list of windows of the system.
  useEffect(() => {
    view.document.title = title;
  }, [view, title]);

  useEffect(() => {
    // One of the main window would only look at the frames of that window.
    const observer = new view.ResizeObserver(scheduleFit);
    const surface = containerRefs.current.get(id);
    if (surface) observer.observe(surface);
    const takeFocus = () => {
      if (view.document.activeElement === view.document.body) focusTerminal();
    };
    view.addEventListener('focus', takeFocus);
    // On a monitor with another scale the size stays the same for the observer, but not for the rows and columns.
    view.addEventListener('resize', scheduleFit);
    focusTerminal();
    return () => {
      observer.disconnect();
      view.removeEventListener('focus', takeFocus);
      view.removeEventListener('resize', scheduleFit);
    };
  }, [view, id]);

  // Everything else that has a shortcut is an action of the terminal, which has the focus.
  const openAppearanceRef = useRef(onOpenAppearance);
  openAppearanceRef.current = onOpenAppearance;
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const keys = shortcutKeys(event, { isInShell: false });
      if (!keys.metaKey || keys.shiftKey || keys.altKey || keys.code !== 'Comma') return;
      event.preventDefault();
      openAppearanceRef.current?.();
    };
    view.addEventListener('keydown', handleKeyDown);
    return () => view.removeEventListener('keydown', handleKeyDown);
  }, [view]);

  return (
    <div className="h-screen w-screen flex flex-col overflow-hidden">
      <header
        style={{ paddingLeft: IS_WINDOWS ? 12 : WINDOW_BUTTONS_WIDTH }}
        className="h-10 shrink-0 flex items-center gap-2 border-b border-zinc-800/80 surface-header titlebar-drag-region window-controls-space"
        onMouseDown={keepTerminalFocus}
      >
        {host?.color && (
          <span title={`Farbe des Hosts: ${HOST_COLOR_NAMES[host.color]}`} className={`shrink-0 w-1 h-4 rounded-full ${HOST_COLOR_CLASSES[host.color].dot}`} />
        )}
        <span
          title={session.connected ? 'Verbunden' : 'Getrennt'}
          className={`shrink-0 w-1.5 h-1.5 rounded-full ${session.connected ? 'bg-emerald-500' : connectionState ? 'bg-amber-400' : 'bg-red-500'}`}
        />
        <span className="min-w-0 truncate text-xs font-medium text-zinc-200" title={title}>{title}</span>
        {isProduction && <ProductionBadge />}
        {copiedBadgeVisible && view.document.hasFocus() && (
          <span className="shrink-0 px-2 py-0.5 rounded-md text-[11px] font-medium bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">✓ Kopiert</span>
        )}
        <div className="ml-auto shrink-0 flex items-center gap-1">
          <button
            type="button"
            onClick={search.openSearchOverlay}
            aria-label={`Im Terminal suchen (${shortcutName('⌘F', 'shell')})`}
            title={`Im Terminal suchen (${shortcutName('⌘F', 'shell')})`}
            className={HEADER_BUTTON}
          ><Search className="w-3.5 h-3.5" /></button>
          <button
            type="button"
            onClick={editorFocus === null ? openCommandEditor : closeCommandEditor}
            aria-pressed={editorFocus !== null}
            aria-label={`Befehlseditor (${shortcutName('⌘E', 'shell')})`}
            title={`Befehlseditor (${shortcutName('⌘E', 'shell')})`}
            className={HEADER_BUTTON}
          ><SquareTerminal className="w-3.5 h-3.5" /></button>
          <button
            type="button"
            onClick={onAttach}
            aria-label="Zurück ins Hauptfenster"
            title={`Zurück ins Hauptfenster (${shortcutName('⌘⇧N', 'shell')}), wie beim Schließen des Fensters`}
            className={HEADER_BUTTON}
          >
            <SquareArrowOutDownLeft className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Ins Hauptfenster</span>
          </button>
        </div>
      </header>
      <div className="relative flex-1 min-h-0 overflow-hidden" style={{ backgroundColor: background }}>
        {search.isSearchOpen && (
          <TerminalSearchOverlay
            inputRef={search.searchInputRef}
            query={search.searchQuery}
            caseSensitive={search.caseSensitive}
            matchWholeWord={search.matchWholeWord}
            onQueryChange={search.changeQuery}
            onClearQuery={search.clearQuery}
            onFindNext={search.findNext}
            onFindPrevious={search.findPrevious}
            onToggleCaseSensitive={search.toggleCaseSensitive}
            onToggleWholeWord={search.toggleWholeWord}
            onClose={search.closeSearchOverlay}
          />
        )}
        <SessionPane
          session={session}
          visible
          pane={0}
          highlightBroadcast={highlightBroadcast}
          style={{ inset: 0 }}
          isFocusedPane={false}
          isProduction={isProduction}
          header={null}
          connectionState={connectionState}
          surfaceRef={surfaceRef}
          onSurfacePointerDown={NO_OP}
          onTerminalFocus={NO_OP}
          onReconnect={onReconnect}
          onCancelConnect={onCancelConnect}
          onDuplicate={onDuplicate}
          onDropPaths={onDropPaths}
        />
      </div>
      {editorFocus !== null && (
        <CommandEditorPanel targetLabel={title} {...commandEditor} onClose={closeCommandEditor} focusRequest={editorFocus} />
      )}
      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
};
