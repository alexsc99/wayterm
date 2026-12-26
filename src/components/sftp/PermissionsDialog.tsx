import React, { useState } from 'react';
import { LockKeyhole } from 'lucide-react';
import type { RemoteFileItem, SSHHost } from '../../types';
import { countFiles } from '../../utils/fileList';
import { unambiguousText } from '../../utils/unambiguousText';
import {
  commonPermissions,
  hasSpecialBits,
  locksFolder,
  parsePermissionNumber,
  PERMISSION_CLASSES,
  PERMISSION_RIGHTS,
  permissionChanges,
  permissionLetters,
  permissionNumber,
  togglePermission,
  type PermissionChoice,
} from '../../utils/permissions';
import { FileDialog } from './FileDialog';

interface PermissionsDialogProps {
  host: SSHHost;
  files: RemoteFileItem[];
  /** One call for each mode that files get. */
  onApply: (changes: { mode: number; paths: string[] }[], isRecursive: boolean) => void;
  onClose: () => void;
}

export const PermissionsDialog: React.FC<PermissionsDialogProps> = ({ host, files, onApply, onClose }) => {
  const [choice, setChoice] = useState<PermissionChoice>(() => commonPermissions(files));
  /** What was typed as long as it is no complete number. */
  const [draft, setDraft] = useState<string | null>(null);
  const [isRecursive, setIsRecursive] = useState(false);

  const hasFolder = files.some(({ isDirectory }) => isDirectory);
  const hasLink = files.some(({ isSymlink }) => isSymlink);
  const isMixed = choice.mixed !== 0;
  // What is inside of a folder can have any permissions, so nothing can stay as it is.
  const isUndecided = isRecursive && isMixed;

  const choose = (next: PermissionChoice) => {
    setChoice(next);
    setDraft(null);
  };

  return (
    <FileDialog
      icon={LockKeyhole}
      title={`Rechte: ${files.length === 1 ? unambiguousText(files[0].name) : countFiles(files)}`}
      host={host}
      submitLabel="Übernehmen"
      isSubmitDisabled={isUndecided || draft !== null}
      onSubmit={() => onApply(permissionChanges(files, choice), isRecursive)}
      onClose={onClose}
    >
      <table className="w-full">
        <thead>
          <tr className="text-zinc-400">
            <td />
            {PERMISSION_RIGHTS.map(({ name }) => (
              <th key={name} scope="col" className="pb-1 font-normal text-center">{name}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {PERMISSION_CLASSES.map(({ name: who, shift }) => (
            <tr key={who} className="border-t border-zinc-800">
              <th scope="row" className="py-1.5 font-medium text-left text-zinc-200">{who}</th>
              {PERMISSION_RIGHTS.map(({ name: right, bit }) => {
                const value = bit << shift;
                return (
                  <td key={right} className="py-1.5 text-center">
                    <input
                      type="checkbox"
                      ref={(input) => {
                        if (input) input.indeterminate = (choice.mixed & value) !== 0;
                      }}
                      data-initial-focus={value === 0o400 ? '' : undefined}
                      checked={(choice.mode & value) !== 0}
                      onChange={() => choose(togglePermission(choice, value))}
                      aria-label={`${who}: ${right}`}
                      className="accent-blue-500 align-middle"
                    />
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>

      <label className="flex items-center gap-2">
        <span className="text-zinc-200">Als Zahl</span>
        <input
          type="text"
          inputMode="numeric"
          maxLength={4}
          value={draft ?? permissionNumber(choice)}
          placeholder={isMixed ? '–' : ''}
          aria-invalid={draft !== null}
          onChange={(event) => {
            const mode = parsePermissionNumber(event.target.value);
            if (mode === null) setDraft(event.target.value);
            else choose({ mode, mixed: 0 });
          }}
          className={`w-16 bg-zinc-950 border rounded-lg px-2 py-1 font-mono text-center text-zinc-100 focus:outline-none focus:border-blue-500 ${
            draft === null ? 'border-zinc-700' : 'border-red-500/60'
          }`}
        />
        <span aria-hidden className="font-mono text-zinc-400">{permissionLetters(choice)}</span>
      </label>
      {draft !== null && <p role="alert" className="text-red-400">Drei Ziffern von 0 bis 7, zum Beispiel 644.</p>}

      {hasFolder && (
        <div className="space-y-1">
          <label className="flex items-center gap-2 text-zinc-200 cursor-pointer">
            <input
              type="checkbox"
              checked={isRecursive}
              onChange={(event) => setIsRecursive(event.target.checked)}
              className="accent-blue-500"
            />
            Auch für alle Inhalte
          </label>
          {isRecursive && (
            <p className="text-zinc-400">
              Gilt für alles, was in den Ordnern liegt. Ordner bleiben dabei zugänglich: Wer lesen darf, darf sie auch öffnen.
            </p>
          )}
        </div>
      )}

      {hasLink && <p className="text-zinc-400">Bei Verknüpfungen ändern sich die Rechte des Ziels.</p>}
      {files.some(hasSpecialBits) && <p className="text-zinc-400">Sonderrechte (setuid, setgid, Sticky-Bit) bleiben erhalten.</p>}
      {isUndecided ? (
        <p className="text-amber-300">Kästchen mit Strich sind noch offen. Lege für die Inhalte alle Rechte fest.</p>
      ) : (
        isMixed && <p className="text-zinc-400">Kästchen mit Strich unterscheiden sich zwischen den Einträgen und bleiben, wie sie sind.</p>
      )}
      {!isRecursive && locksFolder(files, choice) && (
        <p className="text-amber-300">Ohne „Ausführen“ kann der Eigentümer einen Ordner nicht mehr öffnen.</p>
      )}
    </FileDialog>
  );
};
