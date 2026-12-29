import React, { useId, useState } from 'react';
import { AlertTriangle, Download, FolderOpen } from 'lucide-react';
import { countHosts, findPasswordProblem } from '../../utils/backup';
import { PasswordField } from './PasswordField';

interface BackupStartProps {
  hostCount: number;
  /** Logins that several hosts share are saved as well. */
  hasLogins: boolean;
  /** Without a password the secrets of the hosts are left out. */
  onExport: (password: string | undefined) => void;
  onChooseFile: () => void;
}

/** First page of the dialog: save to a file, or choose one to import. */
export const BackupStart: React.FC<BackupStartProps> = ({ hostCount, hasLogins, onExport, onChooseFile }) => {
  const exportHeadingId = useId();
  const importHeadingId = useId();
  const problemId = useId();
  const [withSecrets, setWithSecrets] = useState(false);
  const [password, setPassword] = useState('');
  const [repetition, setRepetition] = useState('');
  const problem = withSecrets ? findPasswordProblem(password, repetition) : null;
  const isMismatch = repetition !== '' && problem !== null;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 space-y-4">
      <form
        aria-labelledby={exportHeadingId}
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!problem) onExport(withSecrets ? password : undefined);
        }}
      >
        <h4 id={exportHeadingId} className="text-xs font-semibold text-zinc-100">Sichern</h4>
        <p className="text-xs text-zinc-400 leading-relaxed">
          Speichert {countHosts(hostCount)}{hasLogins ? ', deine Zugangsdaten' : ''} und deine Einstellungen in einer Datei: Snippets, Tab-Gruppen, Hervorhebungsregeln,
          Terminal und Erscheinungsbild. Adressen, Benutzernamen und Befehle stehen lesbar darin.
        </p>
        <label className="flex items-start gap-2 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={withSecrets}
            onChange={(e) => setWithSecrets(e.target.checked)}
            className="mt-0.5 accent-blue-500"
          />
          <span>
            <span className="block text-xs font-medium text-zinc-300">Passwörter mitsichern</span>
            <span className="block text-[11px] text-zinc-500">
              Verschlüsselt mit einem eigenen Passwort. Sonst fehlen Passwörter und Passphrasen in der Datei, und Wayterm fragt nach
              einem Import beim Verbinden danach.
            </span>
          </span>
        </label>
        {withSecrets && (
          <div className="p-3 bg-zinc-950/60 rounded-xl border border-zinc-800 space-y-2.5">
            <div className="grid grid-cols-2 gap-3">
              <PasswordField label="Passwort der Sicherung" value={password} onChange={setPassword} describedBy={problemId} />
              <PasswordField
                label="Passwort wiederholen"
                value={repetition}
                onChange={setRepetition}
                describedBy={problemId}
                isInvalid={isMismatch}
              />
            </div>
            <p id={problemId} aria-live="polite" className={`text-[11px] ${isMismatch ? 'text-amber-300' : 'text-zinc-400'}`}>
              {problem ?? 'Das Passwort passt.'}
            </p>
            <p className="flex items-start gap-1.5 text-[11px] text-amber-300">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
              <span>
                Merk dir dieses Passwort. Niemand kann es wiederherstellen, und ohne es sind die Passwörter in der Datei verloren.
              </span>
            </p>
          </div>
        )}
        <button
          type="submit"
          disabled={problem !== null}
          className="flex items-center gap-1.5 px-4 py-1.5 text-xs font-medium bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white rounded-lg transition-colors"
        >
          <Download className="w-3.5 h-3.5" />
          Sicherung speichern …
        </button>
      </form>

      <section aria-labelledby={importHeadingId} className="space-y-3 border-t border-zinc-800 pt-4">
        <h4 id={importHeadingId} className="text-xs font-semibold text-zinc-100">Importieren</h4>
        <p className="text-xs text-zinc-400 leading-relaxed">
          Du siehst erst, was in der Datei steht, und entscheidest dann, was du übernimmst.
        </p>
        <button
          type="button"
          onClick={onChooseFile}
          className="flex items-center gap-1.5 px-3 py-1.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-medium rounded-lg transition-colors"
        >
          <FolderOpen className="w-3.5 h-3.5" />
          Datei auswählen …
        </button>
      </section>
    </div>
  );
};
