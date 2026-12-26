import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import type { ITheme } from '@xterm/xterm';
import {
  loadAppearance,
  resolveTerminalColors,
  saveAppearance,
  type AppearanceSettings,
} from '../utils/appearance';
import { applyAppTheme, getAppTheme } from '../utils/appThemes';
import { SETTINGS_IMPORTED_EVENT } from '../utils/settingsImport';
import { toXtermTheme } from '../utils/terminalThemes';

/** `share` of the first colour over the second one, both as `#rrggbb`. */
export const mixColors = (over: string, under: string, share: number): string => `#${[1, 3, 5].map((start) => {
  const [a, b] = [over, under].map((color) => parseInt(color.slice(start, start + 2), 16));
  return Math.round(a * share + b * (1 - share)).toString(16).padStart(2, '0');
}).join('')}`;

/** Persistent app/terminal theme selection; keeps the document and the native window in sync. */
export function useAppearance(): {
  appearance: AppearanceSettings;
  updateAppearance: (next: AppearanceSettings) => void;
  terminalTheme: ITheme;
} {
  const [appearance, setAppearance] = useState<AppearanceSettings>(loadAppearance);
  const { appTheme, accent, terminalTheme: terminalThemeId, customTerminalColors } = appearance;

  const updateAppearance = useCallback((next: AppearanceSettings) => {
    setAppearance(next);
    saveAppearance(next);
  }, []);

  useEffect(() => {
    const reload = () => setAppearance(loadAppearance());
    window.addEventListener(SETTINGS_IMPORTED_EVENT, reload);
    return () => window.removeEventListener(SETTINGS_IMPORTED_EVENT, reload);
  }, []);

  // Layout effect: the stored theme is on the document before the first paint.
  useLayoutEffect(() => {
    applyAppTheme(appTheme, accent);
    const theme = getAppTheme(appTheme);
    window.electronAPI?.setWindowAppearance?.({
      mode: theme.mode,
      backgroundColor: theme.neutral[950],
      // As the header of App.tsx looks, in which Windows draws its window buttons.
      headerColor: mixColors(theme.neutral[900], theme.neutral[950], 0.4),
      symbolColor: theme.neutral[400],
    });
  }, [appTheme, accent]);

  // Accent changes must not produce a new xterm theme object, hence the field-wise dependencies.
  const terminalTheme = useMemo(
    () => toXtermTheme(resolveTerminalColors({ appTheme, terminalTheme: terminalThemeId, customTerminalColors })),
    [appTheme, terminalThemeId, customTerminalColors],
  );

  return { appearance, updateAppearance, terminalTheme };
}
