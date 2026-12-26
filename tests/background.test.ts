import { describe, expect, it, vi } from 'vitest';
import { applyWindowAppearance, parseWindowAppearance } from '../electron/windowAppearance';
import type { WindowAppearance } from '../src/types';
import { DEFAULT_APPEARANCE, resolveAppTheme, resolveTerminalColors, sanitizeAppearance } from '../src/utils/appearance';
import { APP_THEMES, contrastRatio, getAppTheme } from '../src/utils/appThemes';
import { BACKGROUND_COLORS, isMediumColor, terminalColorsOnBackground, terminalLook, themeOnBackground } from '../src/utils/background';
import { TERMINAL_COLOR_KEYS, TERMINAL_THEME_PRESETS, getTerminalPreset } from '../src/utils/terminalThemes';
import { lowestOpacity, resolveTransparency, withAlpha } from '../src/utils/transparency';

const OTHER_COLORS = ['#ff0000', '#00ff00', '#0000ff', '#ffff00', '#2f4f4f', '#ffc0cb', '#808080', '#123456'];

describe('background colour of the app', () => {
  for (const theme of APP_THEMES) {
    it(`${theme.id} stays readable on every colour offered`, () => {
      for (const { color, label } of BACKGROUND_COLORS) {
        const { neutral } = themeOnBackground(theme, color);
        expect(neutral[950]).toBe(color);
        for (const surface of [neutral[950], neutral[900]]) {
          expect(contrastRatio(neutral[100], surface), `${label} 100`).toBeGreaterThanOrEqual(7);
          expect(contrastRatio(neutral[400], surface), `${label} 400`).toBeGreaterThanOrEqual(4);
        }
      }
    });
  }

  it('makes the best of any other colour', () => {
    for (const color of OTHER_COLORS) {
      const { neutral } = themeOnBackground(getAppTheme('wayterm-dark'), color);
      expect(contrastRatio(neutral[100], neutral[950]), color).toBeGreaterThanOrEqual(4.5);
      expect(neutral[800], color).not.toBe(neutral[950]);
    }
  });

  it('changes between dark and light with the colour', () => {
    expect(themeOnBackground(getAppTheme('nord'), '#ffffff').mode).toBe('light');
    expect(themeOnBackground(getAppTheme('github-light'), '#000000').mode).toBe('dark');
    expect(themeOnBackground(getAppTheme('nord'), '#0a1628')).toMatchObject({ id: 'nord', mode: 'dark' });
  });

  it('is about what the theme had if the colour is its own', () => {
    for (const theme of APP_THEMES) {
      const { neutral } = themeOnBackground(theme, theme.neutral[950]);
      expect(contrastRatio(neutral[900], theme.neutral[900]), theme.id).toBeLessThan(1.1);
      expect(contrastRatio(neutral[300], theme.neutral[300]), theme.id).toBeLessThan(1.2);
    }
  });

  it('warns of colours on which no text is easy to read', () => {
    expect(BACKGROUND_COLORS.filter(({ color }) => isMediumColor(color))).toEqual([]);
    expect(isMediumColor('#808080')).toBe(true);
  });
});

describe('background colour of the terminal', () => {
  it('keeps every colour as visible as it was, up to a comfortable contrast', () => {
    for (const { id, colors } of TERMINAL_THEME_PRESETS) {
      for (const { color } of BACKGROUND_COLORS) {
        const adapted = terminalColorsOnBackground(colors, color);
        expect(adapted.background).toBe(color);
        expect(contrastRatio(adapted.foreground, color), `${id} ${color}`).toBeGreaterThanOrEqual(4);
        for (const key of TERMINAL_COLOR_KEYS) {
          if (key === 'background') continue;
          const before = contrastRatio(colors[key], colors.background);
          expect(contrastRatio(adapted[key], color), `${id} ${color} ${key}`).toBeGreaterThanOrEqual(Math.min(4.5, before) - 0.01);
        }
      }
    }
  });

  it('leaves colours alone that are readable anyway', () => {
    const { colors } = getTerminalPreset('wayterm-vivid');
    expect(terminalColorsOnBackground(colors, colors.background)).toEqual(colors);
    expect(terminalColorsOnBackground(colors, '#000000')).toEqual({ ...colors, background: '#000000' });
  });
});

describe('look of a terminal', () => {
  const { colors } = getTerminalPreset('wayterm-vivid');

  it('is as before without a background of the user', () => {
    const { background, options } = terminalLook(colors, 1, false);
    expect(background).toBe(colors.background);
    expect(options).toMatchObject({ allowTransparency: false, minimumContrastRatio: 1, theme: { background: colors.background } });
  });

  it('paints a transparent background only once', () => {
    const { background, options } = terminalLook(colors, 0.6, true);
    expect(background).toBe(`${colors.background}99`);
    expect(options).toMatchObject({ allowTransparency: true, minimumContrastRatio: 3 });
    expect(options.theme).toMatchObject({ background: `${colors.background}00`, cursorAccent: colors.background });
  });
});

describe('background settings', () => {
  it('apply to the app and the terminal, except for terminal colours of the user', () => {
    const settings = { ...DEFAULT_APPEARANCE, backgroundColor: '#0a1628' };
    expect(resolveAppTheme(settings).neutral[950]).toBe('#0a1628');
    expect(resolveTerminalColors(settings).background).toBe('#0a1628');
    expect(resolveTerminalColors({ ...settings, terminalTheme: 'custom' })).toBe(settings.customTerminalColors);
    expect(resolveAppTheme(DEFAULT_APPEARANCE)).toBe(getAppTheme(DEFAULT_APPEARANCE.appTheme));
  });

  it('are checked field by field', () => {
    expect(sanitizeAppearance({ backgroundColor: '#ABCDEF', opacity: 72.4, blur: false })).toMatchObject({ backgroundColor: '#abcdef', opacity: 72, blur: false });
    expect(sanitizeAppearance({ backgroundColor: 'red', opacity: 'x', blur: 'x' })).toMatchObject({ backgroundColor: null, opacity: 100, blur: true });
    expect(sanitizeAppearance({ opacity: 0 }).opacity).toBe(30);
    expect(sanitizeAppearance({ opacity: 1000 }).opacity).toBe(100);
  });
});

describe('transparency', () => {
  const mac = { blur: true, background: true };
  const windows11 = { blur: true, background: false };
  const windows10 = { blur: false, background: false };
  const opaque = { surfaceAlpha: 1, windowOpacity: 1, effect: 'none' };

  it('only makes the background see-through where the system can do it', () => {
    expect(resolveTransparency(70, true, mac)).toEqual({ surfaceAlpha: 0.7, windowOpacity: 1, effect: 'blur' });
    expect(resolveTransparency(70, false, mac)).toEqual({ surfaceAlpha: 0.7, windowOpacity: 1, effect: 'clear' });
    expect(resolveTransparency(70, true, windows11)).toEqual({ surfaceAlpha: 0.7, windowOpacity: 1, effect: 'blur' });
    expect(resolveTransparency(70, false, windows11)).toEqual({ surfaceAlpha: 1, windowOpacity: 0.7, effect: 'none' });
    expect(resolveTransparency(70, true, windows10)).toEqual({ surfaceAlpha: 1, windowOpacity: 0.7, effect: 'none' });
    for (const system of [mac, windows11, windows10]) {
      for (const blur of [true, false]) expect(resolveTransparency(100, blur, system)).toEqual(opaque);
    }
  });

  it('keeps a window readable that is transparent as a whole', () => {
    expect(lowestOpacity(true, mac)).toBe(30);
    expect(lowestOpacity(false, windows11)).toBe(50);
    expect(resolveTransparency(30, true, windows10).windowOpacity).toBe(0.5);
  });

  it('adds the alpha channel only if there is something to see through', () => {
    expect(withAlpha('#0c0e14', 1)).toBe('#0c0e14');
    expect(withAlpha('#0c0e14', 0.5)).toBe('#0c0e1480');
    expect(withAlpha('#0c0e14', 0.04)).toBe('#0c0e140a');
  });
});

describe('window', () => {
  const appearance: WindowAppearance = { mode: 'dark', backgroundColor: '#09090b', headerColor: '#0f0f11', symbolColor: '#a1a1aa', effect: 'none', opacity: 1 };
  const fakeWindow = () => ({
    setBackgroundColor: vi.fn(), setOpacity: vi.fn(), setVibrancy: vi.fn(),
    setBackgroundMaterial: vi.fn(), setTitleBarOverlay: vi.fn(), invalidateShadow: vi.fn(),
  });
  const apply = (changes: Partial<WindowAppearance>, isWindows: boolean, target = fakeWindow()) => {
    applyWindowAppearance(target, { ...appearance, ...changes }, isWindows, 40);
    return target;
  };

  it('is opaque without an effect, and blurred or clear with one', () => {
    expect(apply({}, false).setBackgroundColor).toHaveBeenCalledWith('#09090b');
    expect(apply({}, false).setVibrancy).toHaveBeenCalledWith(null);
    expect(apply({ effect: 'clear' }, false).setBackgroundColor).toHaveBeenCalledWith('#00000000');
    expect(apply({ effect: 'clear' }, false).setVibrancy).toHaveBeenCalledWith(null);
    expect(apply({ effect: 'blur' }, false).setVibrancy).toHaveBeenCalledWith('under-window');
  });

  it('uses the means of Windows there', () => {
    const blurred = apply({ effect: 'blur' }, true);
    expect(blurred.setBackgroundMaterial).toHaveBeenCalledWith('acrylic');
    expect(blurred.setTitleBarOverlay).toHaveBeenCalledWith({ color: '#00000000', symbolColor: '#a1a1aa', height: 39 });
    expect(blurred.setVibrancy).not.toHaveBeenCalled();
    const whole = apply({ opacity: 0.7 }, true);
    expect(whole.setOpacity).toHaveBeenCalledWith(0.7);
    expect(whole.setBackgroundMaterial).not.toHaveBeenCalled();
    expect(whole.setTitleBarOverlay).toHaveBeenCalledWith({ color: '#0f0f11', symbolColor: '#a1a1aa', height: 39 });
  });

  it('gets its colour back after the blur on Windows', () => {
    const target = fakeWindow();
    apply({ effect: 'blur' }, true, target);
    apply({}, true, target);
    expect(target.setBackgroundMaterial.mock.calls).toEqual([['acrylic'], ['none']]);
    expect(target.setBackgroundColor).toHaveBeenLastCalledWith('#09090b');
    expect(target.setBackgroundColor.mock.invocationCallOrder[1]).toBeGreaterThan(target.setBackgroundMaterial.mock.invocationCallOrder[1]);
  });

  it('ignores what it cannot use', () => {
    expect(parseWindowAppearance(undefined)).toBeNull();
    expect(parseWindowAppearance({ ...appearance, mode: 'blue' })).toBeNull();
    expect(parseWindowAppearance({ ...appearance, backgroundColor: 'red' })).toBeNull();
    expect(parseWindowAppearance({ ...appearance, effect: 'x', opacity: 0 })).toEqual(appearance);
    expect(parseWindowAppearance(appearance)).toEqual(appearance);
  });
});
