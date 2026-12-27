import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, MutableRefObject, RefObject } from 'react';
import type { SSHSession } from '../types';
import { LAYOUT_GRID } from '../components/terminal/model';
import type { DividerAxis, DividerHandle, Pane, SplitDividerModel, SplitLayout, TerminalInstance, Workspace } from '../components/terminal/model';
import { moveTerminal } from '../components/terminal/moveTerminal';
import * as transitions from '../components/terminal/workspace';

interface SplitWorkspaceOptions {
  sessions: SSHSession[];
  /** Sessions with a window of their own, which are in no pane. */
  detached: ReadonlyMap<string, unknown>;
  activeSessionId: string | null;
  isVisible: boolean;
  activeSessionIdRef: MutableRefObject<string | null>;
  sessionsRef: MutableRefObject<SSHSession[]>;
  onSelectSessionRef: MutableRefObject<(id: string) => void>;
  isVisibleRef: MutableRefObject<boolean>;
  terminalInstances: MutableRefObject<Map<string, TerminalInstance>>;
  containerRefs: MutableRefObject<Map<string, HTMLDivElement>>;
  rootContainerRef: RefObject<HTMLDivElement>;
}

interface PendingResize {
  timer: number;
  size: string;
}

/** Boundary fractions per axis; lengths are `cols - 1` and `rows - 1` of the current layout. */
interface SplitSizes {
  cols: number[];
  rows: number[];
}

const DIVIDER_SIZE = 6;
const MIN_PANE_SIZE: Record<DividerAxis, number> = { columns: 160, rows: 100 };
/** Trailing delay before a changed terminal size is reported to the backend. */
const BACKEND_RESIZE_DELAY_MS = 80;

const evenSizes = (layout: SplitLayout): SplitSizes => ({
  cols: transitions.evenBoundaries(LAYOUT_GRID[layout].cols),
  rows: transitions.evenBoundaries(LAYOUT_GRID[layout].rows),
});

/** Sizes for the layout's grid shape: kept while the shape matches, evenly spaced after a change. */
function shapeSizes(sizes: SplitSizes, layout: SplitLayout): SplitSizes {
  const { cols, rows } = LAYOUT_GRID[layout];
  return sizes.cols.length === cols - 1 && sizes.rows.length === rows - 1 ? sizes : evenSizes(layout);
}

/** CSS start and length of grid track `index` of `count` between the given boundaries. */
function track(boundaries: readonly number[], index: number, count: number) {
  const start = index === 0 ? 0 : boundaries[index - 1];
  const end = index === count - 1 ? 1 : boundaries[index];
  const dividers = (count - 1) * DIVIDER_SIZE;
  return {
    start: `calc(${start * 100}% + ${index * DIVIDER_SIZE - start * dividers}px)`,
    length: `calc(${(end - start) * 100}% - ${(end - start) * dividers}px)`,
  };
}

/** Split-pane workspace: pane assignment, divider positions and fitting of visible terminals. */
export function useSplitWorkspace({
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
}: SplitWorkspaceOptions) {
  const attachedIds = useMemo(
    () => sessions.flatMap(({ id }) => (detached.has(id) ? [] : [id])),
    [sessions, detached],
  );
  const attachedIdsRef = useRef(attachedIds);
  attachedIdsRef.current = attachedIds;
  const detachedRef = useRef(detached);
  detachedRef.current = detached;
  const [workspace, setWorkspace] = useState<Workspace>(() =>
    transitions.reconcileWorkspace(
      transitions.INITIAL_WORKSPACE,
      { ids: new Set<string>(), active: null },
      attachedIds,
      activeSessionId,
    ),
  );
  // Source of truth for event handlers; `workspace` state mirrors it for rendering.
  const workspaceRef = useRef(workspace);
  const [sizes, setSizes] = useState<SplitSizes>(() => evenSizes(workspace.layout));
  const sizesRef = useRef(sizes);
  const viewportRef = useRef<HTMLDivElement>(null);
  const previousIdsRef = useRef<ReadonlySet<string>>(new Set(attachedIds));
  const previousActiveRef = useRef(activeSessionId);
  const previousConnectedRef = useRef<Map<string, boolean>>(new Map());
  const rafRef = useRef<number | null>(null);
  const windowFitTimerRef = useRef<number | null>(null);
  const surfaceObserverRef = useRef<ResizeObserver | null>(null);
  const surfaceCallbacksRef = useRef<Map<string, (element: HTMLDivElement | null) => void>>(new Map());
  /** Last size reported to each session's backend, as `"cols x rows"`. */
  const lastSentSizeRef = useRef<Map<string, string>>(new Map());
  const pendingResizesRef = useRef<Map<string, PendingResize>>(new Map());

  const commit = useCallback((next: Workspace) => {
    if (next !== workspaceRef.current) {
      workspaceRef.current = next;
      setWorkspace(next);
    }
    const focusedId = next.panes[next.focused];
    if (focusedId !== null && focusedId !== activeSessionIdRef.current) {
      activeSessionIdRef.current = focusedId;
      onSelectSessionRef.current(focusedId);
    }
  }, [activeSessionIdRef, onSelectSessionRef]);

  /**
   * Computed here and not in `setSizes`: React may run an updater again for every render, and the new object it
   * returns each time would set off the layout effect below without end.
   */
  const changeSizes = useCallback((update: (previous: SplitSizes) => SplitSizes) => {
    const next = update(sizesRef.current);
    if (next === sizesRef.current) return;
    sizesRef.current = next;
    setSizes(next);
  }, []);

  // Layout effect: a closed or added session is re-assigned before the stale panes are painted.
  useLayoutEffect(() => {
    const previous = { ids: previousIdsRef.current, active: previousActiveRef.current };
    previousIdsRef.current = new Set(attachedIds);
    previousActiveRef.current = activeSessionId;
    commit(transitions.reconcileWorkspace(workspaceRef.current, previous, attachedIds, activeSessionId));
  }, [attachedIds, activeSessionId, commit]);

  const changeLayout = useCallback((layout: SplitLayout) => {
    commit(transitions.changeLayout(workspaceRef.current, layout, attachedIdsRef.current));
  }, [commit]);
  const selectSession = useCallback((id: string) => commit(transitions.selectSession(workspaceRef.current, id)), [commit]);
  const assignSessionToPane = useCallback((pane: Pane, id: string) => commit(transitions.assignSessionToPane(workspaceRef.current, pane, id)), [commit]);
  const focusPane = useCallback((pane: Pane) => commit(transitions.focusPane(workspaceRef.current, pane)), [commit]);
  const swapPanes = useCallback(() => commit(transitions.swapPanes(workspaceRef.current)), [commit]);

  /** Reports a changed terminal size to the backend once it has settled. */
  const queueBackendResize = useCallback((id: string) => {
    const instance = terminalInstances.current.get(id);
    const type = sessionsRef.current.find((session) => session.id === id)?.type;
    if (!instance || (type !== 'local' && type !== 'ssh')) return;
    const size = `${instance.term.cols}x${instance.term.rows}`;
    const pending = pendingResizesRef.current.get(id);
    if (pending?.size === size) return;
    if (pending) {
      window.clearTimeout(pending.timer);
      pendingResizesRef.current.delete(id);
    }
    if (lastSentSizeRef.current.get(id) === size) return;
    const timer = window.setTimeout(() => {
      pendingResizesRef.current.delete(id);
      const term = terminalInstances.current.get(id)?.term;
      if (!term) return;
      // The size at fire time counts, not the one that started the timer.
      const current = `${term.cols}x${term.rows}`;
      if (lastSentSizeRef.current.get(id) === current) return;
      if (type === 'local') window.electronAPI?.resizeLocalTerm(id, term.cols, term.rows);
      else window.electronAPI?.resizeSSH(id, term.cols, term.rows);
      lastSentSizeRef.current.set(id, current);
    }, BACKEND_RESIZE_DELAY_MS);
    pendingResizesRef.current.set(id, { timer, size });
  }, [sessionsRef, terminalInstances]);

  const fitTerminals = useCallback((ids: Iterable<string>) => {
    for (const id of ids) {
      const instance = terminalInstances.current.get(id);
      const element = containerRefs.current.get(id);
      if (!instance || !element || element.clientWidth <= 0 || element.clientHeight <= 0) continue;
      const { term } = instance;
      const { cols, rows } = term;
      try {
        instance.fit.fit();
        if (term.cols !== cols || term.rows !== rows) term.refresh(0, term.rows - 1);
      } catch {
        // A pane can become hidden between the layout notification and this frame.
        continue;
      }
      queueBackendResize(id);
    }
  }, [containerRefs, queueBackendResize, terminalInstances]);

  /** Fits the visible terminals once in the next animation frame, and those with a window of their own. */
  const scheduleFit = useCallback(() => {
    // Not with a frame, which may not come while the main window is minimized.
    if (detachedRef.current.size > 0 && windowFitTimerRef.current === null) {
      windowFitTimerRef.current = window.setTimeout(() => {
        windowFitTimerRef.current = null;
        fitTerminals(detachedRef.current.keys());
      });
    }
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      if (isVisibleRef.current) fitTerminals(transitions.visibleSessionIds(workspaceRef.current));
    });
  }, [fitTerminals, isVisibleRef]);

  const surfaceRef = useCallback((sessionId: string) => {
    const cached = surfaceCallbacksRef.current.get(sessionId);
    if (cached) return cached;
    const callback = (element: HTMLDivElement | null) => {
      const previous = containerRefs.current.get(sessionId);
      if (previous === element) return;
      if (previous) surfaceObserverRef.current?.unobserve(previous);
      if (element) {
        containerRefs.current.set(sessionId, element);
        surfaceObserverRef.current?.observe(element);
        const instance = terminalInstances.current.get(sessionId);
        if (instance) moveTerminal(instance, element);
      } else {
        containerRefs.current.delete(sessionId);
      }
    };
    surfaceCallbacksRef.current.set(sessionId, callback);
    return callback;
  }, [containerRefs, terminalInstances]);

  // Per-session bookkeeping: forget closed sessions, re-announce the size to (re)connected backends.
  useEffect(() => {
    const connected = new Map<string, boolean>();
    let hasNewConnection = false;
    for (const session of sessions) {
      connected.set(session.id, session.connected);
      if (!session.connected || previousConnectedRef.current.get(session.id) === true) continue;
      lastSentSizeRef.current.delete(session.id);
      hasNewConnection = true;
    }
    previousConnectedRef.current = connected;
    for (const id of surfaceCallbacksRef.current.keys()) {
      if (!connected.has(id)) surfaceCallbacksRef.current.delete(id);
    }
    for (const id of lastSentSizeRef.current.keys()) {
      if (!connected.has(id)) lastSentSizeRef.current.delete(id);
    }
    for (const [id, pending] of pendingResizesRef.current) {
      if (connected.has(id)) continue;
      window.clearTimeout(pending.timer);
      pendingResizesRef.current.delete(id);
    }
    if (hasNewConnection) scheduleFit();
  }, [sessions, scheduleFit]);

  /** Space along an axis after the dividers, and the minimum pane fraction of it. */
  const axisMetrics = useCallback((axis: DividerAxis, count: number) => {
    const element = viewportRef.current;
    const size = axis === 'columns' ? element?.clientWidth : element?.clientHeight;
    const available = Math.max(0, (size || 0) - (count - 1) * DIVIDER_SIZE);
    const minimum = available > 0 ? Math.min(MIN_PANE_SIZE[axis], available / count) / available : 0;
    return { available, minimum };
  }, []);

  /** Shapes the sizes for the current layout and keeps every pane at its minimum size. */
  const clampSizes = useCallback((previous: SplitSizes) => {
    const { layout } = workspaceRef.current;
    const shaped = shapeSizes(previous, layout);
    const { cols, rows } = LAYOUT_GRID[layout];
    const next = {
      cols: transitions.clampBoundaries(shaped.cols, axisMetrics('columns', cols).minimum),
      rows: transitions.clampBoundaries(shaped.rows, axisMetrics('rows', rows).minimum),
    };
    return next.cols === previous.cols && next.rows === previous.rows ? previous : next;
  }, [axisMetrics]);

  /** Moves one boundary within the range its neighbours allow. */
  const moveDivider = useCallback(({ axis, index }: DividerHandle, position: (value: number, low: number, high: number) => number) => {
    changeSizes((previous) => {
      const shaped = shapeSizes(previous, workspaceRef.current.layout);
      const key = axis === 'columns' ? 'cols' : 'rows';
      const boundaries = shaped[key];
      if (index < 0 || index >= boundaries.length) return previous;
      const { minimum } = axisMetrics(axis, boundaries.length + 1);
      const { low, high } = transitions.boundaryRange(boundaries, index, minimum);
      const value = Math.max(low, Math.min(high, position(boundaries[index], low, high)));
      if (value === boundaries[index]) return shaped;
      const next = boundaries.slice();
      next[index] = value;
      return { ...shaped, [key]: next };
    });
  }, [axisMetrics, changeSizes]);

  /** Divider drag: viewport coordinates to a clamped boundary position. */
  const dragDividerTo = useCallback((handle: DividerHandle, clientX: number, clientY: number) => {
    const rect = viewportRef.current?.getBoundingClientRect();
    const { cols, rows } = LAYOUT_GRID[workspaceRef.current.layout];
    const { available } = axisMetrics(handle.axis, handle.axis === 'columns' ? cols : rows);
    if (!rect || available <= 0) return;
    const offset = handle.axis === 'columns' ? clientX - rect.left : clientY - rect.top;
    moveDivider(handle, () => (offset - handle.index * DIVIDER_SIZE - DIVIDER_SIZE / 2) / available);
  }, [axisMetrics, moveDivider]);

  /** Divider keyboard step: Home/End jump to the bounds, arrows nudge (larger with Shift). */
  const stepDivider = useCallback((handle: DividerHandle, key: string, shiftKey: boolean) => {
    const direction = key === 'ArrowRight' || key === 'ArrowDown' ? 1 : -1;
    moveDivider(handle, (value, low, high) => key === 'Home' ? low : key === 'End' ? high : value + direction * (shiftKey ? 0.1 : 0.025));
  }, [moveDivider]);

  /** Spaces all boundaries of the divider's axis evenly again. */
  const resetDivider = useCallback(({ axis }: DividerHandle) => {
    changeSizes((previous) => {
      const { layout } = workspaceRef.current;
      const shaped = shapeSizes(previous, layout);
      const key = axis === 'columns' ? 'cols' : 'rows';
      const even = evenSizes(layout)[key];
      return even.every((value, index) => value === shaped[key][index]) ? shaped : { ...shaped, [key]: even };
    });
  }, [changeSizes]);

  useLayoutEffect(() => {
    changeSizes(clampSizes);
    scheduleFit();
  }, [workspace, sizes, isVisible, changeSizes, clampSizes, scheduleFit]);

  // Observers and listeners that trigger a fit; created and torn down as one unit.
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (!document.hidden) scheduleFit();
    };
    window.addEventListener('resize', scheduleFit);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    const root = rootContainerRef.current;
    let viewportObserver: ResizeObserver | null = null;
    let surfaceObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      if (root) {
        viewportObserver = new ResizeObserver((entries) => {
          if (!entries.some((entry) => entry.contentRect.width > 0 && entry.contentRect.height > 0)) return;
          changeSizes(clampSizes);
          scheduleFit();
        });
        viewportObserver.observe(root);
        if (viewportRef.current) viewportObserver.observe(viewportRef.current);
      }
      // A pane's own surface changes size when its header or the reconnect banner (dis)appears.
      const observer = new ResizeObserver(scheduleFit);
      containerRefs.current.forEach((element) => observer.observe(element));
      surfaceObserver = observer;
      surfaceObserverRef.current = observer;
    }

    let intersectionObserver: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== 'undefined' && root) {
      intersectionObserver = new IntersectionObserver((entries) => {
        if (entries.some((entry) => entry.isIntersecting)) scheduleFit();
      });
      intersectionObserver.observe(root);
    }

    scheduleFit();

    const pendingResizes = pendingResizesRef.current;
    return () => {
      window.removeEventListener('resize', scheduleFit);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      viewportObserver?.disconnect();
      surfaceObserver?.disconnect();
      if (surfaceObserverRef.current === surfaceObserver) surfaceObserverRef.current = null;
      intersectionObserver?.disconnect();
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      if (windowFitTimerRef.current !== null) {
        window.clearTimeout(windowFitTimerRef.current);
        windowFitTimerRef.current = null;
      }
      pendingResizes.forEach((pending) => window.clearTimeout(pending.timer));
      pendingResizes.clear();
    };
  }, [changeSizes, clampSizes, containerRefs, rootContainerRef, scheduleFit]);

  const isSplit = workspace.layout !== 'single';
  const visibleKey = transitions.visibleSessionIds(workspace).join('\n');
  const visibleIds = useMemo(() => (visibleKey ? visibleKey.split('\n') : []), [visibleKey]);

  const grid = LAYOUT_GRID[workspace.layout];
  const currentSizes = shapeSizes(sizes, workspace.layout);

  const paneStyle = (pane: Pane): CSSProperties => {
    if (!isSplit) return { inset: 0 };
    const column = track(currentSizes.cols, pane % grid.cols, grid.cols);
    const row = track(currentSizes.rows, Math.floor(pane / grid.cols), grid.rows);
    return { left: column.start, width: column.length, top: row.start, height: row.length };
  };

  // Bounds read the viewport size during render, so they follow the latest layout pass.
  const dividers: SplitDividerModel[] = [];
  for (const axis of ['columns', 'rows'] as const) {
    const boundaries = axis === 'columns' ? currentSizes.cols : currentSizes.rows;
    const count = boundaries.length + 1;
    const { minimum } = axisMetrics(axis, count);
    boundaries.forEach((value, index) => {
      const { low, high } = transitions.boundaryRange(boundaries, index, minimum);
      const offset = `calc(${value * 100}% + ${index * DIVIDER_SIZE - value * (count - 1) * DIVIDER_SIZE}px)`;
      dividers.push({ axis, index, count, value, low, high, offset });
    });
  }

  return {
    workspace,
    workspaceRef,
    isSplit,
    viewportRef,
    visibleIds,
    changeLayout,
    selectSession,
    assignSessionToPane,
    focusPane,
    swapPanes,
    showWorkspace: commit,
    scheduleFit,
    surfaceRef,
    dividers,
    dragDividerTo,
    stepDivider,
    resetDivider,
    paneStyle,
  };
}
