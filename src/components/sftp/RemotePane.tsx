import React, { useRef, useState, type RefObject } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Cloud,
  Copy,
  Edit2,
  FileText,
  FolderOutput,
  FolderPlus,
  LockKeyhole,
  Trash2,
} from 'lucide-react';
import type { RemoteFileItem, SSHHost } from '../../types';
import { childPath, describeSelection } from '../../utils/fileList';
import { selectOnly } from '../../utils/fileSelection';
import { parentPosixPath, resolvePathInput } from '../../utils/posixPath';
import { FileFilterBar } from './FileFilterBar';
import { FileList } from './FileList';
import { IconButton } from './IconButton';
import { NameForm } from './NameForm';
import { PaneFrame } from './PaneFrame';
import { PaneHeader } from './PaneHeader';
import { RemoteNotice } from './RemoteNotice';
import { useFileView } from './useFileView';
import type { RemoteFolder } from './useRemoteFolder';
import { SYSTEM_WORDS } from '../../utils/platform';
import { shortcutName } from '../../utils/shortcuts';

/** Marks a drag of entries of the server. Only this app can use them, so the entries themselves are not in it. */
export const REMOTE_FILES = 'application/x-wayterm-remote';

export type RemoteFileAction = 'download' | 'edit' | 'prepare' | 'permissions' | 'delete' | 'copyPath';

interface RemotePaneProps {
  host: SSHHost | null;
  folder: RemoteFolder;
  /** The dialogs give the focus back to the list. */
  listRef: RefObject<HTMLDivElement>;
  onAction: (action: RemoteFileAction, files: RemoteFileItem[]) => void;
  /** Both return why it was not possible, or nothing. */
  onCreateFolder: (path: string) => Promise<string | undefined>;
  onRename: (file: RemoteFileItem, path: string) => Promise<string | undefined>;
  /** Something from outside was dropped. */
  onDropFiles: (files: File[]) => void;
  onDragStart: (files: RemoteFileItem[]) => void;
  onOpenTerminal?: (host: SSHHost) => void;
  onOpenSCP?: (host: SSHHost) => void;
}

/** Without it the drag would show only the row under the mouse. */
function showCount(event: React.DragEvent, count: number): void {
  const image = document.createElement('div');
  image.textContent = `${count} Einträge`;
  image.className = 'fixed -top-20 left-0 px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-medium';
  document.body.append(image);
  event.dataTransfer.setDragImage(image, 12, 12);
  // The picture is taken after this event.
  setTimeout(() => image.remove());
}

const ProtocolBadge: React.FC<{ mode: 'sftp' | 'scp' }> = ({ mode }) =>
  mode === 'sftp' ? (
    <span
      className="max-[1100px]:hidden px-2 py-0.5 text-[10px] font-semibold rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 shrink-0"
      title="Verbunden über SFTP-Subsystem"
    >
      SFTP
    </span>
  ) : (
    <span
      className="max-[1100px]:hidden px-2 py-0.5 text-[10px] font-semibold rounded-full bg-amber-500/15 text-amber-300 border border-amber-500/30 shrink-0 cursor-help"
      title="SFTP-Subsystem ist auf dem Server nicht verfügbar. Wayterm verwendet automatisch den SSH/SCP-Modus."
    >
      SCP-Fallback
    </span>
  );

/** Files of the server. It belongs to one host: for another one it has to be mounted anew (`key`). */
export const RemotePane: React.FC<RemotePaneProps> = ({
  host,
  folder,
  listRef,
  onAction,
  onCreateFolder,
  onRename,
  onDropFiles,
  onDragStart,
  onOpenTerminal,
  onOpenSCP,
}) => {
  const { path, files, isListed, error, isLoading, protocolMode, load } = folder;
  const filterRef = useRef<HTMLInputElement>(null);
  const state = useFileView('remote', host?.id ?? '', path, files);
  const { selected, setSelection } = state;
  /** Open form above the list, for a new folder if there is no file. It closes along with its folder. */
  const [form, setForm] = useState<{ path: string; file: RemoteFileItem | null } | null>(null);
  if (form && form.path !== path) setForm(null);

  const single = selected.length === 1 ? selected[0] : null;
  const isEmpty = selected.length === 0;
  const goUp = () => load(parentPosixPath(path));
  const focusList = () => listRef.current?.focus();

  const openForm = (file: RemoteFileItem | null) => setForm({ path, file });
  const closeForm = () => {
    setForm(null);
    focusList();
  };

  /** Runs what a form was opened for. The new entry is selected as soon as the list shows it. */
  const submitName = async (name: string, target: string, change: (target: string) => Promise<string | undefined>) => {
    // Without SFTP the server would replace it.
    if (files.some((file) => file.name === name)) return `Hier gibt es schon „${name}“.`;
    const reason = await change(target);
    if (reason === undefined) setSelection(selectOnly(target));
    return reason;
  };

  return (
    <PaneFrame
      label="Dateien auf dem Server"
      accent="emerald"
      dropIcon={ArrowRight}
      dropText={`Hier ablegen zum Hochladen nach ${path}`}
      accepts={(types) => host !== null && types.includes('Files')}
      onDrop={(event) => onDropFiles(Array.from(event.dataTransfer.files))}
    >
      <PaneHeader
        icon={Cloud}
        title="Remote"
        accent="emerald"
        path={path}
        disabled={!host}
        isLoading={isLoading}
        onNavigate={load}
        onSubmitPath={(input) => load(resolvePathInput(path, input))}
        onLeavePath={focusList}
        onGoUp={goUp}
        onReload={() => load(path)}
        badge={host && protocolMode && <ProtocolBadge mode={protocolMode} />}
        actions={
          <IconButton
            icon={FolderPlus}
            label="Neuen Ordner anlegen"
            disabled={!isListed}
            onClick={() => (form && !form.file ? closeForm() : openForm(null))}
          />
        }
      />

      {host && protocolMode === 'scp' && (
        <div className="shrink-0 px-3 py-1.5 bg-amber-500/10 border-b border-amber-500/20 flex items-center gap-2 text-[11px] text-amber-300">
          <AlertCircle aria-hidden className="w-3.5 h-3.5 text-amber-400 shrink-0" />
          <span className="truncate" title="Wayterm nutzt automatisch den SSH/SCP-Modus.">
            SFTP-Subsystem auf dem Server nicht verfügbar – Wayterm nutzt automatisch den SSH/SCP-Modus.
          </span>
        </div>
      )}

      {isListed && form && (
        form.file ? (
          <NameForm
            key={form.file.path}
            icon={Edit2}
            accent="blue"
            label="Neuer Name"
            submitLabel="Umbenennen"
            initialName={form.file.name}
            onSubmit={(name) => {
              const file = form.file as RemoteFileItem;
              const parent = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) || '/' : path;
              return submitName(name, childPath(parent, name), (target) => onRename(file, target));
            }}
            onClose={closeForm}
          />
        ) : (
          <NameForm
            key="new-folder"
            icon={FolderPlus}
            accent="emerald"
            label="Name des neuen Ordners"
            submitLabel="Erstellen"
            onSubmit={(name) => submitName(name, childPath(path, name), onCreateFolder)}
            onClose={closeForm}
          />
        )
      )}

      {!host ? (
        <div className="flex-1 flex items-center justify-center p-4 text-center text-xs text-zinc-500">
          Wähle oben einen Server aus, um dessen Dateien anzuzeigen.
        </div>
      ) : error ? (
        <RemoteNotice host={host} error={error} onRetry={() => load(path)} onOpenTerminal={onOpenTerminal} onOpenSCP={onOpenSCP} />
      ) : (
        <>
          <FileFilterBar
            inputRef={filterRef}
            label="Dateien auf dem Server filtern"
            accent="emerald"
            state={state}
            onLeave={focusList}
          />
          <FileList
            listRef={listRef}
            label="Dateien auf dem Server"
            accent="emerald"
            state={state}
            hasPermissions
            isLoading={isLoading || !isListed}
            onOpen={(file) => (file.isDirectory ? load(file.path) : onAction('edit', [file]))}
            onGoUp={goUp}
            onFind={() => filterRef.current?.focus()}
            onDelete={() => {
              if (!isEmpty) onAction('delete', selected);
            }}
            onRename={() => {
              if (single) openForm(single);
            }}
            onDragStart={(event, dragged) => {
              event.dataTransfer.setData(REMOTE_FILES, String(dragged.length));
              event.dataTransfer.effectAllowed = 'copy';
              if (dragged.length > 1) showCount(event, dragged.length);
              onDragStart(dragged);
            }}
          />
        </>
      )}

      <div className="shrink-0 px-3 py-2 border-t border-zinc-800 bg-zinc-900 space-y-1.5">
        <p className="text-[11px] text-zinc-400 truncate">{describeSelection(selected)}</p>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => onAction('download', selected)}
            disabled={isEmpty}
            className="mr-1 shrink-0 flex items-center gap-1.5 px-3 py-1 bg-blue-600 hover:bg-blue-500 text-white text-xs font-medium rounded-lg transition-colors disabled:opacity-40"
          >
            <ArrowLeft aria-hidden className="w-3.5 h-3.5" />
            <span>Herunterladen</span>
          </button>
          <IconButton icon={FileText} label="Bearbeiten" shortcut="Return" disabled={!single || single.isDirectory} onClick={() => single && onAction('edit', [single])} />
          <IconButton icon={FolderOutput} label={`Für den ${SYSTEM_WORDS.fileManager} bereitstellen`} disabled={isEmpty} onClick={() => onAction('prepare', selected)} />
          <IconButton icon={Copy} label="Pfad kopieren" disabled={isEmpty} onClick={() => onAction('copyPath', selected)} />
          <span className="flex-1" />
          <IconButton icon={LockKeyhole} label="Rechte ändern" disabled={isEmpty} onClick={() => onAction('permissions', selected)} />
          <IconButton icon={Edit2} label="Umbenennen" shortcut="F2" disabled={!single} onClick={() => single && openForm(single)} />
          <IconButton icon={Trash2} label="Auf dem Server löschen" shortcut={shortcutName('⌘⌫')} isDangerous disabled={isEmpty} onClick={() => onAction('delete', selected)} />
        </div>
      </div>
    </PaneFrame>
  );
};
