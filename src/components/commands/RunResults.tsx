import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ListChecks, PauseCircle, RotateCcw, Save, X } from 'lucide-react';
import {
  countRuns, describeCounts, exportRuns, groupEqualOutputs, isFailure, joinOutput, singleRows,
  type CommandOutput, type HostCommandRun, type HostCommandRunState,
} from '../../utils/hostCommandRun';
import { pressOnce } from './pressOnce';
import { ResultItem } from './ResultItem';

/** The results of so few servers are open from the start. */
const MAX_OPEN_ROWS = 5;

interface RunResultsProps {
  run: HostCommandRun;
  state: HostCommandRunState;
  command: string;
  /** Failed servers that still exist. */
  retryCount: number;
  isGrouped: boolean;
  onGroupedChange: (isGrouped: boolean) => void;
  onRetry: () => void;
  onShowToast: (message: string, type?: 'success' | 'error' | 'warning' | 'info', duration?: number) => void;
}

const BUTTON = 'flex items-center gap-1.5 px-2 py-1 rounded-lg border border-zinc-700 text-xs text-zinc-300 hover:bg-zinc-800 transition-colors disabled:opacity-50 disabled:hover:bg-transparent';

const Toggle: React.FC<{ label: string; title: string; isOn: boolean; onChange: (isOn: boolean) => void }> = ({ label, title, isOn, onChange }) => (
  <button
    type="button"
    aria-pressed={isOn}
    title={title}
    onClick={() => onChange(!isOn)}
    className={`px-2 py-1 rounded-lg border text-xs transition-colors ${
      isOn ? 'bg-blue-600/20 border-blue-500/60 text-blue-300' : 'border-zinc-700 text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800'
    }`}
  >
    {label}
  </button>
);

export const NoResults: React.FC = () => (
  <div className="flex-1 min-h-0 flex flex-col items-center justify-center gap-2 p-6 text-center text-xs text-zinc-500">
    <ListChecks className="w-8 h-8 text-zinc-600" />
    <p>Hier siehst du, was jeder Server geantwortet hat.</p>
  </div>
);

/** What has become of a command on each server. */
export const RunResults: React.FC<RunResultsProps> = ({ run, state, command, retryCount, isGrouped, onGroupedChange, onRetry, onShowToast }) => {
  const { runs, isRunning, isPaused } = state;
  const [isOnlyFailures, setIsOnlyFailures] = useState(false);
  /** Rows that the user has opened or closed. */
  const [toggled, setToggled] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [isSaving, setIsSaving] = useState(false);
  const counts = useMemo(() => countRuns(runs), [runs]);
  const rows = useMemo(() => {
    const all = isGrouped ? groupEqualOutputs(runs) : singleRows(runs);
    return isOnlyFailures ? all.filter(({ runs: [first] }) => isFailure(first)) : all;
  }, [runs, isOnlyFailures, isGrouped]);
  const isOpenAtFirst = runs.length <= MAX_OPEN_ROWS;
  const progress = [
    counts.running > 0 && (counts.running === 1 ? '1 läuft' : `${counts.running} laufen`),
    counts.waiting > 0 && (counts.waiting === 1 ? '1 wartet' : `${counts.waiting} warten`),
  ].filter(Boolean).join(', ');

  const toggle = useCallback((key: string, isExpanded: boolean) => setToggled((prev) => new Map(prev).set(key, isExpanded)), []);
  const cancel = useCallback((hostId: string) => run.cancel(hostId), [run]);
  // It is another one with every rendering of the app, which must not render hundreds of rows again.
  const showToastRef = useRef(onShowToast);
  useEffect(() => {
    showToastRef.current = onShowToast;
  }, [onShowToast]);
  const copy = useCallback(async (output: CommandOutput) => {
    try {
      await navigator.clipboard.writeText(joinOutput(output));
      showToastRef.current('Ausgabe kopiert.', 'success', 2000);
    } catch {
      showToastRef.current('Die Ausgabe konnte nicht kopiert werden. Klicke in das Fenster und versuche es noch einmal.', 'error');
    }
  }, []);

  const save = async () => {
    if (!window.electronAPI || isSaving) return;
    setIsSaving(true);
    try {
      // The local time in a form that sorts well and is allowed in a file name.
      const time = new Date(run.startedAt).toLocaleString('sv-SE').replace(/\D+/g, '-');
      const { saved } = await window.electronAPI.saveTextFile({
        defaultName: `sammelbefehl_${time}.txt`,
        content: exportRuns(runs, run.startedAt),
        title: 'Ergebnisse speichern',
      });
      if (saved) onShowToast('Ergebnisse gespeichert.', 'success', 3000);
    } catch (error) {
      // Longer than any text can be.
      const reason = error instanceof RangeError ? 'Zusammen sind sie zu groß für eine Datei.' : error instanceof Error ? error.message : String(error);
      onShowToast(`Die Ergebnisse konnten nicht gespeichert werden: ${reason}`, 'error', 10000);
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <section aria-label="Ergebnisse" className="flex-1 min-h-56 flex flex-col">
      <div className="shrink-0 px-4 py-2.5 space-y-2 border-b border-zinc-800">
        <div className="min-h-7 flex items-center gap-3 text-xs">
          <span className="min-w-0 flex flex-wrap items-center gap-x-2 font-medium tabular-nums">
            <span className="text-emerald-400">{counts.ok} OK</span>
            {counts.failed > 0 && <span className="text-red-400">{counts.failed} mit Fehler</span>}
            {counts.cancelled > 0 && <span className="text-zinc-400">{counts.cancelled} abgebrochen</span>}
            {isRunning && <span className="text-blue-400">{progress}</span>}
          </span>
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-zinc-500" title={command}>{command}</span>
          {isRunning && (
            // Far from the button that repeats: a click that comes a moment too late must not start the command again.
            <button type="button" onClick={() => run.cancel()} className={`shrink-0 ${BUTTON}`}>
              <X className="w-3.5 h-3.5" />
              Alle abbrechen
            </button>
          )}
        </div>
        <span role="status" className="sr-only">{isRunning ? '' : `Fertig: ${describeCounts(counts)}`}</span>
        <div className="flex flex-wrap items-center gap-2">
          <Toggle label="Nur Fehler" title="Nur Server zeigen, auf denen etwas schiefgegangen ist" isOn={isOnlyFailures} onChange={setIsOnlyFailures} />
          <Toggle label="Gleiche zusammenfassen" title="Server mit derselben Ausgabe in einer Zeile zeigen" isOn={isGrouped} onChange={onGroupedChange} />
          <span className="ml-auto flex flex-wrap items-center gap-2">
            {!isRunning && retryCount > 0 && (
              <button type="button" {...pressOnce(onRetry)} className={BUTTON}>
                <RotateCcw className="w-3.5 h-3.5" />
                Fehlgeschlagene wiederholen
              </button>
            )}
            <button
              type="button"
              onClick={() => void save()}
              disabled={isRunning || isSaving}
              title="Speichert alle Ausgaben als Text. Der Befehl steht nicht darin, weil er Passwörter enthalten kann."
              className={BUTTON}
            >
              <Save className="w-3.5 h-3.5" />
              Speichern
            </button>
          </span>
        </div>
        {isPaused && (
          <div role="alert" className="flex flex-wrap items-center gap-2 px-2.5 py-2 rounded-lg bg-amber-500/10 border border-amber-500/20 text-xs text-amber-300">
            <PauseCircle className="w-4 h-4 shrink-0" />
            <span className="min-w-0 flex-1">
              Du hast mehrere Anmeldungen abgebrochen. {counts.waiting === 1 ? 'Ein Server wartet' : `${counts.waiting} Server warten`} deshalb noch.
            </span>
            <button type="button" onClick={() => run.resume()} className={BUTTON}>Weitermachen</button>
          </div>
        )}
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto">
        {rows.length === 0 ? (
          <p className="p-6 text-center text-xs text-zinc-500">{isRunning ? 'Bisher keine Fehler.' : 'Keine Fehler.'}</p>
        ) : (
          <ul className="divide-y divide-zinc-800/80">
            {rows.map((row) => (
              <ResultItem
                key={row.key}
                row={row}
                isExpanded={toggled.get(row.key) ?? isOpenAtFirst}
                onToggle={toggle}
                onCancel={cancel}
                onCopy={copy}
              />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
};
