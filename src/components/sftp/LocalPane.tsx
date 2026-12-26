import React, { useRef } from 'react';
import { ArrowLeft, ArrowRight, Copy, HardDrive } from 'lucide-react';
import type { LocalFileItem } from '../../types';
import { describeSelection } from '../../utils/fileList';
import { FileFilterBar } from './FileFilterBar';
import { FileList } from './FileList';
import { IconButton } from './IconButton';
import { PaneFrame } from './PaneFrame';
import { PaneHeader } from './PaneHeader';
import { REMOTE_FILES } from './RemotePane';
import { useFileView } from './useFileView';
import type { LocalFolder } from './useLocalFolder';
import { SYSTEM_WORDS } from '../../utils/platform';
import { LOCAL_PATHS } from '../../utils/localPath';

interface LocalPaneProps {
  folder: LocalFolder;
  /** A folder of the server is open. */
  canUpload: boolean;
  onUpload: (files: LocalFileItem[]) => void;
  /** Entries of the server were dragged here. */
  onDropRemoteFiles: () => void;
  onCopyPaths: (files: LocalFileItem[]) => void;
}

/** Files of this Mac. */
export const LocalPane: React.FC<LocalPaneProps> = ({ folder, canUpload, onUpload, onDropRemoteFiles, onCopyPaths }) => {
  const { path, files, isLoading, home, load, goUp } = folder;
  const listRef = useRef<HTMLDivElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const state = useFileView('local', '', path, files);
  const { selected } = state;
  const focusList = () => listRef.current?.focus();

  return (
    <PaneFrame
      label={`Dateien auf ${SYSTEM_WORDS.thisComputer}`}
      accent="blue"
      dropIcon={ArrowLeft}
      dropText={`Hier ablegen zum Herunterladen nach ${path}`}
      // Files of this list come back as files from outside. They are here already.
      accepts={(types) => types.includes(REMOTE_FILES)}
      onDrop={onDropRemoteFiles}
    >
      <PaneHeader
        icon={HardDrive}
        title="Lokal"
        accent="blue"
        path={path}
        paths={LOCAL_PATHS}
        isLoading={isLoading}
        onNavigate={load}
        onSubmitPath={(input) => load(LOCAL_PATHS.resolve(path, input, home))}
        onLeavePath={focusList}
        onGoUp={goUp}
        onReload={() => load(path)}
      />
      <FileFilterBar
        inputRef={filterRef}
        label={`Dateien auf ${SYSTEM_WORDS.thisComputer} filtern`}
        accent="blue"
        state={state}
        onLeave={focusList}
      />
      <FileList
        listRef={listRef}
        label={`Dateien auf ${SYSTEM_WORDS.thisComputer}`}
        accent="blue"
        state={state}
        hasPermissions={false}
        isLoading={isLoading}
        onOpen={(file) => {
          if (file.isDirectory) load(file.path);
        }}
        onGoUp={goUp}
        onFind={() => filterRef.current?.focus()}
        onDragStart={(event, dragged) => {
          // macOS takes over with the real files, so they can also go to the Finder and to other apps.
          event.preventDefault();
          window.electronAPI?.startFileDrag(dragged.map((file) => file.path));
        }}
      />
      <div className="shrink-0 px-3 py-2 border-t border-zinc-800 bg-zinc-900 space-y-1.5">
        <p className="text-[11px] text-zinc-400 truncate">{describeSelection(selected)}</p>
        <div className="flex items-center justify-end gap-1">
          <IconButton icon={Copy} label="Pfad kopieren" disabled={selected.length === 0} onClick={() => onCopyPaths(selected)} />
          <button
            type="button"
            onClick={() => onUpload(selected)}
            disabled={selected.length === 0 || !canUpload}
            className="ml-1 shrink-0 flex items-center gap-1.5 px-3 py-1 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium rounded-lg transition-colors disabled:opacity-40"
          >
            <span>Hochladen</span>
            <ArrowRight aria-hidden className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </PaneFrame>
  );
};
