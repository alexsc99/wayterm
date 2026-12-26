import React from 'react';
import { FolderOutput, GripVertical, X } from 'lucide-react';
import { listPaths } from '../../utils/fileList';
import { IconButton } from './IconButton';
import { SYSTEM_WORDS } from '../../utils/platform';

/** Files of a server that were downloaded for a drag into the Finder. */
export interface PreparedFiles {
  id: string;
  paths: readonly string[];
  /** `3 Dateien`, or the only one of them. */
  name: string;
}

interface DragOutTrayProps {
  prepared: readonly PreparedFiles[];
  onDismiss: (id: string) => void;
  onError: (message: string) => void;
}

/** Holds them until the user drags them away. They can be dragged as often as wanted. */
export const DragOutTray: React.FC<DragOutTrayProps> = ({ prepared, onDismiss, onError }) => (
  <ul aria-label={`Dateien für den ${SYSTEM_WORDS.fileManager}`} className="shrink-0 max-h-20 overflow-y-auto flex flex-wrap gap-2">
    {prepared.map(({ id, paths, name }) => (
      <li key={id} className="max-w-full flex items-center gap-1 pl-1.5 pr-1.5 py-1 rounded-lg bg-blue-500/10 border border-blue-500/30 text-xs text-blue-300">
        <div
          draggable
          title={listPaths(paths)}
          onDragStart={(event) => {
            // macOS takes over with the real files.
            event.preventDefault();
            window.electronAPI?.startFileDrag([...paths]);
          }}
          className="min-w-0 flex items-center gap-1.5 cursor-grab active:cursor-grabbing"
        >
          <GripVertical aria-hidden className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate">{name} bereit – in den {SYSTEM_WORDS.fileManager} ziehen</span>
        </div>
        {/* The way without a mouse */}
        <IconButton
          icon={FolderOutput}
          label={`Im ${SYSTEM_WORDS.fileManager} zeigen`}
          onClick={async () => {
            // macOS removes temporary files after a few days.
            if (await window.electronAPI?.openInFinder(paths[0]) === false) onError(`Diese Datei gibt es nicht mehr: ${name}. Stelle sie noch einmal bereit.`);
          }}
        />
        <IconButton icon={X} label="Ausblenden" onClick={() => onDismiss(id)} />
      </li>
    ))}
  </ul>
);
