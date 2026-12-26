/** What a system can show behind a window. */
export interface TransparencySupport {
  /** The window can be blurred behind the app. */
  blur: boolean;
  /** Only the background can be seen through. Otherwise it is the whole window, with its text. */
  background: boolean;
}

export interface Transparency {
  /** Of the background of the app, 0 to 1. Text and dialogs stay opaque. */
  surfaceAlpha: number;
  /** Of the whole window, 0 to 1. */
  windowOpacity: number;
  effect: 'none' | 'clear' | 'blur';
}

export const OPAQUE = 100;
const MIN_OPACITY = 30;
/** Of the whole window: less is hard to read. */
const MIN_WINDOW_OPACITY = 50;

const isWholeWindow = (blur: boolean, support: TransparencySupport): boolean => !(blur && support.blur) && !support.background;

/** Lowest value of the setting, in percent. */
export const lowestOpacity = (blur: boolean, support: TransparencySupport): number =>
  isWholeWindow(blur, support) ? MIN_WINDOW_OPACITY : MIN_OPACITY;

export const sanitizeOpacity = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.round(Math.min(OPAQUE, Math.max(MIN_OPACITY, value))) : OPAQUE;

/** `opacity` in percent, as in the settings. */
export function resolveTransparency(opacity: number, blur: boolean, support: TransparencySupport): Transparency {
  const share = Math.max(lowestOpacity(blur, support), sanitizeOpacity(opacity)) / 100;
  if (share >= 1) return { surfaceAlpha: 1, windowOpacity: 1, effect: 'none' };
  if (isWholeWindow(blur, support)) return { surfaceAlpha: 1, windowOpacity: share, effect: 'none' };
  return { surfaceAlpha: share, windowOpacity: 1, effect: blur && support.blur ? 'blur' : 'clear' };
}

/** `#rrggbb` with an alpha channel, or unchanged if opaque. */
export const withAlpha = (color: string, alpha: number): string =>
  alpha >= 1 ? color : `${color.slice(0, 7)}${Math.round(alpha * 255).toString(16).padStart(2, '0')}`;
