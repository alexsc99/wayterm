import type { Terminal } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';
import type { SerializeAddon } from '@xterm/addon-serialize';
import type { ShellIntegrationTracker } from './shellIntegration';

export type TerminalNoticeTone = 'info' | 'warning' | 'error' | 'success';

export type ShowToast = (message: string, type?: TerminalNoticeTone, duration?: number) => void;

/** Imperative access to terminal instances for App-driven status lines (reconnect, restore). */
export interface TerminalBridge {
  writeNotice: (sessionId: string, text: string, tone?: TerminalNoticeTone) => void;
  getSize: (sessionId: string) => { cols: number; rows: number } | null;
  /** Buffer contents incl. scrollback as escape sequences, or null if the terminal is unknown/empty. */
  serialize: (sessionId: string) => string | null;
  /** Writes a snapshot produced by `serialize` (restored scrollback). */
  writeSnapshot: (sessionId: string, data: string) => void;
  /** Working directory last reported by the shell (OSC 7). */
  getCwd: (sessionId: string) => string | null;
  /** The split view with the tabs in its panes. */
  getWorkspace: () => Workspace;
  /** Shows tabs that are open already in this split view. */
  showWorkspace: (workspace: Workspace) => void;
  /** Brings the window of a terminal that has its own to the front. */
  focusWindow: (sessionId: string) => void;
  /** Shows a message in the window of the terminal. False if it has none of its own. */
  showToastInWindow: (sessionId: string, ...toast: Parameters<ShowToast>) => boolean;
}

/** Live facts the shell reported about a session. */
export interface SessionMeta {
  /** Working directory (OSC 7). */
  cwd?: string;
  /** Window title (OSC 0/2). */
  title?: string;
  /** Shell integration marks (OSC 133) were received. */
  shellIntegration?: boolean;
}

/** Automatic reconnection after a loss. */
export interface SessionReconnectState {
  /** 1-based number of the pending/running attempt. */
  attempt: number;
  maxAttempts: number;
  phase: 'waiting' | 'retrying' | 'offline';
  delaySeconds?: number;
}

/** What is happening to a session that is not connected; one without a state is given up. */
export type SessionConnectionState =
  /** Somebody waits for this attempt. `hint`: what else it may need. */
  | { phase: 'connecting'; hint?: string }
  /** Only the user can log in. */
  | { phase: 'login' }
  | SessionReconnectState;

export type SplitLayout = 'single' | 'columns' | 'rows' | 'columns3' | 'grid';
/** Row-major pane index within the layout grid. */
export type Pane = number;
/** One entry per pane of the layout: `panes.length === paneCount(layout)`. */
export type PaneSessions = (string | null)[];

/** Grid shape of every layout; pane indices run row-major over it. */
export const LAYOUT_GRID: Readonly<Record<SplitLayout, { readonly cols: number; readonly rows: number }>> = {
  single: { cols: 1, rows: 1 },
  columns: { cols: 2, rows: 1 },
  rows: { cols: 1, rows: 2 },
  columns3: { cols: 3, rows: 1 },
  grid: { cols: 2, rows: 2 },
};

export const paneCount = (layout: SplitLayout) => LAYOUT_GRID[layout].cols * LAYOUT_GRID[layout].rows;

export type DividerAxis = 'columns' | 'rows';

/** One draggable boundary: `index` counts the boundaries along its axis. */
export interface DividerHandle {
  axis: DividerAxis;
  index: number;
}

export interface SplitDividerModel extends DividerHandle {
  /** Number of panes along the axis. */
  count: number;
  /** Boundary position and its allowed range as fractions of the space left after the dividers. */
  value: number;
  low: number;
  high: number;
  /** CSS offset (left for column boundaries, top for row boundaries). */
  offset: string;
}

export interface Workspace {
  layout: SplitLayout;
  panes: PaneSessions;
  focused: Pane;
}

export interface TerminalInstance {
  term: Terminal;
  /** Has the terminal in it and moves with it, also into another window. Belongs to no React component. */
  host: HTMLDivElement;
  /** Set while the terminal has a WebGL renderer, which belongs to one window. */
  disposeRenderer?: () => void;
  fit: FitAddon;
  serialize: SerializeAddon;
  shell: ShellIntegrationTracker;
}

export const describeReconnect = (state: SessionReconnectState) =>
  state.phase === 'offline'
    ? 'Kein Netzwerk – warte auf Verbindung …'
    : state.phase === 'retrying'
      ? `Verbinde neu … (Versuch ${state.attempt}/${state.maxAttempts})`
      : `Neuer Versuch in ${state.delaySeconds ?? 0} s (Versuch ${state.attempt}/${state.maxAttempts})`;
