import { describe, expect, it } from 'vitest';
import {
  activeOnly,
  clearSelected,
  extendTo,
  type FileSelection,
  keepExisting,
  NO_SELECTION,
  rowForKey,
  selectAll,
  selectOnly,
  toggleSelected,
} from '../src/utils/fileSelection';

const order = ['a', 'b', 'c', 'd', 'e'];
const selected = (selection: FileSelection) => [...selection.selected].sort().join('');

describe('selection with the mouse', () => {
  it('selects one entry and drops the others', () => {
    const selection = selectOnly('b');
    expect(selection).toEqual({ selected: new Set(['b']), active: 'b', anchor: 'b' });
    expect(selected(selectOnly('c'))).toBe('c');
  });

  it('adds and removes single entries', () => {
    const two = toggleSelected(selectOnly('b'), 'd');
    expect(selected(two)).toBe('bd');
    expect(two.active).toBe('d');
    const one = toggleSelected(two, 'b');
    expect(selected(one)).toBe('d');
    expect(one.anchor).toBe('b');
    // The former state is not touched
    expect(selected(two)).toBe('bd');
  });

  it('selects ranges in both directions from the same start', () => {
    const down = extendTo(selectOnly('c'), order, 'e');
    expect(selected(down)).toBe('cde');
    expect(down.active).toBe('e');
    const up = extendTo(down, order, 'a');
    expect(selected(up)).toBe('abc');
    expect(up.anchor).toBe('c');
  });

  it('follows the order on the screen', () => {
    expect(selected(extendTo(selectOnly('a'), ['a', 'e', 'c', 'b', 'd'], 'c'))).toBe('ace');
  });

  it('keeps the others if asked to', () => {
    const start = toggleSelected(selectOnly('a'), 'c');
    expect(selected(extendTo(start, order, 'd', true))).toBe('acd');
    expect(selected(extendTo(start, order, 'd'))).toBe('cd');
  });

  it('starts anew if the start is not shown', () => {
    expect(selected(extendTo(NO_SELECTION, order, 'c'))).toBe('c');
    expect(selected(extendTo(selectOnly('x'), order, 'c'))).toBe('c');
    // The keyboard is on an entry that is shown
    expect(selected(extendTo({ selected: new Set(), active: 'b', anchor: 'x' }, order, 'd'))).toBe('bcd');
  });
});

describe('selectAll and clearSelected', () => {
  it('selects what the list shows', () => {
    const all = selectAll(selectOnly('c'), order);
    expect(selected(all)).toBe('abcde');
    expect(all.active).toBe('c');
    // Filtered: what is hidden is not selected any more
    const filtered = selectAll(selectOnly('c'), ['a', 'b']);
    expect(selected(filtered)).toBe('ab');
    expect(filtered.active).toBe('a');
    expect(selectAll(NO_SELECTION, [])).toEqual(NO_SELECTION);
  });

  it('clears without losing the place', () => {
    expect(clearSelected(selectAll(selectOnly('c'), order))).toEqual(activeOnly('c'));
  });
});

describe('keepExisting', () => {
  it('returns the same selection if nothing is gone', () => {
    const selection = extendTo(selectOnly('b'), order, 'd');
    expect(keepExisting(selection, order, [...order, 'f'])).toBe(selection);
    expect(keepExisting(NO_SELECTION, order, [])).toBe(NO_SELECTION);
  });

  it('forgets entries that are gone and goes on with the next one', () => {
    const selection = extendTo(selectOnly('b'), order, 'd');
    const left = keepExisting(selection, order, ['a', 'b', 'e']);
    expect(selected(left)).toBe('b');
    expect(left).toMatchObject({ active: 'e', anchor: 'b' });
    const none = keepExisting(selection, order, ['a', 'e']);
    expect(none).toEqual({ selected: new Set(), active: 'e', anchor: 'e' });
  });

  it('takes the one before if it was the last, and none in an empty list', () => {
    expect(keepExisting(selectOnly('e'), order, ['a', 'b', 'c'])).toEqual(activeOnly('c'));
    expect(keepExisting(selectOnly('e'), order, [])).toEqual(NO_SELECTION);
  });

  it('copes with an entry the list did not show', () => {
    expect(keepExisting(selectOnly('x'), order, order)).toEqual(activeOnly('a'));
  });
});

describe('rowForKey', () => {
  it('moves by one and stops at the ends', () => {
    expect(rowForKey('ArrowDown', 1, 5, 3)).toBe(2);
    expect(rowForKey('ArrowDown', 4, 5, 3)).toBe(4);
    expect(rowForKey('ArrowUp', 1, 5, 3)).toBe(0);
    expect(rowForKey('ArrowUp', 0, 5, 3)).toBe(0);
  });

  it('starts at the near end if there is no place yet', () => {
    expect(rowForKey('ArrowDown', -1, 5, 3)).toBe(0);
    expect(rowForKey('ArrowUp', -1, 5, 3)).toBe(4);
    expect(rowForKey('PageDown', -1, 5, 3)).toBe(3);
    expect(rowForKey('PageUp', -1, 5, 3)).toBe(0);
  });

  it('knows pages and both ends', () => {
    expect(rowForKey('PageDown', 1, 50, 10)).toBe(11);
    expect(rowForKey('PageDown', 45, 50, 10)).toBe(49);
    expect(rowForKey('PageUp', 11, 50, 10)).toBe(1);
    expect(rowForKey('PageDown', 1, 50, 0)).toBe(2);
    expect(rowForKey('Home', 30, 50, 10)).toBe(0);
    expect(rowForKey('End', 30, 50, 10)).toBe(49);
  });

  it('leaves other keys and empty lists alone', () => {
    expect(rowForKey('Enter', 1, 5, 3)).toBeNull();
    expect(rowForKey('ArrowDown', -1, 0, 3)).toBeNull();
  });
});
