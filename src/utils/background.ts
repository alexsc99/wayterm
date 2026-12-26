import type { ITerminalOptions } from '@xterm/xterm';
import { contrastRatio, getAppTheme, SHADES, type AppTheme, type ColorScale, type Shade } from './appThemes';
import { TERMINAL_COLOR_KEYS, toXtermTheme, type TerminalColors } from './terminalThemes';
import { withAlpha } from './transparency';

/** Ready-made colours for the background, besides the one of the theme. */
export const BACKGROUND_COLORS: readonly { label: string; color: string }[] = [
  { label: 'Schwarz', color: '#000000' },
  { label: 'Graphit', color: '#1c1c1e' },
  { label: 'Nachtblau', color: '#0a1628' },
  { label: 'Waldgrün', color: '#0b1f17' },
  { label: 'Aubergine', color: '#1f1024' },
  { label: 'Espresso', color: '#211712' },
  { label: 'Creme', color: '#faf4e6' },
  { label: 'Weiß', color: '#ffffff' },
];

const WHITE = '#ffffff';
const BLACK = '#000000';
/** Text shades of the neutral scale; the others are surfaces and borders. */
const TEXT_SHADES: readonly Shade[] = [50, 100, 200, 300, 400];
const READABLE = 4.5;

/** `share` of the first colour over the second one, both as `#rrggbb`. */
export const mixColors = (over: string, under: string, share: number): string => `#${[1, 3, 5].map((start) => {
  const [a, b] = [over, under].map((color) => parseInt(color.slice(start, start + 2), 16));
  return Math.round(a * share + b * (1 - share)).toString(16).padStart(2, '0');
}).join('')}`;

/** Black or white, whichever is easier to read on the colour. */
const oppositeOf = (color: string): string =>
  contrastRatio(WHITE, color) >= contrastRatio(BLACK, color) ? WHITE : BLACK;

/** No text colour reaches a comfortable contrast on it. */
export const isMediumColor = (color: string): boolean => contrastRatio(oppositeOf(color), color) < 7;

/** The colour, made lighter or darker only as far as the contrast to the background needs it. */
export function withContrast(color: string, background: string, minimum: number): string {
  const target = oppositeOf(background);
  for (let share = 0; share < 1; share += 0.05) {
    const candidate = share === 0 ? color : mixColors(target, color, share);
    if (contrastRatio(candidate, background) >= minimum) return candidate;
  }
  return target;
}

const brightness = (color: string): number =>
  [1, 3, 5].reduce((sum, start) => sum + parseInt(color.slice(start, start + 2), 16), 0);

/**
 * The theme with another background. Surfaces, borders and text keep their distance to it, so that a light background
 * makes a light theme and the other way round.
 */
export function themeOnBackground(theme: AppTheme, background: string): AppTheme {
  const mode = oppositeOf(background) === WHITE ? 'dark' : 'light';
  const { neutral: source } = theme.mode === mode ? theme : getAppTheme(mode === 'dark' ? 'wayterm-dark' : 'github-light');
  const text = withContrast(source[50], background, 12);
  const span = brightness(source[50]) - brightness(source[950]);
  const neutral = {} as ColorScale;
  for (const shade of SHADES) {
    const share = Math.min(1, Math.max(0, (brightness(source[shade]) - brightness(source[950])) / span));
    neutral[shade] = mixColors(text, background, share);
  }
  for (const shade of TEXT_SHADES) {
    neutral[shade] = withContrast(neutral[shade], neutral[900], Math.min(READABLE, contrastRatio(source[shade], source[900])));
  }
  return { ...theme, mode, neutral };
}

/** The terminal colours with another background. Colours that were hard to see on the old one, such as black, may stay so. */
export function terminalColorsOnBackground(colors: TerminalColors, background: string): TerminalColors {
  const adapted = { ...colors, background };
  for (const key of TERMINAL_COLOR_KEYS) {
    if (key === 'background') continue;
    const wanted = Math.min(key === 'foreground' ? 7 : READABLE, contrastRatio(colors[key], colors.background));
    adapted[key] = withContrast(colors[key], background, wanted);
  }
  return adapted;
}

export interface TerminalLook {
  /** CSS colour of the element around the terminals. It paints the background of all of them if that can be seen through. */
  background: string;
  options: Required<Pick<ITerminalOptions, 'theme' | 'allowTransparency' | 'minimumContrastRatio'>>;
}

/** `isAdapted`: the colours were made for another background, so text on coloured cells may need help as well. */
export function terminalLook(colors: TerminalColors, surfaceAlpha: number, isAdapted: boolean): TerminalLook {
  const allowTransparency = surfaceAlpha < 1;
  return {
    background: withAlpha(colors.background, surfaceAlpha),
    options: {
      theme: { ...toXtermTheme(colors), background: allowTransparency ? withAlpha(colors.background, 0) : colors.background },
      allowTransparency,
      minimumContrastRatio: isAdapted ? 3 : 1,
    },
  };
}
