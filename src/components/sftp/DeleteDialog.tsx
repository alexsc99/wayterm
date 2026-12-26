import React from 'react';
import { Trash2 } from 'lucide-react';
import type { RemoteFileItem, SSHHost } from '../../types';
import { countFiles } from '../../utils/fileList';
import { unambiguousText } from '../../utils/unambiguousText';
import { FileDialog } from './FileDialog';

const MAX_LISTED_NAMES = 6;

interface DeleteDialogProps {
  host: SSHHost;
  files: RemoteFileItem[];
  onDelete: () => void;
  onClose: () => void;
}

export const DeleteDialog: React.FC<DeleteDialogProps> = ({ host, files, onDelete, onClose }) => {
  const hasFolder = files.some(({ isDirectory, isSymlink }) => isDirectory && !isSymlink);
  return (
    <FileDialog
      icon={Trash2}
      title={`${countFiles(files)} löschen`}
      host={host}
      submitLabel="Endgültig löschen"
      isDangerous
      onSubmit={onDelete}
      onClose={onClose}
    >
      <p>{files.length === 1 ? 'Das wird unwiderruflich gelöscht:' : `Diese ${files.length} Einträge werden unwiderruflich gelöscht:`}</p>
      <ul className="font-mono text-zinc-100 space-y-1">
        {files.slice(0, MAX_LISTED_NAMES).map(({ path, name, isDirectory, isSymlink }) => (
          <li key={path} className="truncate" title={path}>
            {unambiguousText(name)}
            {/* Of a link only the link itself is deleted. */}
            {isDirectory && !isSymlink && '/'}
          </li>
        ))}
        {files.length > MAX_LISTED_NAMES && <li className="text-zinc-400">… und {files.length - MAX_LISTED_NAMES} weitere</li>}
      </ul>
      {hasFolder && <p className="text-amber-300">Ordner werden mit allem gelöscht, was darin liegt.</p>}
    </FileDialog>
  );
};
