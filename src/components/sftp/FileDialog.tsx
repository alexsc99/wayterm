import React, { useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { X, type LucideIcon } from 'lucide-react';
import type { SSHHost } from '../../types';
import { hostName } from '../../utils/hostGroups';
import { handleModalKeys } from '../hosts/modalFocus';
import { ProductionBadge } from '../hosts/ProductionBadge';

interface FileDialogProps {
  icon: LucideIcon;
  title: string;
  host: SSHHost;
  submitLabel: string;
  isSubmitDisabled?: boolean;
  isDangerous?: boolean;
  onSubmit: () => void;
  /** Also has to put the focus back into the list: the button that has opened the dialog can be disabled by now. */
  onClose: () => void;
  children: React.ReactNode;
}

/** Frame of the dialogs of the file manager. The focus starts at `data-initial-focus`, in dangerous ones at „Abbrechen“. */
export const FileDialog: React.FC<FileDialogProps> = ({
  icon: Icon,
  title,
  host,
  submitLabel,
  isSubmitDisabled = false,
  isDangerous = false,
  onSubmit,
  onClose,
  children,
}) => {
  const titleId = useId();
  const wrapperRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    wrapperRef.current?.querySelector<HTMLElement>('[data-initial-focus]')?.focus();
  }, []);

  return createPortal(
    <div
      ref={wrapperRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      tabIndex={-1}
      className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center z-50 p-4 outline-none"
      onKeyDown={(event) => handleModalKeys(event, onClose)}
    >
      <form
        className="bg-zinc-900 border border-zinc-700 rounded-2xl w-full max-w-md max-h-full flex flex-col shadow-2xl overflow-hidden"
        onSubmit={(event) => {
          event.preventDefault();
          if (!isSubmitDisabled) onSubmit();
        }}
      >
        <div className="shrink-0 px-5 py-4 border-b border-zinc-800 flex items-center justify-between gap-2">
          <h3 id={titleId} className="min-w-0 font-semibold text-sm text-zinc-100 flex items-center gap-2">
            <Icon aria-hidden className={`w-4 h-4 shrink-0 ${isDangerous ? 'text-red-400' : 'text-blue-400'}`} />
            <span className="truncate">{title}</span>
          </h3>
          <button
            type="button"
            aria-label="Schließen"
            onClick={onClose}
            className="shrink-0 p-1 hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 rounded-md"
          >
            <X aria-hidden className="w-4 h-4" />
          </button>
        </div>
        <div className="min-h-0 overflow-y-auto p-5 space-y-4 text-xs text-zinc-300 leading-relaxed">
          <p className="flex items-center gap-2 min-w-0">
            <span className="shrink-0 text-zinc-400">Server:</span>
            <span className="truncate text-zinc-100" title={`${host.username}@${host.hostname}`}>{hostName(host)}</span>
            {host.isProduction && <ProductionBadge />}
          </p>
          {children}
        </div>
        <div className="shrink-0 mx-5 pt-3 pb-5 border-t border-zinc-800 flex items-center justify-end gap-2">
          <button
            type="button"
            // Return must not delete anything right after the dialog has opened.
            data-initial-focus={isDangerous ? '' : undefined}
            onClick={onClose}
            className="px-3 py-1.5 text-xs text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 rounded-lg transition-colors"
          >
            Abbrechen
          </button>
          <button
            type="submit"
            disabled={isSubmitDisabled}
            className={`px-4 py-1.5 text-xs font-medium disabled:opacity-40 text-white rounded-lg transition-colors shadow-sm ${
              isDangerous ? 'bg-red-600 hover:bg-red-500' : 'bg-blue-600 hover:bg-blue-500'
            }`}
          >
            {submitLabel}
          </button>
        </div>
      </form>
    </div>,
    document.body
  );
};
