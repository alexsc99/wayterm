import React, { useId, useState } from 'react';

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

export const FOCUS_RING = 'outline-none focus-visible:ring-2 focus-visible:ring-blue-500';

interface ColorFieldProps {
  label: string;
  value: string;
  onCommit: (hex: string) => void;
}

/** Colour picker with a field for the hex value. */
export const ColorField: React.FC<ColorFieldProps> = ({ label, value, onCommit }) => {
  const hexInputId = useId();
  // Free-form text while the hex field is being edited; null shows the stored value.
  const [draft, setDraft] = useState<string | null>(null);
  const stored = value.toLowerCase();
  const draftInvalid = draft !== null && !HEX_COLOR.test(draft.trim());

  return (
    <div className="flex items-center gap-2">
      <input
        type="color"
        value={stored}
        aria-label={`${label} (Farbwähler)`}
        onChange={(e) => onCommit(e.target.value.toLowerCase())}
        className={`h-8 w-9 shrink-0 cursor-pointer rounded-lg border border-zinc-700 bg-zinc-950 p-0.5 ${FOCUS_RING}`}
      />
      <div className="min-w-0 flex-1 space-y-0.5">
        <label htmlFor={hexInputId} className="block truncate text-[11px] text-zinc-400">
          {label}
        </label>
        <input
          id={hexInputId}
          type="text"
          value={draft ?? stored}
          maxLength={7}
          spellCheck={false}
          autoComplete="off"
          aria-invalid={draftInvalid}
          onChange={(e) => {
            const text = e.target.value;
            setDraft(text);
            const candidate = text.trim().toLowerCase();
            if (HEX_COLOR.test(candidate) && candidate !== stored) onCommit(candidate);
          }}
          onBlur={() => setDraft(null)}
          className={`w-full rounded-lg border bg-zinc-950 px-2 py-1 font-mono text-[11px] text-zinc-200 outline-none ${
            draftInvalid ? 'border-red-500/60' : 'border-zinc-700 focus:border-blue-500'
          }`}
        />
      </div>
    </div>
  );
};
