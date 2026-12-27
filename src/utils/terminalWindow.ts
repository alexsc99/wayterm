// A terminal in a window of its own. The renderer opens it with `window.open` and goes on drawing in it, so that the
// terminal moves as it is; the main process decides which windows may be opened and what they look like.

const NAME_PREFIX = 'wayterm-terminal-';

/** Smaller ones have no room for the header. */
export const MIN_TERMINAL_WINDOW = { width: 420, height: 240 } as const;
const DEFAULT_SIZE = { width: 900, height: 560 } as const;
const MAX_SIZE = 10_000;
/** From the corner of such a window to the pointer that has dragged a tab there: in the middle of the header. */
export const GRAB_POINT = { x: 160, y: 20 } as const;

/** Name for `window.open`. `id` is of the window and not of the session, whose former window may still be closing. */
export const terminalWindowName = (id: string): string => `${NAME_PREFIX}${id}`;

/** Id of a terminal window, or null for any other window. */
export const terminalWindowId = (name: string): string | null =>
  name.startsWith(NAME_PREFIX) && name.length > NAME_PREFIX.length ? name.slice(NAME_PREFIX.length) : null;

export interface WindowPlacement {
  width: number;
  height: number;
  /** Without a place the window opens next to the main one. */
  x?: number;
  y?: number;
}

interface Rectangle { x: number; y: number; width: number; height: number }

/** For the third argument of `window.open`. */
export const windowFeatures = ({ width, height, x, y }: WindowPlacement): string =>
  Object.entries({ width, height, left: x, top: y })
    .flatMap(([name, value]) => (value === undefined ? [] : [`${name}=${Math.round(value)}`]))
    .join(',');

/** What `windowFeatures` has written, with sizes that make sense. */
export function parseWindowFeatures(features: string): WindowPlacement {
  const values = new Map(features.split(',').map((entry) => {
    const [name, value] = entry.split('=');
    return [name.trim(), value?.trim() ? Number(value) : NaN] as const;
  }));
  const read = (name: string): number | undefined => {
    const value = values.get(name);
    return value !== undefined && Number.isFinite(value) ? Math.round(value) : undefined;
  };
  const size = (name: 'width' | 'height'): number =>
    Math.min(MAX_SIZE, Math.max(MIN_TERMINAL_WINDOW[name], read(name) ?? DEFAULT_SIZE[name]));
  const [x, y] = [read('left'), read('top')];
  return { width: size('width'), height: size('height'), ...(x !== undefined && y !== undefined ? { x, y } : {}) };
}

/** Keeps the window on the screen, whose usable part is `area`. */
export function fitOnScreen({ x, y, width, height }: Rectangle, area: Rectangle): Rectangle {
  const size = { width: Math.min(width, area.width), height: Math.min(height, area.height) };
  return {
    ...size,
    x: Math.max(area.x, Math.min(x, area.x + area.width - size.width)),
    y: Math.max(area.y, Math.min(y, area.y + area.height - size.height)),
  };
}

/** Where a tab was let go: a place on the screen outside the window it comes from, or null. */
export function dropOutside(
  { screenX, screenY }: Pick<MouseEvent, 'screenX' | 'screenY'>,
  view: Pick<Window, 'screenX' | 'screenY' | 'outerWidth' | 'outerHeight'>,
): { x: number; y: number } | null {
  const isInside =
    screenX >= view.screenX && screenX <= view.screenX + view.outerWidth &&
    screenY >= view.screenY && screenY <= view.screenY + view.outerHeight;
  return isInside ? null : { x: screenX, y: screenY };
}
