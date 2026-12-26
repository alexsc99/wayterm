import React, { useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import { quoteNames } from '../utils/hostMarks';
import { handleModalKeys, useModalFocus } from './hosts/modalFocus';

interface MultilinePasteModalProps {
  text: string;
  /** Names of the production servers that would get the text. For them the question cannot be switched off. */
  productionServers: string[];
  onConfirm: (disableWarning: boolean) => void;
  onCancel: () => void;
}

export const MultilinePasteModal: React.FC<MultilinePasteModalProps> = ({
  text,
  productionServers,
  onConfirm,
  onCancel,
}) => {
  const [disableWarning, setDisableWarning] = useState(false);
  const wrapperRef = useModalFocus(true);
  const isProduction = productionServers.length > 0;
  // The last line usually ends with a line break, after which there is no other one.
  const lines = text.replace(/[\r\n]+$/, '').split(/\r\n|\r|\n/);
  const preview = lines.slice(0, 8).join('\n');

  return (
    <div
      ref={wrapperRef}
      role="dialog"
      aria-modal="true"
      aria-label="Mehrzeiligen Text einfügen"
      // Takes the focus after a click on the text. Without it the keys would work in the window behind the dialog.
      tabIndex={-1}
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 outline-none"
      onKeyDown={(event) => handleModalKeys(event, onCancel)}
    >
      <div className={`w-full max-w-lg bg-zinc-900 border rounded-2xl shadow-2xl p-4 space-y-3 ${isProduction ? 'border-red-500' : 'border-zinc-700'}`}>
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5 min-w-0">
            <div className={`shrink-0 p-2 rounded-lg border ${isProduction ? 'bg-red-500/15 text-red-400 border-red-500/30' : 'bg-amber-500/15 text-amber-400 border-amber-500/30'}`}>
              <AlertTriangle className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-zinc-100">
                {isProduction ? 'Mehrzeiligen Text auf einem Produktivserver einfügen?' : 'Mehrzeiligen Text einfügen?'}
              </h3>
              {isProduction && (
                <p className="text-xs text-red-300 break-words">
                  Der Text geht an {quoteNames(productionServers)}.
                </p>
              )}
              <p className="text-xs text-zinc-400">
                Die Zwischenablage enthält {lines.length === 1 ? 'eine Zeile mit Zeilenumbruch' : `${lines.length} Zeilen`}. Zeilenumbrüche
                können Befehle sofort ausführen.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onCancel}
            aria-label="Schließen"
            className="shrink-0 p-1 rounded text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <pre className="max-h-44 overflow-auto bg-zinc-950 border border-zinc-800 rounded-lg p-2.5 text-[11px] font-mono text-zinc-300 whitespace-pre-wrap break-all">
          {preview}
          {lines.length > 8 ? `\n… (+${lines.length - 8} weitere Zeilen)` : ''}
        </pre>

        <div className="flex items-center justify-between gap-3 pt-1">
          {isProduction ? (
            <p className="min-w-0 text-xs text-zinc-400">Bei Produktivservern wird immer gefragt.</p>
          ) : (
            <label className="flex items-center gap-2 text-xs text-zinc-400 cursor-pointer">
              <input
                type="checkbox"
                checked={disableWarning}
                onChange={(e) => setDisableWarning(e.target.checked)}
                className="accent-blue-500"
              />
              Warnung künftig deaktivieren
            </label>
          )}
          <div className="shrink-0 flex items-center gap-2">
            <button
              type="button"
              onClick={onCancel}
              // Return must not be enough to run something on a production server.
              data-initial-focus={isProduction ? '' : undefined}
              className="px-3 py-1.5 rounded-lg text-xs text-zinc-300 hover:bg-zinc-800 border border-zinc-700"
            >
              Abbrechen
            </button>
            <button
              type="button"
              onClick={() => onConfirm(disableWarning)}
              data-initial-focus={isProduction ? undefined : ''}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium text-white ${isProduction ? 'bg-red-600 hover:bg-red-500' : 'bg-amber-600 hover:bg-amber-500'}`}
            >
              Trotzdem einfügen
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
