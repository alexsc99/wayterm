import React, { useEffect, useRef, useState } from 'react';
import { X, type LucideIcon } from 'lucide-react';
import type { PaneAccent } from './FileRow';

interface NameFormProps {
  icon: LucideIcon;
  accent: PaneAccent;
  label: string;
  submitLabel: string;
  initialName?: string;
  /** Returns why the name cannot be used, or nothing if it is done. The form stays open with the reason. */
  onSubmit: (name: string) => Promise<string | undefined>;
  onClose: () => void;
}

/** Line above the list for the name of a folder or file. Return confirms, Escape cancels. */
export const NameForm: React.FC<NameFormProps> = ({ icon: Icon, accent, label, submitLabel, initialName = '', onSubmit, onClose }) => {
  const [name, setName] = useState(initialName);
  const [error, setError] = useState<string>();
  const [isBusy, setIsBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const isOpenRef = useRef(false);

  useEffect(() => {
    isOpenRef.current = true;
    const input = inputRef.current;
    input?.focus();
    // The ending of a file mostly stays.
    const dot = initialName.lastIndexOf('.');
    input?.setSelectionRange(0, dot > 0 ? dot : initialName.length);
    return () => {
      isOpenRef.current = false;
    };
  }, [initialName]);

  const submit = async () => {
    const trimmed = name.trim();
    if (isBusy || !trimmed) return;
    // A name can end with a space, which nobody wants to lose without a change.
    if (name === initialName || trimmed === initialName) return onClose();
    setIsBusy(true);
    setError(undefined);
    const reason = await onSubmit(trimmed);
    // Closed meanwhile: there may be another form by now.
    if (!isOpenRef.current) return;
    setIsBusy(false);
    if (reason === undefined) onClose();
    else setError(reason);
  };

  return (
    <form
      aria-busy={isBusy}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        onClose();
      }}
      className="shrink-0 px-3 py-2 bg-zinc-900 border-b border-zinc-800 space-y-1.5"
    >
      <div className="flex items-center gap-2">
        <Icon aria-hidden className={`w-4 h-4 shrink-0 ${accent === 'blue' ? 'text-blue-400' : 'text-emerald-400'}`} />
        <input
          ref={inputRef}
          type="text"
          value={name}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          onChange={(event) => setName(event.target.value)}
          placeholder={label}
          aria-label={label}
          aria-invalid={error !== undefined}
          className={`flex-1 min-w-0 bg-zinc-950 border border-zinc-700 rounded-lg px-2.5 py-1 text-xs text-zinc-100 focus:outline-none ${
            accent === 'blue' ? 'focus:border-blue-500' : 'focus:border-emerald-500'
          }`}
        />
        <button
          type="submit"
          disabled={isBusy || !name.trim()}
          className={`shrink-0 px-2.5 py-1 text-white rounded-lg text-xs font-medium transition-colors disabled:opacity-40 ${
            accent === 'blue' ? 'bg-blue-600 hover:bg-blue-500' : 'bg-emerald-600 hover:bg-emerald-500'
          }`}
        >
          {submitLabel}
        </button>
        <button
          type="button"
          onClick={onClose}
          aria-label="Abbrechen"
          title="Abbrechen (Esc)"
          className="shrink-0 p-1 text-zinc-400 hover:text-zinc-200 rounded"
        >
          <X aria-hidden className="w-3.5 h-3.5" />
        </button>
      </div>
      {error && <p role="alert" className="text-xs text-red-400 break-words">{error}</p>}
    </form>
  );
};
