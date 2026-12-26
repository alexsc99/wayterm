import type { BrowserWindow } from 'electron';
import type { WindowAppearance } from '../src/types';

const TRANSPARENT = '#00000000';

const isColor = (value: unknown): value is string => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);

/** What the renderer sent, or null if it is not usable. */
export function parseWindowAppearance(raw: unknown): WindowAppearance | null {
  const { mode, backgroundColor, headerColor, symbolColor, effect, opacity } = (raw ?? {}) as Record<string, unknown>;
  if (mode !== 'dark' && mode !== 'light') return null;
  if (!isColor(backgroundColor) || !isColor(headerColor) || !isColor(symbolColor)) return null;
  return {
    mode,
    backgroundColor,
    headerColor,
    symbolColor,
    effect: effect === 'clear' || effect === 'blur' ? effect : 'none',
    opacity: typeof opacity === 'number' && opacity >= 0.5 && opacity <= 1 ? opacity : 1,
  };
}

type AppearanceWindow = Pick<
  BrowserWindow,
  'setBackgroundColor' | 'setOpacity' | 'setVibrancy' | 'setBackgroundMaterial' | 'setTitleBarOverlay' | 'invalidateShadow'
>;

/** Windows that have been blurred. The others never get to know the setting. */
const blurredWindows = new WeakSet<object>();

/** Background, transparency and window buttons. `headerHeight`: of the header, in which Windows draws the buttons. */
export function applyWindowAppearance(
  target: AppearanceWindow,
  { backgroundColor, headerColor, symbolColor, effect, opacity }: WindowAppearance,
  isWindows: boolean,
  headerHeight: number,
): void {
  const isSeeThrough = effect !== 'none';
  if (isWindows && (effect === 'blur' || blurredWindows.has(target))) {
    blurredWindows.add(target);
    // Before the colour, which Electron replaces with white here.
    target.setBackgroundMaterial(effect === 'blur' ? 'acrylic' : 'none');
  }
  target.setBackgroundColor(isSeeThrough ? TRANSPARENT : backgroundColor);
  target.setOpacity(opacity);
  if (isWindows) {
    target.setTitleBarOverlay({ color: isSeeThrough ? TRANSPARENT : headerColor, symbolColor, height: headerHeight - 1 });
  } else {
    target.setVibrancy(effect === 'blur' ? 'under-window' : null);
    target.invalidateShadow();
  }
}
