import React from 'react';
import { AlertCircle } from 'lucide-react';
import type { SSHHost } from '../types';
import { hostName } from '../utils/hostGroups';
import { handleModalKeys } from './hosts/modalFocus';
import { ProductionBadge } from './hosts/ProductionBadge';

export type OverwriteChoice = 'overwrite' | 'skip' | 'cancel';

interface OverwriteConfirmModalProps {
  targetDirectory: string;
  existingNames: string[];
  /** How many of the items do not exist at the target yet. */
  newCount: number;
  /** Target on a server that cannot be asked what is there. The names are of no meaning then. */
  uncheckedTarget?: string;
  /** Server the target is on. Needed if the question can come while something else is on the screen. */
  server?: Pick<SSHHost, 'label' | 'hostname' | 'isProduction'>;
  onChoose: (choice: OverwriteChoice) => void;
}

const MAX_LISTED_NAMES = 6;

/** Whoever is typing somewhere else meanwhile, in a terminal or a login dialog, goes on there. */
const takeFocus = (button: HTMLButtonElement | null): void => {
  if (!document.activeElement?.matches('input, textarea')) button?.focus();
};

/** Asks before a transfer replaces something that already exists at the target, or that might. */
export const OverwriteConfirmModal: React.FC<OverwriteConfirmModalProps> = ({
  targetDirectory,
  existingNames,
  newCount,
  uncheckedTarget,
  server,
  onChoose,
}) => (
  <div
    className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center z-50 p-4"
    onKeyDown={(event) => handleModalKeys(event, () => onChoose('cancel'))}
  >
    <div
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="overwrite-title"
      aria-describedby="overwrite-text"
      className="bg-zinc-900 border border-zinc-700 rounded-2xl w-full max-w-md shadow-2xl overflow-hidden"
    >
      <div className="px-5 py-4 border-b border-zinc-800 flex items-center gap-2">
        <div className="w-8 h-8 rounded-lg bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-400">
          <AlertCircle className="w-4 h-4" />
        </div>
        <h3 id="overwrite-title" className="font-semibold text-sm text-zinc-100">
          {uncheckedTarget ? 'Ziel nicht geprüft' : 'Am Ziel bereits vorhanden'}
        </h3>
        {server?.isProduction && <ProductionBadge />}
      </div>
      <div className="p-5 space-y-4">
        {uncheckedTarget ? (
          <p id="overwrite-text" className="text-xs text-zinc-300 leading-relaxed">
            Der Server gibt keine Auskunft, ob es <span className="font-mono text-zinc-100 break-all">{uncheckedTarget}</span> schon
            gibt. Vorhandene Dateien mit gleichem Namen würden ersetzt.
          </p>
        ) : (
          <>
            <p id="overwrite-text" className="text-xs text-zinc-300 leading-relaxed">
              In <span className="font-mono text-zinc-100 break-all">{targetDirectory}</span>{' '}
              {server && <>auf <span className="text-zinc-100 break-words">„{hostName(server)}“</span> </>}
              {existingNames.length === 1 ? 'gibt es bereits:' : `gibt es bereits ${existingNames.length} Einträge:`}
            </p>
            <ul className="text-xs font-mono text-zinc-100 space-y-1">
              {existingNames.slice(0, MAX_LISTED_NAMES).map((name) => (
                <li key={name} className="truncate" title={name}>
                  {name}
                </li>
              ))}
              {existingNames.length > MAX_LISTED_NAMES && (
                <li className="text-zinc-400">… und {existingNames.length - MAX_LISTED_NAMES} weitere</li>
              )}
            </ul>
            <p className="text-xs text-zinc-400 leading-relaxed">
              Überschreiben ersetzt vorhandene Dateien. Bei Ordnern betrifft das nur Dateien mit gleichem Namen.
            </p>
          </>
        )}
        <div className="flex items-center justify-end gap-2 pt-2 border-t border-zinc-800">
          <button
            type="button"
            ref={takeFocus}
            onClick={() => onChoose('cancel')}
            className="px-3 py-1.5 text-xs text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 rounded-lg transition-colors"
          >
            Abbrechen
          </button>
          {newCount > 0 && (
            <button
              type="button"
              onClick={() => onChoose('skip')}
              className="px-3 py-1.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-medium rounded-lg transition-colors"
            >
              Nur neue übertragen ({newCount})
            </button>
          )}
          <button
            type="button"
            onClick={() => onChoose('overwrite')}
            className="px-4 py-1.5 bg-red-600 hover:bg-red-500 text-white text-xs font-medium rounded-lg transition-colors shadow-sm"
          >
            {uncheckedTarget ? 'Trotzdem übertragen' : 'Überschreiben'}
          </button>
        </div>
      </div>
    </div>
  </div>
);
