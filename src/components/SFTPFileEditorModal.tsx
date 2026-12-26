import React, { useState, useRef } from 'react';
import { FileText, Save, X, Check, AlertCircle, RefreshCw } from 'lucide-react';
import { handleModalKeys } from './hosts/modalFocus';
import { ProductionBadge } from './hosts/ProductionBadge';
import { hasCommandKey, shortcutName } from '../utils/shortcuts';

interface SFTPFileEditorModalProps {
  onClose: () => void;
  fileName: string;
  filePath: string;
  /** Read once when the editor opens; mount a new instance (`key`) for another file. */
  initialContent: string;
  onSave: (newContent: string) => Promise<void>;
  /** Why the file is shown without editing; undefined = editable. */
  readOnlyReason?: string;
  /** The file is on a production server. */
  isProduction?: boolean;
}

export const SFTPFileEditorModal: React.FC<SFTPFileEditorModalProps> = ({
  onClose,
  fileName,
  filePath,
  initialContent,
  onSave,
  readOnlyReason,
  isProduction = false,
}) => {
  // A textarea only hands out LF. Files that use CRLF throughout get it back when saving.
  const [usesCrlf] = useState(() => initialContent.includes('\r\n') && !/(^|[^\r])\n/.test(initialContent));
  const [content, setContent] = useState(() => initialContent.replace(/\r\n?/g, '\n'));
  const [savedContent, setSavedContent] = useState(content);
  const [isSaving, setIsSaving] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmingClose, setConfirmingClose] = useState(false);
  const gutterRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // Text of a ⌘S pressed while a save is still running; it is saved right after that.
  const queuedSaveRef = useRef<string | null>(null);
  const hasChanges = content !== savedContent;

  const handleSave = async (): Promise<boolean> => {
    if (readOnlyReason) return false;
    if (isSaving) {
      queuedSaveRef.current = content;
      return false;
    }
    if (!hasChanges) return false;
    setError(null);
    setIsSaving(true);
    try {
      let saved = savedContent;
      let next: string | null = content;
      while (next !== null && next !== saved) {
        queuedSaveRef.current = null;
        await onSave(usesCrlf ? next.replace(/\n/g, '\r\n') : next);
        // Text typed while saving differs from this and stays marked as changed.
        setSavedContent(next);
        saved = next;
        next = queuedSaveRef.current;
      }
      setSaveSuccess(true);
      setTimeout(() => setSaveSuccess(false), 2500);
      return true;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(`Speichern fehlgeschlagen: ${msg}`);
      return false;
    } finally {
      setIsSaving(false);
    }
  };

  const requestClose = () => {
    if (hasChanges) setConfirmingClose(true);
    else onClose();
  };

  const continueEditing = () => {
    setConfirmingClose(false);
    textareaRef.current?.focus();
  };

  const discardChanges = () => {
    queuedSaveRef.current = null;
    onClose();
  };

  const handleSaveAndClose = async () => {
    if (!hasChanges || (await handleSave())) onClose();
    else continueEditing();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    if (hasCommandKey(e) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void handleSave();
    }
    handleModalKeys(e, requestClose);
  };

  const handleTab = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // ⇧Tab is the way out of the text.
    if (e.key !== 'Tab' || e.shiftKey || readOnlyReason) return;
    e.preventDefault();
    e.stopPropagation();
    const target = e.currentTarget;
    const start = target.selectionStart;
    const end = target.selectionEnd;
    setContent(content.substring(0, start) + '  ' + content.substring(end));
    requestAnimationFrame(() => {
      target.selectionStart = target.selectionEnd = start + 2;
    });
  };

  const lines = content.split('\n');
  const lineCount = lines.length;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`${fileName} bearbeiten`}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4 outline-none"
    >
      <div className="relative bg-zinc-900 border border-zinc-800 rounded-2xl w-full max-w-4xl h-[85vh] shadow-2xl overflow-hidden flex flex-col animate-in fade-in zoom-in-95 duration-150">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3 border-b border-zinc-800 bg-zinc-950/60">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-blue-500/10 border border-blue-500/20 flex items-center justify-center text-blue-400 shrink-0">
              <FileText className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="font-semibold text-xs text-zinc-100 truncate">{fileName}</span>
                {isProduction && <ProductionBadge />}
                {hasChanges && (
                  <span className="px-1.5 py-0.5 rounded text-[10px] bg-amber-500/20 text-amber-400 border border-amber-500/30">
                    Geändert
                  </span>
                )}
                {saveSuccess && !hasChanges && (
                  <span className="px-1.5 py-0.5 rounded text-[10px] bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 flex items-center gap-1">
                    <Check className="w-3 h-3" /> Gespeichert
                  </span>
                )}
              </div>
              <div className="text-[11px] font-mono text-zinc-500 truncate max-w-lg">{filePath}</div>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={() => void handleSave()}
              disabled={isSaving || Boolean(readOnlyReason) || !hasChanges}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
                hasChanges
                  ? 'bg-blue-600 hover:bg-blue-500 text-white shadow-sm'
                  : 'bg-zinc-800 text-zinc-500 cursor-not-allowed'
              }`}
              title={`Speichern (${shortcutName('⌘S')})`}
            >
              {isSaving ? (
                <RefreshCw className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Save className="w-3.5 h-3.5" />
              )}
              <span>Speichern</span>
              <span className="text-[10px] opacity-70 font-mono ml-0.5">{shortcutName('⌘S')}</span>
            </button>

            <button
              onClick={requestClose}
              className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 transition-colors cursor-pointer"
              title="Schließen (Esc)"
              aria-label="Schließen"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Error Banner */}
        {error && (
          <div className="px-4 py-2 bg-red-950/50 border-b border-red-500/30 text-xs text-red-300 flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {readOnlyReason && (
          <div className="px-4 py-2 bg-amber-500/10 border-b border-amber-500/20 text-xs text-amber-300 flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-amber-400 shrink-0" />
            <span>{readOnlyReason}</span>
          </div>
        )}

        {/* Editor Body */}
        <div className="flex-1 flex overflow-hidden bg-zinc-950 relative font-mono text-xs">
          {/* Line Numbers Gutter */}
          <div
            ref={gutterRef}
            className="w-12 pt-3 pb-8 px-2 bg-zinc-950 border-r border-zinc-800/80 text-zinc-600 select-none text-right font-mono overflow-hidden"
          >
            {lines.slice(0, 5000).map((_, i) => (
              <div key={i} className="leading-5 h-5 text-[11px]">
                {i + 1}
              </div>
            ))}
          </div>

          {/* Text Area */}
          <textarea
            ref={textareaRef}
            autoFocus
            value={content}
            readOnly={Boolean(readOnlyReason) || confirmingClose}
            onChange={(e) => setContent(e.target.value)}
            onKeyDown={handleTab}
            onScroll={(e) => {
              if (gutterRef.current) gutterRef.current.scrollTop = e.currentTarget.scrollTop;
            }}
            spellCheck={false}
            aria-label="Inhalt der Datei"
            className="flex-1 p-3 bg-transparent text-zinc-200 focus-visible:outline-none resize-none leading-5 font-mono overflow-y-auto whitespace-pre tab-2"
          />
        </div>

        {/* Footer */}
        <div className="px-4 py-2 bg-zinc-950 border-t border-zinc-800 text-[11px] font-mono text-zinc-500 flex items-center justify-between select-none">
          <div className="flex items-center gap-3">
            <span>{lineCount} Zeilen</span>
            <span>&bull;</span>
            <span>{content.length} Zeichen</span>
            <span>&bull;</span>
            <span>{readOnlyReason ? 'Nur Ansicht' : usesCrlf ? 'UTF-8, CRLF' : 'UTF-8'}</span>
          </div>

          <div className="flex items-center gap-2 text-zinc-400">
            <span>Tab = 2 Leerzeichen</span>
            <span>&bull;</span>
            <span>{shortcutName('⌘S')} zum Speichern</span>
          </div>
        </div>

        {/* Unsaved Changes */}
        {confirmingClose && (
          <div className="absolute inset-0 z-10 bg-black/60 flex items-center justify-center p-4">
            <div
              role="alertdialog"
              aria-labelledby="sftp-editor-unsaved"
              onKeyDown={(e) => handleModalKeys(e, continueEditing)}
              className="bg-zinc-900 border border-zinc-700 rounded-2xl w-full max-w-md shadow-2xl p-5 space-y-4"
            >
              <p id="sftp-editor-unsaved" className="text-xs text-zinc-300 leading-relaxed">
                <span className="font-mono font-semibold text-zinc-100">{fileName}</span> enthält
                Änderungen, die noch nicht gespeichert sind.
              </p>
              <div className="flex items-center justify-end gap-2 pt-2 border-t border-zinc-800">
                <button
                  type="button"
                  onClick={discardChanges}
                  className="px-3 py-1.5 text-xs text-red-300 hover:text-red-200 hover:bg-red-500/10 rounded-lg transition-colors mr-auto"
                >
                  Verwerfen
                </button>
                <button
                  type="button"
                  onClick={continueEditing}
                  className="px-3 py-1.5 text-xs text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 rounded-lg transition-colors"
                >
                  Weiter bearbeiten
                </button>
                <button
                  type="button"
                  autoFocus
                  disabled={isSaving}
                  onClick={() => void handleSaveAndClose()}
                  className="px-4 py-1.5 bg-blue-600 hover:bg-blue-500 text-white text-xs font-medium rounded-lg transition-colors shadow-sm disabled:opacity-40"
                >
                  Speichern und schließen
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
