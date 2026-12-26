import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import type { SSHHost } from '../../types';
import { hostName } from '../../utils/hostGroups';
import { ProductionBadge } from '../hosts/ProductionBadge';

interface MonitorDialogProps {
  title: string;
  /** Server that it is about. */
  host: SSHHost;
  /** Width and height. */
  className: string;
  onClose: () => void;
  /** The element with `data-initial-focus` gets the focus. */
  children: React.ReactNode;
}

/** Tab goes round in the dialog: outside of it Escape would not close it any more. */
function keepFocusInside(event: React.KeyboardEvent<HTMLElement>): void {
  const { target, currentTarget: dialog, shiftKey } = event;
  const controls = dialog.querySelectorAll<HTMLElement>('button:enabled, [tabindex="0"]');
  const [first, last] = [controls[0], controls[controls.length - 1]];
  const isLeaving = shiftKey ? target === first || target === dialog : target === last;
  if (!isLeaving) return;
  event.preventDefault();
  (shiftKey ? last : first).focus();
}

/** Common look of the dialogs of the server overview. Escape closes, and the focus goes back to where it was. */
export const MonitorDialog: React.FC<MonitorDialogProps> = ({ title, host, className, onClose, children }) => {
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const former = document.activeElement;
    // The button that has opened the dialog may be gone afterwards.
    const surroundings = former?.closest<HTMLElement>('[data-server-monitor]');
    const dialog = dialogRef.current;
    (dialog?.querySelector<HTMLElement>('[data-initial-focus]') ?? dialog)?.focus();
    return () => {
      if (former instanceof HTMLElement) former.focus();
      if (document.activeElement !== former) surroundings?.focus();
    };
  }, []);

  return createPortal(
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="monitor-dialog-title"
      tabIndex={-1}
      className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center z-50 p-4 outline-none"
      onKeyDown={(event) => {
        // Shortcuts of the terminal behind it have to stay quiet.
        event.stopPropagation();
        if (event.key === 'Escape') onClose();
        if (event.key === 'Tab') keepFocusInside(event);
      }}
    >
      <div className={`bg-zinc-900 border border-zinc-700 rounded-2xl w-full flex flex-col shadow-2xl overflow-hidden ${className}`}>
        <div className="shrink-0 px-5 py-4 border-b border-zinc-800 flex items-center gap-2">
          <h3 id="monitor-dialog-title" className="min-w-0 truncate font-semibold text-sm text-zinc-100" title={title}>{title}</h3>
          <span className="min-w-0 max-w-[40%] truncate text-xs text-zinc-400" title={hostName(host)}>auf {hostName(host)}</span>
          {host.isProduction && <ProductionBadge />}
          <button
            type="button"
            aria-label="Schließen"
            onClick={onClose}
            className="ml-auto shrink-0 p-1 hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 rounded-md"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
};
