import React, { useLayoutEffect, useRef, useState } from 'react';
import { PencilLine } from 'lucide-react';

interface SFTPPathBarProps {
  path: string;
  disabled?: boolean;
  /** Focus colour of the input, matching the pane. */
  accent: 'blue' | 'emerald';
  /** A breadcrumb segment was clicked. */
  onNavigate: (target: string) => void;
  /** A path was typed and confirmed with Enter (absolute, relative or starting with `~`). */
  onSubmitPath: (input: string) => void;
  /** Goes on in the list: after Return and Escape the input is gone, and the focus with it. */
  onLeave: () => void;
}

/** Breadcrumb of the current directory; a click on the free area turns it into a path input. */
export const SFTPPathBar: React.FC<SFTPPathBarProps> = ({
  path,
  disabled = false,
  accent,
  onNavigate,
  onSubmitPath,
  onLeave,
}) => {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');

  const partsRef = useRef<HTMLDivElement>(null);

  const isHome = !path || path === '.';

  // Of a long path the end says where one is. The room for it changes with the window and with what is beside it.
  useLayoutEffect(() => {
    const parts = partsRef.current;
    if (!parts) return;
    const observer = new ResizeObserver(() => {
      parts.scrollLeft = parts.scrollWidth;
    });
    observer.observe(parts);
    return () => observer.disconnect();
  }, [path, editing]);

  if (editing) {
    return (
      <form
        className="flex-1 min-w-0"
        onSubmit={(e) => {
          e.preventDefault();
          setEditing(false);
          if (draft.trim()) onSubmitPath(draft);
          onLeave();
        }}
      >
        <input
          type="text"
          autoFocus
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onFocus={(e) => e.currentTarget.select()}
          onBlur={() => setEditing(false)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              setEditing(false);
              onLeave();
            }
          }}
          placeholder="Pfad eingeben, z. B. /opt oder ~/logs"
          aria-label="Pfad eingeben"
          className={`w-full bg-zinc-950 border border-zinc-700 rounded-md px-2 py-0.5 font-mono text-xs text-zinc-100 focus:outline-none ${
            accent === 'blue' ? 'focus:border-blue-500' : 'focus:border-emerald-500'
          }`}
        />
      </form>
    );
  }

  const parts = isHome ? [] : path.split('/').filter(Boolean);
  const isAbsolute = path.startsWith('/');

  return (
    <div className="flex-1 min-w-0 flex items-center">
      {isHome ? (
        <span className="font-mono text-zinc-400 text-xs shrink-0">./ (Home)</span>
      ) : (
        <div ref={partsRef} className="flex items-center gap-0.5 font-mono text-xs overflow-x-auto [&::-webkit-scrollbar]:hidden py-0.5 min-w-0">
          <button
            type="button"
            onClick={() => onNavigate(isAbsolute ? '/' : '.')}
            className="px-1 py-0.5 rounded hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 transition-colors cursor-pointer shrink-0"
          >
            {isAbsolute ? '/' : '.'}
          </button>
          {parts.map((part, index) => {
            const targetPath = (isAbsolute ? '/' : '') + parts.slice(0, index + 1).join('/');
            const isLast = index === parts.length - 1;
            return (
              <React.Fragment key={targetPath}>
                <span className="text-zinc-600 shrink-0">/</span>
                <button
                  type="button"
                  onClick={() => onNavigate(targetPath)}
                  className={`px-1 py-0.5 rounded transition-colors cursor-pointer shrink-0 truncate max-w-[120px] ${
                    isLast
                      ? 'font-semibold text-zinc-200 hover:bg-zinc-800'
                      : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800'
                  }`}
                  title={targetPath}
                >
                  {part}
                </button>
              </React.Fragment>
            );
          })}
        </div>
      )}
      <button
        type="button"
        disabled={disabled}
        onClick={() => {
          setDraft(isHome ? '' : path);
          setEditing(true);
        }}
        className="flex-1 min-w-[28px] self-stretch flex items-center pl-1.5 rounded text-zinc-500 hover:text-zinc-200 cursor-text disabled:cursor-default disabled:opacity-30"
        title="Pfad eingeben"
        aria-label="Pfad eingeben"
      >
        <PencilLine className="w-3 h-3 shrink-0" />
      </button>
    </div>
  );
};
