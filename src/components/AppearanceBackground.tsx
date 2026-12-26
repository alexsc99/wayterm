import React, { useId } from 'react';
import { Check } from 'lucide-react';
import type { AppearanceSettings } from '../utils/appearance';
import { getAppTheme } from '../utils/appThemes';
import { BACKGROUND_COLORS, isMediumColor } from '../utils/background';
import { TRANSPARENCY } from '../utils/platform';
import { lowestOpacity, OPAQUE, resolveTransparency } from '../utils/transparency';
import { ColorField } from './ColorField';

interface AppearanceBackgroundProps {
  appearance: AppearanceSettings;
  onChange: (next: AppearanceSettings) => void;
}

/** Colour and transparency of the background, for the app and the terminal. */
export const AppearanceBackground: React.FC<AppearanceBackgroundProps> = ({ appearance, onChange }) => {
  const headingId = useId();
  const opacityId = useId();
  const { backgroundColor, opacity, blur } = appearance;
  const themeColor = getAppTheme(appearance.appTheme).neutral[950];
  const swatches = [{ label: 'Farbe des Themes', color: null }, ...BACKGROUND_COLORS];
  const lowest = lowestOpacity(blur, TRANSPARENCY);
  const shownOpacity = Math.max(lowest, opacity);
  const { windowOpacity } = resolveTransparency(opacity, blur, TRANSPARENCY);

  return (
    <section aria-labelledby={headingId} className="space-y-3">
      <h4 id={headingId} className="text-xs font-semibold text-zinc-100">
        Hintergrund
      </h4>

      <div className="flex flex-wrap items-center gap-x-6 gap-y-3 px-1">
        <div role="radiogroup" aria-label="Hintergrundfarbe" className="flex flex-wrap items-center gap-3">
          {swatches.map(({ label, color }) => {
            const checked = backgroundColor === color;
            const shown = color ?? themeColor;
            return (
              <button
                key={label}
                type="button"
                role="radio"
                aria-checked={checked}
                aria-label={label}
                title={label}
                onClick={() => onChange({ ...appearance, backgroundColor: color })}
                className={`h-7 flex items-center justify-center gap-1.5 text-[11px] transition-shadow focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-blue-400 ${
                  color ? 'w-7 rounded-full' : 'rounded-full px-2.5'
                } ${
                  checked
                    ? 'ring-2 ring-zinc-100 ring-offset-2 ring-offset-zinc-900'
                    : 'ring-1 ring-zinc-600 hover:ring-2 hover:ring-zinc-500'
                }`}
                style={color ? { backgroundColor: shown } : undefined}
              >
                {!color && (
                  <>
                    {checked && <Check aria-hidden="true" className="h-3 w-3" />}
                    Wie Theme
                  </>
                )}
              </button>
            );
          })}
        </div>
        <div className="w-36">
          <ColorField
            label="Eigene Farbe"
            value={backgroundColor ?? themeColor}
            onCommit={(color) => onChange({ ...appearance, backgroundColor: color })}
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-6 gap-y-2 px-1">
        <div className="flex items-center gap-3">
          <label htmlFor={opacityId} className="text-zinc-300">
            Deckkraft
          </label>
          <input
            id={opacityId}
            type="range"
            min={lowest}
            max={OPAQUE}
            step={5}
            value={shownOpacity}
            aria-valuetext={`${shownOpacity} %`}
            onChange={(e) => onChange({ ...appearance, opacity: Number(e.target.value) })}
            className="w-48 accent-blue-500"
          />
          <span className="w-10 font-mono text-[11px] text-zinc-400">{shownOpacity} %</span>
        </div>
        {TRANSPARENCY.blur && (
          <label className={`flex items-center gap-2 ${shownOpacity < OPAQUE ? 'cursor-pointer text-zinc-300' : 'text-zinc-500'}`}>
            <input
              type="checkbox"
              checked={blur}
              disabled={shownOpacity >= OPAQUE}
              onChange={(e) => onChange({ ...appearance, blur: e.target.checked })}
              className="accent-blue-500"
            />
            Milchglas
          </label>
        )}
      </div>

      <div className="space-y-1 px-1 text-[11px] text-zinc-400">
        {appearance.terminalTheme === 'custom' && (
          <p>Im Terminal gilt weiter der Hintergrund aus deinen eigenen Terminal-Farben.</p>
        )}
        {backgroundColor && isMediumColor(backgroundColor) && (
          <p>Auf dieser mittelhellen Farbe ist Schrift schwerer zu lesen.</p>
        )}
        {shownOpacity >= OPAQUE && TRANSPARENCY.background && <p>Unter 100 % scheint durch, was hinter dem Fenster liegt.</p>}
        {windowOpacity < 1 && <p>So wird das ganze Fenster durchsichtig, auch die Schrift.</p>}
      </div>
    </section>
  );
};
