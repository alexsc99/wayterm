import React, { useEffect, useRef, useState } from 'react';
import { AlertCircle, AlertTriangle, Archive, Check, X } from 'lucide-react';
import type { SavedLogin, SSHHost } from '../types';
import type { BackupPreview } from '../types/backup';
import { countHosts, describeResult, describeSettings, importSettings, readSettings } from '../utils/backup';
import { SETTINGS_IMPORTED_EVENT } from '../utils/settingsImport';
import { BackupImport, type ImportChoice } from './backup/BackupImport';
import { BackupStart } from './backup/BackupStart';
import { handleModalKeys, ignoreSecondClick } from './hosts/modalFocus';

interface BackupModalProps {
  isOpen: boolean;
  hosts: SSHHost[];
  logins: SavedLogin[];
  onClose: () => void;
  /** Hosts and logins after an import. */
  onImported: (hosts: SSHHost[], logins: SavedLogin[]) => void;
  onShowToast: (message: string, type?: 'success' | 'error' | 'warning' | 'info', duration?: number) => void;
}

interface ImportSummary {
  done: string[];
  /** What the user still has to know or do. */
  warnings: string[];
}

type Step = { name: 'start' } | { name: 'import'; preview: BackupPreview } | { name: 'done'; summary: ImportSummary };

function requireBackend(): NonNullable<typeof window.electronAPI> {
  if (!window.electronAPI) throw new Error('Hostspeicher nicht verfügbar.');
  if (localStorage.getItem('terminus_hosts') !== null) throw new Error('Die Migration der alten Hostdaten ist noch nicht abgeschlossen.');
  return window.electronAPI;
}

/** False if there is no space for them. */
function takeOverSettings({ settings }: BackupPreview): boolean {
  try {
    importSettings(localStorage, settings);
  } catch {
    return false;
  }
  window.dispatchEvent(new Event(SETTINGS_IMPORTED_EVENT));
  return true;
}

const BackupDialog: React.FC<Omit<BackupModalProps, 'isOpen'>> = ({ hosts, logins, onClose, onImported, onShowToast }) => {
  const dialogRef = useRef<HTMLDivElement>(null);
  const [step, setStep] = useState<Step>({ name: 'start' });
  const [error, setError] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);

  useEffect(() => {
    const formerFocus = document.activeElement;
    return () => {
      if (formerFocus instanceof HTMLElement) formerFocus.focus();
    };
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    (dialog?.querySelector<HTMLElement>('[data-initial-focus]') ?? dialog)?.focus();
  }, [step]);

  // The controls are disabled meanwhile, and a disabled one loses the focus. Keys must not reach the page behind.
  useEffect(() => {
    if (isBusy) dialogRef.current?.focus();
  }, [isBusy]);

  const run = async (action: () => Promise<void>): Promise<void> => {
    setIsBusy(true);
    setError(null);
    try {
      await action();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setIsBusy(false);
    }
  };

  const showStep = (next: Step): void => {
    setError(null);
    setStep(next);
  };

  const exportBackup = (password: string | undefined) =>
    run(async () => {
      const saved = await requireBackend().exportBackup({ settings: readSettings(localStorage), password });
      if (!saved) return;
      onShowToast(`${countHosts(saved.hostCount)} und deine Einstellungen gesichert: ${saved.filePath}`, 'success', 8000);
      onClose();
    });

  const chooseFile = () =>
    run(async () => {
      const preview = await requireBackend().openBackup();
      if (preview) showStep({ name: 'import', preview });
    });

  const importBackup = (preview: BackupPreview, { onConflict, password, withSettings, mayUseMyLogins }: ImportChoice) =>
    run(async () => {
      const result = await requireBackend().applyBackup({ id: preview.id, onConflict, password: password || undefined, mayUseMyLogins });
      onImported(result.hosts, result.logins ?? logins);
      const summary: ImportSummary = { done: describeResult(result), warnings: [] };
      if (withSettings) {
        if (takeOverSettings(preview)) summary.done.push(`Einstellungen übernommen: ${describeSettings(preview.settings).join(', ')}`);
        else summary.warnings.push('Die Einstellungen passen nicht mehr in den Speicher und sind unverändert. Lösche alte Snippets oder Tab-Gruppen und importiere noch einmal.');
      }
      const isIncomplete = result.added > 0 || (result.loginCounts?.added ?? 0) > 0;
      if (isIncomplete && !password) {
        const what = result.added > 0 ? 'Die neuen Hosts' : 'Die neuen Zugangsdaten';
        summary.warnings.push(`${what} kamen ohne Passwörter. Wayterm fragt beim Verbinden danach, wenn es sie braucht.`);
      }
      showStep({ name: 'done', summary });
    });

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="backup-title"
      aria-busy={isBusy}
      tabIndex={-1}
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 outline-none"
      onClickCapture={ignoreSecondClick}
      onKeyDown={(e) => handleModalKeys(e, () => !isBusy && onClose())}
    >
      <div className="w-full max-w-xl max-h-[85vh] flex flex-col bg-zinc-900 border border-zinc-700 rounded-2xl shadow-2xl overflow-hidden">
        <fieldset disabled={isBusy} className="contents">
          <div className="shrink-0 px-5 py-4 border-b border-zinc-800 flex items-center justify-between gap-2">
            <h3 id="backup-title" className="font-semibold text-sm text-zinc-100 flex items-center gap-2">
              <Archive className="w-4 h-4 shrink-0 text-blue-400" />
              {step.name === 'start' ? 'Hosts und Einstellungen sichern oder importieren' : 'Sicherung importieren'}
            </h3>
            <button
              type="button"
              aria-label="Schließen"
              onClick={onClose}
              className="shrink-0 p-1 hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 rounded-md"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {error && (
            <div role="alert" className="shrink-0 mx-5 mt-4 p-2.5 rounded-lg bg-red-500/10 border border-red-500/20 flex items-start gap-2 text-xs text-red-300">
              <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
              <div className="min-w-0 max-h-24 overflow-y-auto break-words">{error}</div>
            </div>
          )}

          {step.name === 'start' && <BackupStart hostCount={hosts.length} hasLogins={logins.length > 0} onExport={exportBackup} onChooseFile={chooseFile} />}
          {step.name === 'import' && (
            <BackupImport
              preview={step.preview}
              hosts={hosts}
              logins={logins}
              error={error}
              onBack={() => showStep({ name: 'start' })}
              onImport={(choice) => importBackup(step.preview, choice)}
            />
          )}
          {step.name === 'done' && (
            <>
              <ul className="min-h-0 flex-1 overflow-y-auto px-5 py-4 space-y-2 text-xs text-zinc-200">
                {step.summary.done.map((line) => (
                  <li key={line} className="flex items-start gap-2">
                    <Check className="w-4 h-4 shrink-0 text-emerald-400" />
                    {line}
                  </li>
                ))}
                {step.summary.warnings.map((line) => (
                  <li key={line} className="flex items-start gap-2 text-amber-300">
                    <AlertTriangle className="w-4 h-4 shrink-0 text-amber-400" />
                    {line}
                  </li>
                ))}
              </ul>
              <div className="shrink-0 px-5 py-3 border-t border-zinc-800 flex justify-end">
                <button
                  type="button"
                  data-initial-focus
                  onClick={onClose}
                  className="px-4 py-1.5 text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-lg transition-colors"
                >
                  Fertig
                </button>
              </div>
            </>
          )}
        </fieldset>
      </div>
    </div>
  );
};

/** Saves hosts and settings to a file and takes them over from one. */
export const BackupModal: React.FC<BackupModalProps> = ({ isOpen, ...props }) => (isOpen ? <BackupDialog {...props} /> : null);
