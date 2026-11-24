import React, { useState } from 'react';
import { Braces, X } from 'lucide-react';
import { CommandSnippet } from '../types';
import { SnippetVariable, fillSnippetTemplate } from '../utils/snippets';

interface SnippetVariablesModalProps {
  snippet: CommandSnippet;
  variables: SnippetVariable[];
  onSubmit: (command: string) => void;
  onCancel: () => void;
}

export const SnippetVariablesModal: React.FC<SnippetVariablesModalProps> = ({
  snippet,
  variables,
  onSubmit,
  onCancel,
}) => {
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(variables.map((v) => [v.name, v.defaultValue]))
  );
  const preview = fillSnippetTemplate(snippet.command, values);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onSubmit(preview);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    // Keep global terminal shortcuts from firing while typing.
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      onCancel();
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Platzhalter ausfüllen"
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4"
      onKeyDown={handleKeyDown}
    >
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-lg bg-zinc-900 border border-zinc-700 rounded-2xl shadow-2xl p-4 space-y-3"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="p-2 rounded-lg bg-blue-500/15 text-blue-400 border border-blue-500/30">
              <Braces className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-zinc-100">Platzhalter ausfüllen</h3>
              <p className="text-xs text-zinc-400 truncate">{snippet.title}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onCancel}
            className="p-1 rounded text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800"
            title="Abbrechen"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="space-y-2 max-h-64 overflow-y-auto pr-0.5">
          {variables.map((variable, index) => {
            const inputId = `snippet-var-${variable.name}`;
            return (
              <div key={variable.name} className="space-y-1">
                <label htmlFor={inputId} className="block text-[11px] font-mono text-zinc-400">
                  {variable.name}
                </label>
                <input
                  id={inputId}
                  type="text"
                  value={values[variable.name] ?? ''}
                  onChange={(e) => {
                    const value = e.target.value;
                    setValues((prev) => ({ ...prev, [variable.name]: value }));
                  }}
                  placeholder={variable.defaultValue || variable.name}
                  autoFocus={index === 0}
                  // Typing replaces the prefilled default; Tab moves on with it kept.
                  onFocus={(e) => e.currentTarget.select()}
                  spellCheck={false}
                  autoComplete="off"
                  className="w-full bg-zinc-950 border border-zinc-700 rounded-lg px-2.5 py-1.5 text-xs font-mono text-zinc-100 outline-none focus:border-blue-500"
                />
              </div>
            );
          })}
        </div>

        <div className="space-y-1">
          <div className="text-[11px] text-zinc-500">Vorschau</div>
          <pre className="max-h-44 overflow-auto bg-zinc-950 border border-zinc-800 rounded-lg p-2.5 text-[11px] font-mono text-zinc-300 whitespace-pre-wrap break-all">
            {preview}
          </pre>
          <p className="text-[11px] text-zinc-500">
            Hinweis: Werte werden unverändert eingesetzt und nicht escaped.
          </p>
        </div>

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onCancel}
            className="px-3 py-1.5 rounded-lg text-xs text-zinc-300 hover:bg-zinc-800 border border-zinc-700"
          >
            Abbrechen
          </button>
          <button
            type="submit"
            className="px-3 py-1.5 rounded-lg text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white"
          >
            {snippet.sendEnter ? 'Ausführen' : 'Einfügen'}
          </button>
        </div>
      </form>
    </div>
  );
};
