import { LAYOUT_GRID, paneCount } from './model';
import type { Pane, PaneSessions, SplitLayout, Workspace } from './model';

/**
 * Pure state transitions of the split workspace. Every function returns the
 * SAME object when nothing changes, and a session id never occupies two panes.
 * Invariant: `panes.length === paneCount(layout)`; pane indices are row-major.
 */

export const INITIAL_WORKSPACE: Workspace = { layout: 'single', panes: [null], focused: 0 };

export type PaneDirection = 'left' | 'right' | 'up' | 'down';

const isPaneOf = (workspace: Workspace, pane: Pane) => Number.isInteger(pane) && pane >= 0 && pane < workspace.panes.length;

/** Returns `current` unless layout, panes or focus actually differ. */
function update(current: Workspace, layout: SplitLayout, panes: PaneSessions, focused: Pane): Workspace {
  if (
    current.layout === layout &&
    current.focused === focused &&
    current.panes.length === panes.length &&
    current.panes.every((id, index) => id === panes[index])
  ) return current;
  return { layout, panes, focused };
}

function withPane(panes: PaneSessions, pane: Pane, id: string | null): PaneSessions {
  const next = panes.slice();
  next[pane] = id;
  return next;
}

/** Session for a pane that lost its own: the active one if hidden, else the last hidden one. */
function pickHiddenSession(panes: PaneSessions, sessionIds: readonly string[], active: string | null): string | null {
  if (active !== null && !panes.includes(active)) return active;
  for (let index = sessionIds.length - 1; index >= 0; index -= 1) {
    if (!panes.includes(sessionIds[index])) return sessionIds[index];
  }
  return null;
}

/** Aligns the workspace with the session list and the app-level active session. */
export function reconcileWorkspace(
  current: Workspace,
  previous: { ids: ReadonlySet<string>; active: string | null },
  sessionIds: readonly string[],
  active: string | null,
): Workspace {
  const known = new Set(sessionIds);
  const validActive = active !== null && known.has(active) ? active : null;

  if (current.layout === 'single') {
    return update(current, 'single', [validActive ?? sessionIds[0] ?? null], 0);
  }

  let panes = current.panes;
  let focused = current.focused;

  // (1) Closed sessions: refill their panes, or leave the split when nothing is left to compare.
  const isGone = (id: string | null) => id !== null && !known.has(id);
  if (panes.some(isGone)) {
    if (sessionIds.length <= 1) return update(current, 'single', [sessionIds[0] ?? null], 0);
    const refilled = panes.map((id) => (isGone(id) ? null : id));
    panes.forEach((id, pane) => {
      if (isGone(id)) refilled[pane] = pickHiddenSession(refilled, sessionIds, validActive);
    });
    panes = refilled;
  }

  const added = sessionIds.filter((id) => !previous.ids.has(id));
  if (added.length > 0) {
    // (2) New session: into the focused pane if that is empty, else into the first empty one before replacing anything.
    const selected = validActive !== null && added.includes(validActive) ? validActive : added[added.length - 1];
    const shownIn = panes.indexOf(selected);
    if (shownIn >= 0) {
      focused = shownIn;
    } else {
      const empty = panes[focused] === null ? focused : panes.indexOf(null);
      if (empty >= 0) focused = empty;
      panes = withPane(panes, focused, selected);
    }
  } else if (validActive !== null && validActive !== previous.active) {
    // (3) Active session changed elsewhere (command palette, keyboard, close).
    const shownIn = panes.indexOf(validActive);
    if (shownIn >= 0) focused = shownIn;
    else panes = withPane(panes, focused, validActive);
  }

  return update(current, current.layout, panes, focused);
}

/** Tab click: show the session, preferring the pane that already displays it. */
export function selectSession(current: Workspace, id: string): Workspace {
  if (current.layout === 'single') return update(current, 'single', [id], 0);
  const shownIn = current.panes.indexOf(id);
  if (shownIn >= 0) return focusPane(current, shownIn);
  return update(current, current.layout, withPane(current.panes, current.focused, id), current.focused);
}

/** Pane chooser: put the session into exactly this pane; a session shown in another pane swaps with the displaced one. */
export function assignSessionToPane(current: Workspace, pane: Pane, id: string): Workspace {
  if (current.layout === 'single') return update(current, 'single', [id], 0);
  if (!isPaneOf(current, pane)) return current;
  const panes = withPane(current.panes, pane, id);
  const shownIn = current.panes.indexOf(id);
  if (shownIn >= 0 && shownIn !== pane) panes[shownIn] = current.panes[pane];
  return update(current, current.layout, panes, pane);
}

/** Moves the focus; an empty pane may be focused so the next session lands there. */
export function focusPane(current: Workspace, pane: Pane): Workspace {
  if (current.layout === 'single' || !isPaneOf(current, pane)) return current;
  return update(current, current.layout, current.panes, pane);
}

/** Exchanges both panes of a two-pane layout; the focus stays with the session that had it. */
export function swapPanes(current: Workspace): Workspace {
  if (paneCount(current.layout) !== 2 || current.panes[0] === current.panes[1]) return current;
  return update(current, current.layout, [current.panes[1], current.panes[0]], current.focused === 0 ? 1 : 0);
}

export function changeLayout(current: Workspace, layout: SplitLayout, sessionIds: readonly string[]): Workspace {
  if (layout === current.layout) return current;
  const { panes, focused } = current;
  const focusedId = panes[focused] ?? null;
  if (layout === 'single') {
    return update(current, 'single', [focusedId ?? panes.find((id) => id !== null) ?? null], 0);
  }

  const count = paneCount(layout);
  if (count >= panes.length) {
    // Grow: existing panes keep their place, new slots get not-yet-shown sessions, most recent first.
    const next: PaneSessions = [...panes];
    let candidate = sessionIds.length - 1;
    while (next.length < count) {
      while (candidate >= 0 && next.includes(sessionIds[candidate])) candidate -= 1;
      next.push(candidate >= 0 ? sessionIds[candidate] : null);
      candidate -= 1;
    }
    return update(current, layout, next, focused);
  }

  // Shrink: dropped sessions move into empty kept panes in order; the focused session always stays visible.
  const next = panes.slice(0, count);
  const empties = next.flatMap((id, pane) => (id === null ? [pane] : []));
  const overflow = panes.slice(count).filter((id): id is string => id !== null);
  const moved = overflow.slice(0, empties.length);
  if (focusedId !== null && focused >= count && !moved.includes(focusedId)) {
    if (moved.length > 0) moved[moved.length - 1] = focusedId;
    else next[count - 1] = focusedId;
  }
  moved.forEach((id, index) => {
    next[empties[index]] = id;
  });
  return update(current, layout, next, focusedId !== null ? next.indexOf(focusedId) : Math.min(focused, count - 1));
}

/** Geometric neighbour of a pane in the layout grid, or null at the edge. */
export function neighborPane(workspace: Workspace, pane: Pane, direction: PaneDirection): Pane | null {
  if (!isPaneOf(workspace, pane)) return null;
  const { cols, rows } = LAYOUT_GRID[workspace.layout];
  let col = pane % cols;
  let row = Math.floor(pane / cols);
  if (direction === 'left') col -= 1;
  else if (direction === 'right') col += 1;
  else if (direction === 'up') row -= 1;
  else row += 1;
  if (col < 0 || col >= cols || row < 0 || row >= rows) return null;
  return row * cols + col;
}

/** Sessions that are on screen, in pane order. */
export function visibleSessionIds(workspace: Workspace): string[] {
  return workspace.panes.slice(0, paneCount(workspace.layout)).filter((id): id is string => id !== null);
}

/**
 * Divider geometry along one axis: `count - 1` ascending boundaries as fractions (0..1) of the
 * space left after the dividers. `minimum` is the smallest pane fraction, at most `1 / count`.
 */
export function evenBoundaries(count: number): number[] {
  return Array.from({ length: Math.max(0, count - 1) }, (_, index) => (index + 1) / count);
}

/** Allowed range of one boundary given its neighbours. */
export function boundaryRange(boundaries: readonly number[], index: number, minimum: number): { low: number; high: number } {
  const low = (index === 0 ? 0 : boundaries[index - 1]) + minimum;
  const high = (index === boundaries.length - 1 ? 1 : boundaries[index + 1]) - minimum;
  return { low, high: Math.max(low, high) };
}

/** Pushes boundaries apart so every pane keeps `minimum`; returns the same array when already valid. */
export function clampBoundaries(boundaries: number[], minimum: number): number[] {
  const next = boundaries.slice();
  for (let index = 0; index < next.length; index += 1) {
    next[index] = Math.max(next[index], (index === 0 ? 0 : next[index - 1]) + minimum);
  }
  for (let index = next.length - 1; index >= 0; index -= 1) {
    next[index] = Math.min(next[index], (index === next.length - 1 ? 1 : next[index + 1]) - minimum);
  }
  return next.every((value, index) => value === boundaries[index]) ? boundaries : next;
}
