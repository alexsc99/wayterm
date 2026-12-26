import React, { useId } from 'react';
import { AlertTriangle } from 'lucide-react';
import type { SSHHost } from '../../types';
import { countServers } from '../../utils/hostCommandRun';
import { handleModalKeys, useModalFocus } from '../hosts/modalFocus';
import { HostName } from './HostName';

interface ProductionConfirmModalProps {
  /** All servers that the command is about to run on. */
  hosts: SSHHost[];
  command: string;
  onConfirm: () => void;
  onCancel: () => void;
}

/** Asks before a command runs on production servers. */
export const ProductionConfirmModal: React.FC<ProductionConfirmModalProps> = ({ hosts, command, onConfirm, onCancel }) => {
  const titleId = useId();
  const wrapperRef = useModalFocus(true);
  const production = hosts.filter(({ isProduction }) => isProduction);

  return (
    <div
      ref={wrapperRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      tabIndex={-1}
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 outline-none"
      onKeyDown={(e) => handleModalKeys(e, onCancel)}
    >
      <div className="w-full max-w-lg max-h-full flex flex-col bg-zinc-900 border border-zinc-700 rounded-2xl shadow-2xl overflow-hidden">
        <div className="shrink-0 px-5 py-4 border-b border-zinc-800 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 text-red-400" />
          <h3 id={titleId} className="font-semibold text-sm text-zinc-100">
            {production.length === 1 ? 'Auf einem Produktivserver ausführen?' : 'Auf Produktivservern ausführen?'}
          </h3>
        </div>
        <div className="min-h-0 overflow-y-auto p-5 space-y-3 text-xs text-zinc-300">
          <p>
            {hosts.length === production.length
              ? `Der Befehl soll auf ${hosts.length === 1 ? 'diesem Server' : 'diesen Servern'} laufen:`
              : `Der Befehl soll auf ${countServers(hosts.length)} laufen, davon ${production.length === 1 ? 'ist einer ein Produktivserver' : `sind ${production.length} Produktivserver`}:`}
          </p>
          <ul aria-label="Produktivserver" className="max-h-40 overflow-y-auto space-y-1 text-zinc-100">
            {production.map((host) => <li key={host.id}><HostName host={host} /></li>)}
          </ul>
          <pre className="max-h-40 overflow-auto bg-zinc-950 border border-zinc-800 rounded-lg p-2.5 text-[11px] font-mono text-zinc-200 whitespace-pre-wrap break-words select-text">
            {command}
          </pre>
        </div>
        <div className="shrink-0 px-5 py-3 border-t border-zinc-800 flex items-center justify-end gap-2">
          <button
            type="button"
            data-initial-focus
            onClick={onCancel}
            className="px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800 border border-zinc-700 rounded-lg transition-colors"
          >
            Abbrechen
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className="px-3 py-1.5 text-xs font-medium bg-red-600 hover:bg-red-500 text-white rounded-lg transition-colors"
          >
            Auf {countServers(hosts.length)} ausführen
          </button>
        </div>
      </div>
    </div>
  );
};
