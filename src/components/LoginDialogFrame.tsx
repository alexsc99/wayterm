import React from 'react';
import { AlertCircle, Server, X, type LucideIcon } from 'lucide-react';
import type { SSHHost } from '../types';

interface LoginDialogFrameProps {
  icon: LucideIcon;
  title: string;
  /** Account that logs in. */
  host: Pick<SSHHost, 'username' | 'hostname' | 'port'>;
  /** What a jump host is needed for. */
  purpose?: string;
  cancelLabel?: string;
  /** Without it there is nothing to confirm. */
  submitLabel?: string;
  isSubmitDisabled?: boolean;
  onCancel: () => void;
  onSubmit: () => void;
  children: React.ReactNode;
}

/** Tab goes round in the dialog: outside of it Escape would not cancel any more. */
function keepFocusInside(event: React.KeyboardEvent<HTMLElement>): void {
  const { target, currentTarget: dialog, shiftKey } = event;
  const controls = dialog.querySelectorAll<HTMLElement>('button:enabled, input');
  const [first, last] = [controls[0], controls[controls.length - 1]];
  const isLeaving = shiftKey ? target === first || target === dialog : target === last;
  if (!isLeaving) return;
  event.preventDefault();
  (shiftKey ? last : first).focus();
}

/** Common look of the dialogs that ask during a login. Escape cancels, Return confirms. */
export const LoginDialogFrame: React.FC<LoginDialogFrameProps> = ({
  icon: Icon,
  title,
  host,
  purpose,
  cancelLabel = 'Abbrechen',
  submitLabel,
  isSubmitDisabled,
  onCancel,
  onSubmit,
  children,
}) => (
  <div
    role="dialog"
    aria-modal="true"
    aria-labelledby="login-dialog-title"
    tabIndex={-1}
    // Above other dialogs and the toasts, which would cover the buttons in a small window.
    className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center z-[60] p-4 outline-none"
    onKeyDown={(e) => {
      if (e.key === 'Escape') onCancel();
      if (e.key === 'Tab') keepFocusInside(e);
    }}
  >
    <div className="bg-zinc-900 border border-zinc-700 rounded-2xl w-full max-w-sm max-h-full flex flex-col shadow-2xl overflow-hidden">
      <div className="shrink-0 px-5 py-4 border-b border-zinc-800 flex items-center justify-between gap-2">
        <h3 id="login-dialog-title" className="min-w-0 font-semibold text-sm text-zinc-100 flex items-center gap-2">
          <Icon className="w-4 h-4 shrink-0 text-blue-400" />
          <span className="truncate">{title}</span>
        </h3>
        <button
          type="button"
          aria-label="Schließen"
          onClick={onCancel}
          className="shrink-0 p-1 hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 rounded-md"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="shrink-0 px-5 pt-5 flex items-center gap-2">
        <div className="w-6 h-6 shrink-0 rounded bg-blue-500/10 flex items-center justify-center text-blue-400">
          <Server className="w-3.5 h-3.5" />
        </div>
        <div className="min-w-0">
          <p className="text-xs font-mono text-zinc-200 break-all">
            {host.username}@{host.hostname}:{host.port}
          </p>
          {purpose && <p className="text-xs text-zinc-400 break-words">{purpose}</p>}
        </div>
      </div>

      <form
        className="min-h-0 flex flex-col"
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit();
        }}
      >
        <div className="min-h-0 overflow-y-auto px-5 py-4 space-y-4">{children}</div>
        <div className="shrink-0 mx-5 pt-3 pb-5 border-t border-zinc-800 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="px-3 py-1.5 text-xs text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 rounded-lg transition-colors"
          >
            {cancelLabel}
          </button>
          {submitLabel && (
            <button
              type="submit"
              disabled={isSubmitDisabled}
              className="px-4 py-1.5 text-xs font-medium bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white rounded-lg transition-colors"
            >
              {submitLabel}
            </button>
          )}
        </div>
      </form>
    </div>
  </div>
);

/** What went wrong with the login. */
export const LoginDialogError: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div role="alert" className="p-2.5 rounded-lg bg-red-500/10 border border-red-500/20 flex items-start gap-2 text-xs text-red-300">
    <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
    <div>{children}</div>
  </div>
);

/** The words of a server, never to be taken for those of Wayterm. */
export const ServerText: React.FC<{ text: string }> = ({ text }) => (
  <div>
    <p className="text-xs font-medium text-zinc-400 mb-1">Nachricht des Servers</p>
    <pre className="max-h-48 overflow-y-auto rounded-lg bg-zinc-950 border border-zinc-800 p-2.5 text-xs text-zinc-300 whitespace-pre-wrap break-words select-text">
      {text}
    </pre>
  </div>
);
