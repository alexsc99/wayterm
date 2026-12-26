/**
 * Selection in a file list by the paths of the entries, so that it outlasts another order. What a filter
 * hides stays selected here, but whoever acts on the selection only takes what the list shows.
 */
export interface FileSelection {
  readonly selected: ReadonlySet<string>;
  /** Entry the keyboard is at. */
  readonly active: string | null;
  /** Where a range starts. */
  readonly anchor: string | null;
}

export const NO_SELECTION: FileSelection = { selected: new Set(), active: null, anchor: null };

/** The keyboard is there, but nothing is selected. */
export const activeOnly = (path: string | null): FileSelection => ({ selected: new Set(), active: path, anchor: path });

export const selectOnly = (path: string): FileSelection => ({ selected: new Set([path]), active: path, anchor: path });

export function toggleSelected({ selected }: FileSelection, path: string): FileSelection {
  const next = new Set(selected);
  if (!next.delete(path)) next.add(path);
  return { selected: next, active: path, anchor: path };
}

/** Selects everything from the start of the range to `path`; `order` are the shown entries. */
export function extendTo(selection: FileSelection, order: readonly string[], path: string, keepOthers = false): FileSelection {
  const start = [selection.anchor, selection.active].find((candidate) => candidate !== null && order.includes(candidate)) ?? path;
  const [from, to] = [order.indexOf(start), order.indexOf(path)].sort((a, b) => a - b);
  const range = order.slice(from, to + 1);
  return { selected: new Set(keepOthers ? [...selection.selected, ...range] : range), active: path, anchor: start };
}

export function selectAll({ active }: FileSelection, order: readonly string[]): FileSelection {
  const next = active !== null && order.includes(active) ? active : order[0] ?? null;
  return { selected: new Set(order), active: next, anchor: next };
}

/** Nothing is selected any more, but the keyboard goes on from where it was. */
export const clearSelected = ({ active }: FileSelection): FileSelection => activeOnly(active);

/**
 * After a list was loaded again: entries that are gone are not selected any more. The keyboard goes to the
 * next one that is left in the order the list had before.
 */
export function keepExisting(selection: FileSelection, formerOrder: readonly string[], paths: Iterable<string>): FileSelection {
  const existing = new Set(paths);
  const { selected, active, anchor } = selection;
  const isGone = (path: string | null) => path !== null && !existing.has(path);
  if (!isGone(active) && !isGone(anchor) && ![...selected].some(isGone)) return selection;
  let next = active;
  if (active !== null && isGone(active)) {
    const index = formerOrder.indexOf(active);
    const candidates = [...formerOrder.slice(index + 1), ...formerOrder.slice(0, Math.max(index, 0)).reverse()];
    next = candidates.find((path) => existing.has(path)) ?? null;
  }
  return {
    selected: new Set([...selected].filter((path) => existing.has(path))),
    active: next,
    anchor: isGone(anchor) ? next : anchor,
  };
}

/** Row a key leads to from `index` (-1: none yet); null for all other keys and in an empty list. */
export function rowForKey(key: string, index: number, count: number, pageSize: number): number | null {
  if (count === 0) return null;
  const last = count - 1;
  const page = Math.max(1, pageSize);
  switch (key) {
    case 'ArrowDown':
      return Math.min(index + 1, last);
    case 'ArrowUp':
      return index < 0 ? last : Math.max(index - 1, 0);
    case 'PageDown':
      return Math.min(Math.max(index, 0) + page, last);
    case 'PageUp':
      return Math.max(index - page, 0);
    case 'Home':
      return 0;
    case 'End':
      return last;
    default:
      return null;
  }
}
