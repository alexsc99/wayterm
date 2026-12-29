import React, { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, X, type LucideIcon } from 'lucide-react';
import { handleModalKeys, ignoreSecondClick, useModalFocus } from './modalFocus';

interface HostDialogProps {
  icon: LucideIcon;
  title: string;
  submitLabel: string;
  isSubmitDisabled?: boolean;
  /** The dialog has no field of its own, so that Return confirms at once. */
  isQuestion?: boolean;
  /**
   * Something gets lost: the focus starts at „Abbrechen“, and Return in a field only leads to the button, so that nobody
   * confirms by accident.
   */
  isDangerous?: boolean;
  /** False if nothing was saved: the dialog stays open then. */
  onSubmit: () => Promise<boolean>;
  onClose: () => void;
  children: React.ReactNode;
}

/** Frame of the small dialogs of the host list. Escape cancels, Return confirms. */
export const HostDialog: React.FC<HostDialogProps> = ({
  icon: Icon,
  title,
  submitLabel,
  isSubmitDisabled = false,
  isQuestion = false,
  isDangerous = false,
  onSubmit,
  onClose,
  children,
}) => {
  const titleId = useId();
  const wrapperRef = useModalFocus(true);
  const [isSaving, setIsSaving] = useState(false);
  const [hasFailed, setHasFailed] = useState(false);
  const savingRef = useRef(false);
  const submitRef = useRef<HTMLButtonElement>(null);
  const isOpenRef = useRef(false);

  useEffect(() => {
    isOpenRef.current = true;
    return () => {
      isOpenRef.current = false;
    };
  }, []);

  const submit = async () => {
    if (savingRef.current || isSubmitDisabled) return;
    savingRef.current = true;
    setIsSaving(true);
    setHasFailed(false);
    const isSaved = await onSubmit();
    // Closed meanwhile: there may be another dialog by now.
    if (!isOpenRef.current) return;
    savingRef.current = false;
    setIsSaving(false);
    if (isSaved) onClose();
    else setHasFailed(true);
  };

  return createPortal(
    <div
      ref={wrapperRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      tabIndex={-1}
      className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center z-50 p-4 outline-none"
      onClickCapture={ignoreSecondClick}
      onKeyDown={(event) => handleModalKeys(event, onClose)}
    >
      <form
        aria-busy={isSaving}
        className="bg-zinc-900 border border-zinc-700 rounded-2xl w-full max-w-md max-h-full flex flex-col shadow-2xl overflow-hidden"
        onSubmit={(event) => {
          event.preventDefault();
          if (isDangerous && document.activeElement !== submitRef.current) submitRef.current?.focus();
          else void submit();
        }}
      >
        <div className="shrink-0 px-5 py-4 border-b border-zinc-800 flex items-center justify-between gap-2">
          <h3 id={titleId} className="min-w-0 font-semibold text-sm text-zinc-100 flex items-center gap-2">
            <Icon className={`w-4 h-4 shrink-0 ${isDangerous ? 'text-red-400' : 'text-blue-400'}`} />
            <span className="truncate" title={title}>{title}</span>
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
        <div className="min-h-0 overflow-y-auto p-5 space-y-3 text-xs text-zinc-300 leading-relaxed break-words">
          {children}
          {hasFailed && (
            <p role="alert" className="flex items-start gap-2 text-red-400">
              <AlertCircle className="w-4 h-4 shrink-0" />
              Das konnte nicht gespeichert werden. Es wurde nichts geändert. Versuche es noch einmal.
            </p>
          )}
        </div>
        <div className="shrink-0 mx-5 pt-3 pb-5 border-t border-zinc-800 flex items-center justify-end gap-2">
          <button
            type="button"
            data-initial-focus={isDangerous ? '' : undefined}
            onClick={onClose}
            className="px-3 py-1.5 text-xs text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 rounded-lg transition-colors"
          >
            Abbrechen
          </button>
          <button
            ref={submitRef}
            type="submit"
            disabled={isSubmitDisabled}
            data-initial-focus={isQuestion ? '' : undefined}
            className={`px-4 py-1.5 text-xs font-medium disabled:opacity-50 text-white rounded-lg transition-colors ${
              isDangerous ? 'bg-red-600 hover:bg-red-500' : 'bg-blue-600 hover:bg-blue-500'
            }`}
          >
            {isSaving ? 'Wird gespeichert …' : submitLabel}
          </button>
        </div>
      </form>
    </div>,
    document.body
  );
};
