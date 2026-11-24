import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Highlighter, Plus, Trash2, X } from 'lucide-react';
import {
  HIGHLIGHT_STYLES,
  HighlightRule,
  compileHighlightRules,
  createRuleId,
  getHighlightStyle,
  segmentByRules,
  validateRulePattern,
} from '../utils/highlightRules';

interface HighlightRulesModalProps {
  rules: HighlightRule[];
  /** Called after every edit with only the currently valid rules, in list order. */
  onChange: (rules: HighlightRule[]) => void;
  onClose: () => void;
}

const DEFAULT_SAMPLE =
  'ERROR: Verbindung zu 10.0.0.1 fehlgeschlagen – WARN Festplatte 92% voll, Dienst nginx ACTIVE';

const ToggleChip: React.FC<{
  active: boolean;
  label: string;
  title: string;
  onToggle: () => void;
}> = ({ active, label, title, onToggle }) => (
  <button
    type="button"
    aria-pressed={active}
    title={title}
    onClick={onToggle}
    className={`px-2 py-0.5 rounded-md border text-[11px] transition-colors ${
      active
        ? 'bg-blue-600/20 border-blue-500/60 text-blue-300'
        : 'border-zinc-700 text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800'
    }`}
  >
    {label}
  </button>
);

/**
 * Edits a local draft (which may contain invalid/empty patterns). Each edit calls
 * `onChange` with only the valid rules, so invalid drafts are never persisted.
 * The draft is initialised once from `rules`; later prop changes are not re-synced.
 */
export const HighlightRulesModal: React.FC<HighlightRulesModalProps> = ({ rules, onChange, onClose }) => {
  const [draft, setDraft] = useState<HighlightRule[]>(() => rules.map((r) => ({ ...r })));
  const [sample, setSample] = useState(DEFAULT_SAMPLE);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', handleKey, true);
    return () => window.removeEventListener('keydown', handleKey, true);
  }, []);

  const errors = useMemo(
    () => new Map(draft.map((r) => [r.id, validateRulePattern(r.pattern, r.isRegex)])),
    [draft]
  );

  const commit = (next: HighlightRule[]) => {
    setDraft(next);
    onChange(next.filter((r) => validateRulePattern(r.pattern, r.isRegex) === null));
  };

  const updateRule = (id: string, patch: Partial<HighlightRule>) => {
    commit(draft.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  };

  const moveRule = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= draft.length) return;
    const next = [...draft];
    [next[index], next[target]] = [next[target], next[index]];
    commit(next);
  };

  const addRule = () => {
    commit([
      ...draft,
      {
        id: createRuleId(),
        pattern: '',
        isRegex: false,
        caseSensitive: false,
        style: 'yellow',
        bold: false,
        enabled: true,
        notify: false,
      },
    ]);
  };

  const previewSegments = useMemo(
    () => segmentByRules(sample, compileHighlightRules(draft)),
    [sample, draft]
  );

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Hervorhebungsregeln und Trigger"
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4"
    >
      <div className="w-full max-w-3xl max-h-[85vh] flex flex-col bg-zinc-900 border border-zinc-700 rounded-2xl shadow-2xl p-4 gap-3 text-xs text-zinc-200">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-lg bg-blue-500/15 text-blue-400 border border-blue-500/30">
              <Highlighter className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-zinc-100">Hervorhebungsregeln &amp; Trigger</h3>
              <p className="text-xs text-zinc-400">
                Regeln färben passende Terminalausgabe ein, solange „Hervorhebung“ aktiv ist. Frühere Regeln haben
                Vorrang. „Benachrichtigen“ zeigt eine macOS-Mitteilung, sobald der Text erscheint.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Schließen"
            className="p-1 rounded text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-auto space-y-2 pr-1">
          {draft.length === 0 && (
            <div className="text-zinc-500 text-center py-6 border border-dashed border-zinc-800 rounded-lg">
              Noch keine Regeln angelegt.
            </div>
          )}
          {draft.map((rule, index) => {
            const error = errors.get(rule.id) ?? null;
            const style = getHighlightStyle(rule.style);
            return (
              <div
                key={rule.id}
                className={`rounded-lg border p-2 space-y-1.5 ${
                  error ? 'border-red-500/50 bg-red-500/5' : 'border-zinc-800 bg-zinc-950/60'
                } ${rule.enabled ? '' : 'opacity-60'}`}
              >
                <div className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={rule.enabled}
                    onChange={(e) => updateRule(rule.id, { enabled: e.target.checked })}
                    aria-label="Regel aktiv"
                    title="Regel aktiv"
                    className="accent-blue-500"
                  />
                  <input
                    type="text"
                    value={rule.pattern}
                    onChange={(e) => updateRule(rule.id, { pattern: e.target.value })}
                    placeholder={rule.isRegex ? 'Regulärer Ausdruck, z. B. timeout|refused' : 'Text, z. B. Build finished'}
                    aria-label="Suchmuster"
                    aria-invalid={error !== null}
                    spellCheck={false}
                    autoFocus={rule.pattern === ''}
                    className="flex-1 min-w-0 bg-zinc-950 border border-zinc-700 rounded-md px-2 py-1 font-mono text-[12px] text-zinc-100 focus:outline-none focus:border-blue-500"
                  />
                  <button
                    type="button"
                    onClick={() => moveRule(index, -1)}
                    disabled={index === 0}
                    aria-label="Regel nach oben verschieben"
                    title="Nach oben (höhere Priorität)"
                    className="p-1 rounded text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 disabled:opacity-30 disabled:hover:bg-transparent"
                  >
                    <ArrowUp className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => moveRule(index, 1)}
                    disabled={index === draft.length - 1}
                    aria-label="Regel nach unten verschieben"
                    title="Nach unten (niedrigere Priorität)"
                    className="p-1 rounded text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 disabled:opacity-30 disabled:hover:bg-transparent"
                  >
                    <ArrowDown className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => commit(draft.filter((r) => r.id !== rule.id))}
                    aria-label="Regel löschen"
                    title="Regel löschen"
                    className="p-1 rounded text-zinc-400 hover:text-red-400 hover:bg-zinc-800"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 pl-6">
                  <ToggleChip
                    active={rule.isRegex}
                    label="Regex"
                    title="Muster als regulären Ausdruck auswerten"
                    onToggle={() => updateRule(rule.id, { isRegex: !rule.isRegex })}
                  />
                  <ToggleChip
                    active={rule.caseSensitive}
                    label="Groß/klein"
                    title="Groß-/Kleinschreibung beachten"
                    onToggle={() => updateRule(rule.id, { caseSensitive: !rule.caseSensitive })}
                  />
                  <select
                    value={rule.style}
                    onChange={(e) => {
                      const value = HIGHLIGHT_STYLES.find((s) => s.value === e.target.value)?.value;
                      if (value) updateRule(rule.id, { style: value });
                    }}
                    aria-label="Farbe"
                    className="bg-zinc-950 border border-zinc-700 rounded-md px-1.5 py-0.5 text-[11px] text-zinc-200 focus:outline-none focus:border-blue-500"
                  >
                    {HIGHLIGHT_STYLES.map((s) => (
                      <option key={s.value} value={s.value}>
                        {s.label}
                      </option>
                    ))}
                  </select>
                  <span
                    aria-hidden="true"
                    className="px-1.5 py-0.5 rounded font-mono text-[11px] border border-zinc-700"
                    style={{ ...style.preview, fontWeight: rule.bold ? 700 : 400 }}
                  >
                    Abc
                  </span>
                  <ToggleChip
                    active={rule.bold}
                    label="Fett"
                    title="Treffer fett darstellen"
                    onToggle={() => updateRule(rule.id, { bold: !rule.bold })}
                  />
                  <ToggleChip
                    active={rule.notify}
                    label="Benachrichtigen"
                    title="macOS-Mitteilung anzeigen, wenn der Text erscheint"
                    onToggle={() => updateRule(rule.id, { notify: !rule.notify })}
                  />
                </div>

                {error && (
                  <div role="alert" className="pl-6 text-[11px] text-red-400">
                    {error} Die Regel wird erst gespeichert, wenn sie gültig ist.
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <div>
          <button
            type="button"
            onClick={addRule}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white"
          >
            <Plus className="w-3.5 h-3.5" />
            Regel hinzufügen
          </button>
        </div>

        <div className="space-y-1.5 border-t border-zinc-800 pt-3">
          <label className="block text-[11px] text-zinc-400" htmlFor="highlight-rules-sample">
            Vorschau – Beispieltext
          </label>
          <input
            id="highlight-rules-sample"
            type="text"
            value={sample}
            onChange={(e) => setSample(e.target.value)}
            spellCheck={false}
            aria-label="Beispieltext für die Vorschau"
            className="w-full bg-zinc-950 border border-zinc-700 rounded-md px-2 py-1 font-mono text-[12px] text-zinc-300 focus:outline-none focus:border-blue-500"
          />
          <pre
            aria-label="Vorschau der Hervorhebung"
            className="bg-zinc-950 border border-zinc-800 rounded-lg p-2.5 text-[12px] font-mono text-zinc-300 whitespace-pre-wrap break-all min-h-[2.25rem]"
          >
            {previewSegments.map((seg, i) =>
              seg.rule ? (
                <span
                  key={i}
                  style={{
                    ...getHighlightStyle(seg.rule.style).preview,
                    fontWeight: seg.rule.bold ? 700 : undefined,
                  }}
                >
                  {seg.text}
                </span>
              ) : (
                <React.Fragment key={i}>{seg.text}</React.Fragment>
              )
            )}
          </pre>
        </div>
      </div>
    </div>
  );
};
