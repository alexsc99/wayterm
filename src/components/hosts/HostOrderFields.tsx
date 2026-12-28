import React, { useId } from 'react';
import type { SSHHost } from '../../types';
import { findGroup, MAX_GROUP_LENGTH, suggestGroups } from '../../utils/hostEdit';
import { HOST_COLOR_CLASSES, HOST_COLOR_NAMES, HOST_COLORS } from '../../utils/hostGroups';

const MAX_SUGGESTIONS = 8;

interface HostOrderFieldsProps {
  value: Pick<SSHHost, 'group' | 'color' | 'favorite' | 'isProduction'>;
  /** Names of the existing folders. */
  groups: string[];
  onChange: (patch: Partial<SSHHost>) => void;
}

/** Part of the host form that is about finding and recognizing the host. */
export const HostOrderFields: React.FC<HostOrderFieldsProps> = ({ value, groups, onChange }) => {
  const id = useId();
  const typed = value.group ?? '';
  const chosen = findGroup(typed, groups);
  const suggestions = suggestGroups(typed, groups);
  const hiddenCount = Math.max(0, suggestions.length - MAX_SUGGESTIONS);

  return (
    <>
      <div>
        <label htmlFor={`${id}-group`} className="block text-xs font-medium text-zinc-400 mb-1">
          Ordner (optional)
        </label>
        <input
          id={`${id}-group`}
          type="text"
          maxLength={MAX_GROUP_LENGTH}
          spellCheck={false}
          autoComplete="off"
          placeholder="z. B. Webserver oder Kunde Müller"
          value={typed}
          onChange={(event) => onChange({ group: event.target.value })}
          className="w-full bg-zinc-950 border border-zinc-700 rounded-lg px-3 py-2 text-xs text-zinc-100 focus:outline-none focus:border-blue-500"
        />
        {suggestions.length > 0 && (
          <div role="group" aria-label="Vorhandene Ordner" className="mt-1.5 flex flex-wrap items-center gap-1.5">
            {suggestions.slice(0, MAX_SUGGESTIONS).map((name) => (
              <button
                key={name}
                type="button"
                aria-pressed={name === chosen}
                title={name}
                onClick={() => onChange({ group: name === chosen ? undefined : name })}
                className={`max-w-[12rem] truncate px-2 py-0.5 rounded-md border text-[11px] transition-colors ${
                  name === chosen
                    ? 'border-blue-500 bg-blue-500/10 text-blue-400'
                    : 'border-zinc-700 bg-zinc-900 text-zinc-300 hover:bg-zinc-800'
                }`}
              >
                {name}
              </button>
            ))}
            {hiddenCount > 0 && <span className="text-[11px] text-zinc-500">und {hiddenCount} weitere, tippe zum Suchen</span>}
          </div>
        )}
      </div>

      <fieldset>
        <legend className="block text-xs font-medium text-zinc-400 mb-1.5">Farbe</legend>
        <div className="flex flex-wrap items-center gap-3 px-1">
          {[undefined, ...HOST_COLORS].map((color) => {
            const isChosen = value.color === color;
            const name = color ? HOST_COLOR_NAMES[color] : 'Keine';
            return (
              <label key={name} title={name} className="relative flex cursor-pointer">
                <input
                  type="radio"
                  name={`${id}-color`}
                  aria-label={name}
                  checked={isChosen}
                  onChange={() => onChange({ color })}
                  className="peer sr-only"
                />
                <span
                  className={`transition-shadow peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-4 peer-focus-visible:outline-blue-400 ${
                    color
                      ? `h-6 w-6 rounded-full ${HOST_COLOR_CLASSES[color].dot}`
                      : 'h-6 px-2.5 flex items-center rounded-full bg-zinc-950 text-[11px] text-zinc-300'
                  } ${
                    isChosen
                      ? 'ring-2 ring-zinc-100 ring-offset-2 ring-offset-zinc-900'
                      : 'ring-1 ring-zinc-700 hover:ring-2 hover:ring-zinc-500'
                  }`}
                >
                  {!color && name}
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>

      <label className="flex items-start gap-2 cursor-pointer select-none">
        <input
          type="checkbox"
          checked={value.favorite === true}
          onChange={(event) => onChange({ favorite: event.target.checked || undefined })}
          className="mt-0.5 accent-blue-500"
        />
        <span>
          <span className="block text-xs font-medium text-zinc-300">Favorit</span>
          <span className="block text-[11px] text-zinc-500">Steht vor den anderen Hosts desselben Ordners.</span>
        </span>
      </label>

      <label className="flex items-start gap-2 cursor-pointer select-none">
        <input
          type="checkbox"
          checked={value.isProduction === true}
          onChange={(event) => onChange({ isProduction: event.target.checked || undefined })}
          className="mt-0.5 accent-blue-500"
        />
        <span>
          <span className="block text-xs font-medium text-zinc-300">Produktivserver</span>
          <span className="block text-[11px] text-zinc-500">
            Markiert den Host überall rot. Wayterm fragt nach, bevor ein Befehl aus „Sammelbefehl“ auf ihm läuft und bevor du
            mehrere Zeilen einfügst.
          </span>
        </span>
      </label>
    </>
  );
};
