import React from 'react';
import type { SSHHost } from '../../types';
import type { ServerContainer } from '../../types/monitor';
import { hostName } from '../../utils/hostGroups';
import { MonitorDialog } from './MonitorDialog';

interface ContainerConfirmDialogProps {
  host: SSHHost;
  container: ServerContainer;
  action: 'stop' | 'restart';
  onCancel: () => void;
  onConfirm: () => void;
}

const WORDS = {
  stop: { title: 'Container stoppen?', button: 'Stoppen', consequence: 'Er läuft erst wieder, wenn ihn jemand startet.' },
  restart: { title: 'Container neu starten?', button: 'Neu starten', consequence: 'Er ist dabei für einen Moment nicht erreichbar.' },
};

/** Asks before a running container is interrupted. */
export const ContainerConfirmDialog: React.FC<ContainerConfirmDialogProps> = ({ host, container, action, onCancel, onConfirm }) => {
  const { title, button, consequence } = WORDS[action];
  return (
    <MonitorDialog title={title} host={host} className="max-w-md" onClose={onCancel}>
      <div className="p-5 space-y-4 text-xs text-zinc-300 leading-relaxed">
        <p>
          Der Container <span className="font-mono text-zinc-100 break-all">{container.name}</span> läuft auf{' '}
          {host.isProduction ? <strong className="text-red-400">dem Produktivserver „{hostName(host)}“</strong> : <>„{hostName(host)}“</>}. {consequence}
        </p>
        <div className="flex items-center justify-end gap-2 pt-3 border-t border-zinc-800">
          <button
            type="button"
            data-initial-focus
            onClick={onCancel}
            className="px-3 py-1.5 text-xs text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 rounded-lg transition-colors"
          >
            Abbrechen
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className="px-4 py-1.5 bg-red-600 hover:bg-red-500 text-white text-xs font-medium rounded-lg transition-colors shadow-sm"
          >
            {button}
          </button>
        </div>
      </div>
    </MonitorDialog>
  );
};
