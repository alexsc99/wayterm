import React, { type RefObject } from 'react';
import { Eye, EyeOff, Search, X } from 'lucide-react';
import type { FileViewState } from './useFileView';
import type { PaneAccent } from './FileRow';
import { IconButton } from './IconButton';
import { shortcutName } from '../../utils/shortcuts';

const numberFormat = new Intl.NumberFormat('de-DE');

interface FileFilterBarProps {
  inputRef: RefObject<HTMLInputElement>;
  label: string;
  accent: PaneAccent;
  state: FileViewState;
  /** Goes on in the list. */
  onLeave: () => void;
}

/** Filter by name, number of entries and switch for hidden files. */
export const FileFilterBar: React.FC<FileFilterBarProps> = ({ inputRef, label, accent, state, onLeave }) => {
  const { rows, total, filter, setFilter, view: { showHidden }, toggleHidden } = state;
  const isFiltered = filter.trim() !== '';
  const count = numberFormat.format(total);
  return (
    <div className="shrink-0 px-3 py-1.5 border-b border-zinc-800 bg-zinc-900 flex items-center gap-2">
      <div className="relative flex-1 min-w-0">
        <Search aria-hidden className="absolute left-2 top-1/2 -translate-y-1/2 w-3 h-3 text-zinc-500" />
        <input
          ref={inputRef}
          type="text"
          value={filter}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          placeholder="Filtern"
          aria-label={label}
          title={`${label} (${shortcutName('⌘F')})`}
          onChange={(event) => setFilter(event.target.value)}
          onFocus={(event) => event.currentTarget.select()}
          onKeyDown={(event) => {
            const isEscape = event.key === 'Escape';
            if (!isEscape && event.key !== 'ArrowDown' && event.key !== 'Enter') return;
            event.preventDefault();
            // The first Escape shows all files again, the second one leaves the field.
            if (isEscape && filter) setFilter('');
            else onLeave();
          }}
          className={`w-full bg-zinc-950 border border-zinc-700 rounded-md pl-6 pr-6 py-0.5 text-xs text-zinc-100 focus:outline-none ${
            accent === 'blue' ? 'focus:border-blue-500' : 'focus:border-emerald-500'
          }`}
        />
        {filter && (
          <button
            type="button"
            aria-label="Filter löschen"
            title="Filter löschen (Esc)"
            onClick={() => {
              setFilter('');
              inputRef.current?.focus();
            }}
            className="absolute right-1 top-1/2 -translate-y-1/2 p-0.5 rounded text-zinc-400 hover:text-zinc-200"
          >
            <X aria-hidden className="w-3 h-3" />
          </button>
        )}
      </div>
      <span role="status" className="shrink-0 text-[11px] text-zinc-400 tabular-nums">
        {isFiltered ? `${numberFormat.format(rows.length)} von ${count}` : `${count} ${total === 1 ? 'Eintrag' : 'Einträge'}`}
      </span>
      <IconButton
        icon={showHidden ? Eye : EyeOff}
        label="Versteckte Dateien anzeigen"
        isPressed={showHidden}
        onClick={toggleHidden}
      />
    </div>
  );
};
