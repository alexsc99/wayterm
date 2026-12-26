import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import {
  loadAppearance,
  resolveAppTheme,
  resolveTerminalColors,
  saveAppearance,
  type AppearanceSettings,
} from '../utils/appearance';
import { applyAppTheme } from '../utils/appThemes';
import { mixColors, terminalLook, type TerminalLook } from '../utils/background';
import { TRANSPARENCY } from '../utils/platform';
import { SETTINGS_IMPORTED_EVENT } from '../utils/settingsImport';
import { resolveTransparency } from '../utils/transparency';

/** Persistent app/terminal theme selection; keeps the document and the native window in sync. */
export function useAppearance(): {
  appearance: AppearanceSettings;
  updateAppearance: (next: AppearanceSettings) => void;
  terminalLook: TerminalLook;
} {
  const [appearance, setAppearance] = useState<AppearanceSettings>(loadAppearance);
  const { appTheme, accent, terminalTheme: terminalThemeId, customTerminalColors, backgroundColor, opacity, blur } = appearance;
  const { surfaceAlpha, windowOpacity, effect } = resolveTransparency(opacity, blur, TRANSPARENCY);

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
    const theme = resolveAppTheme({ appTheme, backgroundColor });
    applyAppTheme(theme, accent);
    document.documentElement.style.setProperty('--surface-alpha', String(surfaceAlpha));
    window.electronAPI?.setWindowAppearance?.({
      mode: theme.mode,
      backgroundColor: theme.neutral[950],
      // As the header of App.tsx looks, in which Windows draws its window buttons.
      headerColor: mixColors(theme.neutral[900], theme.neutral[950], 0.4),
      symbolColor: theme.neutral[400],
      effect,
      opacity: windowOpacity,
    });
  }, [appTheme, accent, backgroundColor, surfaceAlpha, windowOpacity, effect]);

  // Accent changes must not repaint the terminals, hence the field-wise dependencies.
  const look = useMemo(() => {
    const colors = resolveTerminalColors({ appTheme, terminalTheme: terminalThemeId, customTerminalColors, backgroundColor });
    return terminalLook(colors, surfaceAlpha, backgroundColor !== null && terminalThemeId !== 'custom');
  }, [appTheme, terminalThemeId, customTerminalColors, backgroundColor, surfaceAlpha]);

  return { appearance, updateAppearance, terminalLook: look };
}
