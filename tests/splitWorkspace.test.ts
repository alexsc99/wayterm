import { describe, expect, it } from 'vitest';
import { LAYOUT_GRID, paneCount } from '../src/components/terminal/model';
import type { Pane, PaneSessions, SplitLayout, Workspace } from '../src/components/terminal/model';
import {
  INITIAL_WORKSPACE,
  assignSessionToPane,
  boundaryRange,
  changeLayout,
  clampBoundaries,
  evenBoundaries,
  focusPane,
  neighborPane,
  reconcileWorkspace,
  selectSession,
  swapPanes,
  visibleSessionIds,
} from '../src/components/terminal/workspace';

const split = (first: string | null, second: string | null, focused: Pane = 0, layout: SplitLayout = 'columns'): Workspace => ({
  layout,
  panes: [first, second],
  focused,
});

const multi = (layout: SplitLayout, panes: PaneSessions, focused: Pane = 0): Workspace => ({ layout, panes, focused });

const before = (ids: string[], active: string | null) => ({ ids: new Set(ids), active });

describe('reconcileWorkspace in single layout', () => {
  it('shows the active session', () => {
    const next = reconcileWorkspace(INITIAL_WORKSPACE, before([], null), ['a', 'b'], 'b');
    expect(next).toEqual({ layout: 'single', panes: ['b'], focused: 0 });
  });

  it('falls back to the first session when the active one is unknown', () => {
    expect(reconcileWorkspace(INITIAL_WORKSPACE, before([], null), ['a', 'b'], 'gone').panes).toEqual(['a']);
    expect(reconcileWorkspace(INITIAL_WORKSPACE, before([], null), ['a', 'b'], null).panes).toEqual(['a']);
  });

  it('empties the pane when no session is left', () => {
    const current: Workspace = { layout: 'single', panes: ['a'], focused: 0 };
    expect(reconcileWorkspace(current, before(['a'], 'a'), [], null)).toEqual(INITIAL_WORKSPACE);
  });

  it('returns the same reference when nothing changed', () => {
    const current: Workspace = { layout: 'single', panes: ['a'], focused: 0 };
    // A rename or connect flag produces a new sessions array with the same ids.
    expect(reconcileWorkspace(current, before(['a', 'b'], 'a'), ['a', 'b'], 'a')).toBe(current);
    // A session added in the background does not replace the shown one.
    expect(reconcileWorkspace(current, before(['a', 'b'], 'a'), ['a', 'b', 'c'], 'a')).toBe(current);
    expect(reconcileWorkspace(INITIAL_WORKSPACE, before([], null), [], null)).toBe(INITIAL_WORKSPACE);
  });
});

describe('reconcileWorkspace in split layout', () => {
  it('keeps the split and refills the pane when a visible session closes', () => {
    const current = split('a', 'b');
    const next = reconcileWorkspace(current, before(['a', 'b', 'c'], 'a'), ['b', 'c'], 'b');
    expect(next).toEqual({ layout: 'columns', panes: ['c', 'b'], focused: 1 });
  });

  it('refills with the active session when it is hidden', () => {
    const current = split('a', 'b', 1);
    const next = reconcileWorkspace(current, before(['a', 'b', 'c', 'd'], 'b'), ['a', 'c', 'd'], 'c');
    expect(next).toEqual({ layout: 'columns', panes: ['a', 'c'], focused: 1 });
  });

  it('refills with the last hidden session when the active one is already visible', () => {
    const current = split('a', 'b', 0);
    const next = reconcileWorkspace(current, before(['a', 'b', 'c', 'd'], 'a'), ['a', 'c', 'd'], 'a');
    expect(next).toEqual({ layout: 'columns', panes: ['a', 'd'], focused: 0 });
  });

  it('refills both panes when both visible sessions close', () => {
    const current = split('a', 'b', 0, 'rows');
    const next = reconcileWorkspace(current, before(['a', 'b', 'c', 'd'], 'a'), ['c', 'd'], 'c');
    expect(next).toEqual({ layout: 'rows', panes: ['c', 'd'], focused: 0 });
  });

  it('collapses to single when only one session remains', () => {
    const current = split('a', 'b', 1);
    const next = reconcileWorkspace(current, before(['a', 'b'], 'b'), ['a'], 'a');
    expect(next).toEqual({ layout: 'single', panes: ['a'], focused: 0 });
  });

  it('collapses to an empty single view when the last sessions close', () => {
    const next = reconcileWorkspace(split('a', null), before(['a'], 'a'), [], null);
    expect(next).toEqual(INITIAL_WORKSPACE);
  });

  it('keeps a split with one session and an empty pane', () => {
    const current = split('a', null);
    expect(reconcileWorkspace(current, before(['a'], 'a'), ['a'], 'a')).toBe(current);
  });

  it('places a new session into the empty pane and focuses it', () => {
    const current = split('a', null, 0);
    const next = reconcileWorkspace(current, before(['a'], 'a'), ['a', 'b'], 'b');
    expect(next).toEqual({ layout: 'columns', panes: ['a', 'b'], focused: 1 });

    const emptyFirst = reconcileWorkspace(split(null, 'a', 1), before(['a'], 'a'), ['a', 'b'], 'b');
    expect(emptyFirst).toEqual({ layout: 'columns', panes: ['b', 'a'], focused: 0 });
  });

  it('replaces the focused pane with a new session when both panes are taken', () => {
    const current = split('a', 'b', 1);
    const next = reconcileWorkspace(current, before(['a', 'b'], 'b'), ['a', 'b', 'c'], 'c');
    expect(next).toEqual({ layout: 'columns', panes: ['a', 'c'], focused: 1 });
  });

  it('prefers the active one of several new sessions, else the last one', () => {
    const current = split('a', 'b', 0);
    expect(reconcileWorkspace(current, before(['a', 'b'], 'a'), ['a', 'b', 'c', 'd'], 'c').panes).toEqual(['c', 'b']);
    expect(reconcileWorkspace(current, before(['a', 'b'], 'a'), ['a', 'b', 'c', 'd'], 'a').panes).toEqual(['d', 'b']);
  });

  it('puts a newly active hidden session into the focused pane', () => {
    const current = split('a', 'b', 1);
    const next = reconcileWorkspace(current, before(['a', 'b', 'c'], 'b'), ['a', 'b', 'c'], 'c');
    expect(next).toEqual({ layout: 'columns', panes: ['a', 'c'], focused: 1 });
  });

  it('only moves the focus when the newly active session is visible', () => {
    const current = split('a', 'b', 0);
    const next = reconcileWorkspace(current, before(['a', 'b', 'c'], 'a'), ['a', 'b', 'c'], 'b');
    expect(next).toEqual({ layout: 'columns', panes: ['a', 'b'], focused: 1 });
  });

  it('returns the same reference when neither sessions nor the active session changed', () => {
    const current = split('a', 'b', 1);
    expect(reconcileWorkspace(current, before(['a', 'b', 'c'], 'b'), ['a', 'b', 'c'], 'b')).toBe(current);
    // Closing a hidden session does not touch the panes.
    expect(reconcileWorkspace(current, before(['a', 'b', 'c'], 'b'), ['a', 'b'], 'b')).toBe(current);
  });

  it('ignores an active session that does not exist', () => {
    const current = split('a', 'b', 0);
    expect(reconcileWorkspace(current, before(['a', 'b'], 'a'), ['a', 'b'], 'gone')).toBe(current);
  });
});

describe('selectSession', () => {
  it('replaces the only pane in single layout', () => {
    const current: Workspace = { layout: 'single', panes: ['a'], focused: 0 };
    expect(selectSession(current, 'b')).toEqual({ layout: 'single', panes: ['b'], focused: 0 });
    expect(selectSession(current, 'a')).toBe(current);
  });

  it('focuses the pane that already shows the session', () => {
    const current = split('a', 'b', 0);
    expect(selectSession(current, 'b')).toEqual({ layout: 'columns', panes: ['a', 'b'], focused: 1 });
    expect(selectSession(current, 'a')).toBe(current);
  });

  it('replaces the focused pane with a hidden session', () => {
    expect(selectSession(split('a', 'b', 1), 'c')).toEqual({ layout: 'columns', panes: ['a', 'c'], focused: 1 });
    expect(selectSession(split('a', null, 1), 'c')).toEqual({ layout: 'columns', panes: ['a', 'c'], focused: 1 });
  });
});

describe('assignSessionToPane', () => {
  it('swaps both panes when the session is shown in the other pane', () => {
    const current = split('a', 'b', 0);
    expect(assignSessionToPane(current, 0, 'b')).toEqual({ layout: 'columns', panes: ['b', 'a'], focused: 0 });
    expect(assignSessionToPane(current, 1, 'a')).toEqual({ layout: 'columns', panes: ['b', 'a'], focused: 1 });
  });

  it('moves the session into an empty pane and leaves the other one empty', () => {
    expect(assignSessionToPane(split('a', null, 0), 1, 'a')).toEqual({ layout: 'columns', panes: [null, 'a'], focused: 1 });
  });

  it('sets a hidden session and focuses the pane', () => {
    expect(assignSessionToPane(split('a', 'b', 0), 1, 'c')).toEqual({ layout: 'columns', panes: ['a', 'c'], focused: 1 });
  });

  it('returns the same reference when the pane already shows the session and is focused', () => {
    const current = split('a', 'b', 1);
    expect(assignSessionToPane(current, 1, 'b')).toBe(current);
    expect(assignSessionToPane(current, 0, 'a')).toEqual({ layout: 'columns', panes: ['a', 'b'], focused: 0 });
  });

  it('always targets pane 0 in single layout', () => {
    const current: Workspace = { layout: 'single', panes: ['a'], focused: 0 };
    expect(assignSessionToPane(current, 1, 'b')).toEqual({ layout: 'single', panes: ['b'], focused: 0 });
  });
});

describe('focusPane and swapPanes', () => {
  it('focuses a pane, including an empty one', () => {
    const current = split('a', null, 0);
    expect(focusPane(current, 1)).toEqual({ layout: 'columns', panes: ['a', null], focused: 1 });
    expect(focusPane(current, 0)).toBe(current);
  });

  it('does nothing in single layout', () => {
    const current: Workspace = { layout: 'single', panes: ['a'], focused: 0 };
    expect(focusPane(current, 1)).toBe(current);
    expect(swapPanes(current)).toBe(current);
  });

  it('swaps the sessions and keeps the focus on the same session', () => {
    expect(swapPanes(split('a', 'b', 0))).toEqual({ layout: 'columns', panes: ['b', 'a'], focused: 1 });
    expect(swapPanes(split('a', null, 1, 'rows'))).toEqual({ layout: 'rows', panes: [null, 'a'], focused: 0 });
  });

  it('keeps two empty panes untouched', () => {
    const current = split(null, null, 1);
    expect(swapPanes(current)).toBe(current);
  });
});

describe('changeLayout', () => {
  it('returns the same reference for the current layout', () => {
    const current = split('a', 'b', 1, 'rows');
    expect(changeLayout(current, 'rows', ['a', 'b'])).toBe(current);
    expect(changeLayout(INITIAL_WORKSPACE, 'single', [])).toBe(INITIAL_WORKSPACE);
  });

  it('opens the split with another session in the second pane', () => {
    const current: Workspace = { layout: 'single', panes: ['a'], focused: 0 };
    expect(changeLayout(current, 'columns', ['a', 'b', 'c'])).toEqual({ layout: 'columns', panes: ['a', 'c'], focused: 0 });
    const lastShown: Workspace = { layout: 'single', panes: ['c'], focused: 0 };
    expect(changeLayout(lastShown, 'rows', ['a', 'b', 'c'])).toEqual({ layout: 'rows', panes: ['c', 'b'], focused: 0 });
  });

  it('opens the split with an empty second pane when there is no other session', () => {
    const current: Workspace = { layout: 'single', panes: ['a'], focused: 0 };
    expect(changeLayout(current, 'columns', ['a'])).toEqual({ layout: 'columns', panes: ['a', null], focused: 0 });
    expect(changeLayout(INITIAL_WORKSPACE, 'columns', [])).toEqual({ layout: 'columns', panes: [null, null], focused: 0 });
  });

  it('keeps the focused pane session when leaving the split', () => {
    expect(changeLayout(split('a', 'b', 1), 'single', ['a', 'b'])).toEqual({ layout: 'single', panes: ['b'], focused: 0 });
    expect(changeLayout(split('a', 'b', 0), 'single', ['a', 'b'])).toEqual({ layout: 'single', panes: ['a'], focused: 0 });
  });

  it('keeps the other session when the focused pane is empty', () => {
    expect(changeLayout(split('a', null, 1), 'single', ['a'])).toEqual({ layout: 'single', panes: ['a'], focused: 0 });
  });

  it('only changes the orientation between columns and rows', () => {
    expect(changeLayout(split('a', 'b', 1, 'columns'), 'rows', ['a', 'b'])).toEqual({ layout: 'rows', panes: ['a', 'b'], focused: 1 });
  });
});

describe('visibleSessionIds', () => {
  it('lists pane 0 in single layout and both panes in a split', () => {
    // Defensive: only the first entry counts in single layout.
    expect(visibleSessionIds({ layout: 'single', panes: ['a', 'b'], focused: 0 })).toEqual(['a']);
    expect(visibleSessionIds({ layout: 'single', panes: ['a'], focused: 0 })).toEqual(['a']);
    expect(visibleSessionIds(INITIAL_WORKSPACE)).toEqual([]);
    expect(visibleSessionIds(split('a', 'b'))).toEqual(['a', 'b']);
    expect(visibleSessionIds(split(null, 'b'))).toEqual(['b']);
  });
});

describe('invariants', () => {
  it('never shows a session in two panes and only shows existing sessions', () => {
    // Deterministic pseudo-random walk over all operations.
    let seed = 20240607;
    const random = (bound: number) => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed % bound;
    };
    const layouts: SplitLayout[] = ['single', 'columns', 'rows', 'columns3', 'grid'];
    let sessions = ['s0', 's1'];
    let active: string | null = 's0';
    let counter = 2;
    let workspace = reconcileWorkspace(INITIAL_WORKSPACE, before([], null), sessions, active);

    for (let step = 0; step < 4000; step += 1) {
      const previous = before(sessions, active);
      const pick = () => sessions[random(sessions.length)];
      switch (random(8)) {
        case 0:
          if (sessions.length < 7) {
            sessions = [...sessions, `s${counter}`];
            active = `s${counter}`;
            counter += 1;
          }
          break;
        case 1:
          if (sessions.length > 0) {
            const closed = pick();
            sessions = sessions.filter((id) => id !== closed);
            if (active === closed) active = sessions.length > 0 ? pick() : null;
          }
          break;
        case 2:
          if (sessions.length > 0) active = pick();
          break;
        case 3:
          if (sessions.length > 0) workspace = selectSession(workspace, pick());
          break;
        case 4:
          if (sessions.length > 0) workspace = assignSessionToPane(workspace, random(4), pick());
          break;
        case 5:
          workspace = focusPane(workspace, random(4));
          break;
        case 6:
          workspace = swapPanes(workspace);
          break;
        default:
          workspace = changeLayout(workspace, layouts[random(layouts.length)], sessions);
      }
      workspace = reconcileWorkspace(workspace, previous, sessions, active);
      // The hook reports the focused session back as the active one.
      active = workspace.panes[workspace.focused] ?? active;

      const shown = workspace.panes.filter((id) => id !== null);
      expect(new Set(shown).size).toBe(shown.length);
      expect(workspace.panes).toHaveLength(paneCount(workspace.layout));
      expect(workspace.focused).toBeGreaterThanOrEqual(0);
      expect(workspace.focused).toBeLessThan(workspace.panes.length);
      for (const id of visibleSessionIds(workspace)) expect(sessions).toContain(id);
      if (workspace.layout === 'single') {
        expect(workspace.focused).toBe(0);
        expect(workspace.panes[0] === null).toBe(sessions.length === 0);
      }
      // Reconciling a settled state again is a no-op.
      expect(reconcileWorkspace(workspace, before(sessions, active), sessions, active)).toBe(workspace);
    }
  });
});

describe('layout geometry', () => {
  it('defines the pane count of every layout', () => {
    expect(paneCount('single')).toBe(1);
    expect(paneCount('columns')).toBe(2);
    expect(paneCount('rows')).toBe(2);
    expect(paneCount('columns3')).toBe(3);
    expect(paneCount('grid')).toBe(4);
    expect(LAYOUT_GRID.grid).toEqual({ cols: 2, rows: 2 });
    expect(INITIAL_WORKSPACE.panes).toHaveLength(1);
  });
});

describe('reconcileWorkspace with more than two panes', () => {
  it('refills a closed pane from the hidden sessions', () => {
    const current = multi('grid', ['a', 'b', 'c', 'd'], 2);
    const next = reconcileWorkspace(current, before(['a', 'b', 'c', 'd', 'e', 'f'], 'c'), ['a', 'b', 'd', 'e', 'f'], 'a');
    expect(next).toEqual({ layout: 'grid', panes: ['a', 'b', 'f', 'd'], focused: 0 });

    const activeHidden = reconcileWorkspace(multi('columns3', ['a', 'b', 'c'], 1), before(['a', 'b', 'c', 'd', 'e'], 'b'), ['a', 'c', 'd', 'e'], 'd');
    expect(activeHidden).toEqual({ layout: 'columns3', panes: ['a', 'd', 'c'], focused: 1 });
  });

  it('leaves panes empty when no hidden session is left, and collapses only at one session', () => {
    const current = multi('grid', ['a', 'b', 'c', 'd'], 3);
    const next = reconcileWorkspace(current, before(['a', 'b', 'c', 'd'], 'd'), ['a', 'b'], 'b');
    expect(next).toEqual({ layout: 'grid', panes: ['a', 'b', null, null], focused: 1 });
    expect(reconcileWorkspace(next, before(['a', 'b'], 'b'), ['a'], 'a')).toEqual({ layout: 'single', panes: ['a'], focused: 0 });
  });

  it('places a new session into the empty pane it was opened from', () => {
    const current: Workspace = { layout: 'grid', panes: ['a', null, null, null], focused: 3 };
    const next = reconcileWorkspace(current, before(['a'], 'a'), ['a', 'b'], 'b');
    expect(next).toEqual({ layout: 'grid', panes: ['a', null, null, 'b'], focused: 3 });
  });

  it('places a new session into the first empty pane', () => {
    const current = multi('grid', ['a', null, 'b', null], 2);
    const next = reconcileWorkspace(current, before(['a', 'b'], 'b'), ['a', 'b', 'c'], 'c');
    expect(next).toEqual({ layout: 'grid', panes: ['a', 'c', 'b', null], focused: 1 });
    const again = reconcileWorkspace(next, before(['a', 'b', 'c'], 'c'), ['a', 'b', 'c', 'd'], 'd');
    expect(again).toEqual({ layout: 'grid', panes: ['a', 'c', 'b', 'd'], focused: 3 });
  });

  it('replaces the focused pane when every pane is taken', () => {
    const current = multi('columns3', ['a', 'b', 'c'], 1);
    expect(reconcileWorkspace(current, before(['a', 'b', 'c'], 'b'), ['a', 'b', 'c', 'd'], 'd')).toEqual({ layout: 'columns3', panes: ['a', 'd', 'c'], focused: 1 });
  });

  it('focuses the pane showing a newly active session, else puts it into the focused pane', () => {
    const current = multi('grid', ['a', 'b', 'c', 'd'], 0);
    expect(reconcileWorkspace(current, before(['a', 'b', 'c', 'd', 'e'], 'a'), ['a', 'b', 'c', 'd', 'e'], 'c').focused).toBe(2);
    expect(reconcileWorkspace(current, before(['a', 'b', 'c', 'd', 'e'], 'a'), ['a', 'b', 'c', 'd', 'e'], 'e').panes).toEqual(['e', 'b', 'c', 'd']);
  });

  it('returns the same reference when nothing changed', () => {
    const current = multi('grid', ['a', null, 'c', 'b'], 1);
    expect(reconcileWorkspace(current, before(['a', 'b', 'c', 'x'], 'b'), ['a', 'b', 'c', 'x'], 'b')).toBe(current);
    // Closing a hidden session does not touch the panes.
    expect(reconcileWorkspace(current, before(['a', 'b', 'c', 'x'], 'b'), ['a', 'b', 'c'], 'b')).toBe(current);
  });
});

describe('transitions with more than two panes', () => {
  it('swaps with the displaced session when assigning a session shown elsewhere', () => {
    const current = multi('grid', ['a', 'b', 'c', 'd'], 0);
    expect(assignSessionToPane(current, 3, 'a')).toEqual({ layout: 'grid', panes: ['d', 'b', 'c', 'a'], focused: 3 });
    expect(assignSessionToPane(current, 1, 'e')).toEqual({ layout: 'grid', panes: ['a', 'e', 'c', 'd'], focused: 1 });
    expect(assignSessionToPane(current, 0, 'a')).toBe(current);
    expect(assignSessionToPane(current, 4, 'a')).toBe(current);
  });

  it('selects by focusing the showing pane or replacing the focused one', () => {
    const current = multi('columns3', ['a', 'b', null], 2);
    expect(selectSession(current, 'b')).toEqual({ layout: 'columns3', panes: ['a', 'b', null], focused: 1 });
    expect(selectSession(current, 'c')).toEqual({ layout: 'columns3', panes: ['a', 'b', 'c'], focused: 2 });
  });

  it('focuses any pane including empty ones, ignoring out-of-range panes', () => {
    const current = multi('grid', ['a', null, null, null], 0);
    expect(focusPane(current, 3)).toEqual({ layout: 'grid', panes: ['a', null, null, null], focused: 3 });
    expect(focusPane(current, 4)).toBe(current);
    expect(focusPane(current, -1)).toBe(current);
  });

  it('does not swap in layouts with more than two panes', () => {
    const current = multi('grid', ['a', 'b', 'c', 'd'], 1);
    expect(swapPanes(current)).toBe(current);
    const three = multi('columns3', ['a', 'b', 'c']);
    expect(swapPanes(three)).toBe(three);
  });
});

describe('changeLayout with more than two panes', () => {
  it('grows by filling new panes with hidden sessions, most recent first', () => {
    const single: Workspace = { layout: 'single', panes: ['b'], focused: 0 };
    expect(changeLayout(single, 'grid', ['a', 'b', 'c', 'd'])).toEqual({ layout: 'grid', panes: ['b', 'd', 'c', 'a'], focused: 0 });
    expect(changeLayout(single, 'columns3', ['a', 'b'])).toEqual({ layout: 'columns3', panes: ['b', 'a', null], focused: 0 });
    expect(changeLayout(split('a', 'c', 1), 'grid', ['a', 'b', 'c', 'd'])).toEqual({ layout: 'grid', panes: ['a', 'c', 'd', 'b'], focused: 1 });
    expect(changeLayout(split('a', null, 1, 'rows'), 'columns3', ['a', 'b'])).toEqual({ layout: 'columns3', panes: ['a', null, 'b'], focused: 1 });
  });

  it('keeps panes in order between layouts of equal size', () => {
    expect(changeLayout(split('a', 'b', 1, 'rows'), 'columns', ['a', 'b'])).toEqual({ layout: 'columns', panes: ['a', 'b'], focused: 1 });
  });

  it('shrinks keeping the focused session visible and focused', () => {
    const current = multi('grid', ['a', 'b', 'c', 'd'], 3);
    expect(changeLayout(current, 'columns', ['a', 'b', 'c', 'd'])).toEqual({ layout: 'columns', panes: ['a', 'd'], focused: 1 });
    expect(changeLayout(current, 'columns3', ['a', 'b', 'c', 'd'])).toEqual({ layout: 'columns3', panes: ['a', 'b', 'd'], focused: 2 });
    expect(changeLayout(multi('grid', ['a', 'b', 'c', 'd'], 1), 'rows', ['a', 'b', 'c', 'd'])).toEqual({ layout: 'rows', panes: ['a', 'b'], focused: 1 });
    expect(changeLayout(current, 'single', ['a', 'b', 'c', 'd'])).toEqual({ layout: 'single', panes: ['d'], focused: 0 });
  });

  it('moves dropped sessions into empty kept panes when shrinking', () => {
    expect(changeLayout(multi('grid', [null, null, 'c', 'd'], 0), 'columns', ['c', 'd'])).toEqual({ layout: 'columns', panes: ['c', 'd'], focused: 0 });
    expect(changeLayout(multi('grid', ['a', null, 'c', 'd'], 3), 'columns', ['a', 'c', 'd'])).toEqual({ layout: 'columns', panes: ['a', 'd'], focused: 1 });
    expect(changeLayout(multi('grid', ['a', 'b', null, null], 3), 'columns', ['a', 'b'])).toEqual({ layout: 'columns', panes: ['a', 'b'], focused: 1 });
  });

  it('shows the first remaining session when the focused pane is empty on leaving the split', () => {
    expect(changeLayout(multi('grid', [null, 'b', 'c', null], 3), 'single', ['b', 'c'])).toEqual({ layout: 'single', panes: ['b'], focused: 0 });
  });
});

describe('neighborPane', () => {
  it('follows the grid geometry and stops at the edges', () => {
    const grid = multi('grid', ['a', 'b', 'c', 'd']);
    expect(neighborPane(grid, 0, 'right')).toBe(1);
    expect(neighborPane(grid, 0, 'down')).toBe(2);
    expect(neighborPane(grid, 3, 'left')).toBe(2);
    expect(neighborPane(grid, 3, 'up')).toBe(1);
    expect(neighborPane(grid, 0, 'left')).toBeNull();
    expect(neighborPane(grid, 1, 'up')).toBeNull();
    expect(neighborPane(grid, 2, 'down')).toBeNull();
  });

  it('handles single-row, single-column and single layouts', () => {
    const three = multi('columns3', ['a', 'b', 'c']);
    expect(neighborPane(three, 1, 'right')).toBe(2);
    expect(neighborPane(three, 1, 'left')).toBe(0);
    expect(neighborPane(three, 1, 'down')).toBeNull();
    const rows = split('a', 'b', 0, 'rows');
    expect(neighborPane(rows, 0, 'down')).toBe(1);
    expect(neighborPane(rows, 0, 'right')).toBeNull();
    expect(neighborPane(INITIAL_WORKSPACE, 0, 'right')).toBeNull();
    expect(neighborPane(three, 5, 'left')).toBeNull();
  });
});

describe('divider boundaries', () => {
  it('spaces boundaries evenly', () => {
    expect(evenBoundaries(1)).toEqual([]);
    expect(evenBoundaries(2)).toEqual([0.5]);
    expect(evenBoundaries(3)).toEqual([1 / 3, 2 / 3]);
  });

  it('limits a boundary to its neighbours minus the minimum pane size', () => {
    expect(boundaryRange([0.5], 0, 0.2)).toEqual({ low: 0.2, high: 0.8 });
    const range = boundaryRange([0.3, 0.6], 1, 0.1);
    expect(range.low).toBeCloseTo(0.4);
    expect(range.high).toBeCloseTo(0.9);
  });

  it('pushes boundaries apart and returns the same array when valid', () => {
    const valid = [0.3, 0.6];
    expect(clampBoundaries(valid, 0.2)).toBe(valid);
    const clamped = clampBoundaries([0.05, 0.1], 0.2);
    expect(clamped[0]).toBeCloseTo(0.2);
    expect(clamped[1]).toBeCloseTo(0.4);
    const high = clampBoundaries([0.9, 0.95], 0.25);
    expect(high[0]).toBeCloseTo(0.5);
    expect(high[1]).toBeCloseTo(0.75);
  });
});
