import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LocalFileItem, RemoteFileItem, RemoteTextFile, SSHHost } from '../types';
import type { WithCredentials } from '../hooks/useLoginDialogs';
import { useOverwritePrompt } from '../hooks/useOverwritePrompt';
import { countFiles } from '../utils/fileList';
import { savedVersion } from '../utils/savedHost';
import type { TransferJob, TransferResult, TransferSource, TransferTarget } from '../utils/transferQueue';
import { SFTPFileEditorModal } from './SFTPFileEditorModal';
import { Banner } from './sftp/Banner';
import { DeleteDialog } from './sftp/DeleteDialog';
import { DragOutTray, type PreparedFiles } from './sftp/DragOutTray';
import { HostBar } from './sftp/HostBar';
import { LocalPane } from './sftp/LocalPane';
import { PermissionsDialog } from './sftp/PermissionsDialog';
import { RemotePane, type RemoteFileAction } from './sftp/RemotePane';
import { TransferPanel } from './sftp/TransferPanel';
import { useBanner } from './sftp/useBanner';
import { useFileDropGuard } from './sftp/useFileDropGuard';
import { useLocalFolder } from './sftp/useLocalFolder';
import { useRemoteFolder } from './sftp/useRemoteFolder';
import { useTransferQueue } from './sftp/useTransferQueue';
import { SYSTEM_WORDS } from '../utils/platform';
import { isLocalFolder } from '../utils/localPath';

interface SFTPExplorerProps {
  hosts: SSHHost[];
  /** Remote listing is only fetched while the SFTP tab is visible. */
  isActive: boolean;
  /** Host chosen by the user. Until then the first one is shown, whose login must not ask for anything. */
  selectedHost: SSHHost | null;
  /** Remote directory to open for the host with `hostId` (new `nonce` = new request). */
  requestedPath?: { hostId: string; path: string; nonce: number } | null;
  onSelectHost: (host: SSHHost) => void;
  withCredentials: WithCredentials;
  onOpenTerminal?: (host: SSHHost) => void;
  onOpenSCP?: (host: SSHHost) => void;
}

/** What a dialog asks about. It keeps the host and folder it was opened for. */
interface FileQuestion {
  kind: 'delete' | 'permissions';
  host: SSHHost;
  path: string;
  files: RemoteFileItem[];
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** File manager: this Mac on the left, a server on the right, and the transfers between them. */
export const SFTPExplorer: React.FC<SFTPExplorerProps> = ({
  hosts,
  selectedHost: chosenHost,
  requestedPath,
  isActive,
  onSelectHost,
  withCredentials,
  onOpenTerminal,
  onOpenSCP,
}) => {
  // It can be edited while its files are shown, and must not lead to the former server then.
  const host = useMemo(() => (chosenHost ? savedVersion(chosenHost, hosts) : hosts[0] ?? null), [chosenHost, hosts]);

  const { message: banner, show, showFollowUp, close: closeBanner } = useBanner();
  const showError = useCallback((text: string) => show('error', text), [show]);
  const { askOverwrite, overwritePrompt } = useOverwritePrompt();
  const [question, setQuestion] = useState<FileQuestion | null>(null);
  const [prepared, setPrepared] = useState<PreparedFiles[]>([]);
  // The editor keeps the host it read from: the selection can change while a file is open.
  const [editor, setEditor] = useState<({ requestId: number; host: SSHHost; file: RemoteFileItem; folder: string } & RemoteTextFile) | null>(null);
  const editorRequestIdRef = useRef(0);
  const draggedRemoteFilesRef = useRef<RemoteFileItem[]>([]);
  const remoteListRef = useRef<HTMLDivElement>(null);
  useFileDropGuard();

  const local = useLocalFolder(showError);
  const remote = useRemoteFolder({
    host,
    isChosen: chosenHost !== null,
    isActive,
    requestedPath,
    withCredentials,
    onLogin: onSelectHost,
    onHostChange: () => setQuestion(null),
    onRefreshError: showFollowUp,
  });

  useEffect(() => window.electronAPI?.onFileDragFailed(showError), [showError]);

  // ── Transfers ────────────────────────────────────────────────────────

  const queue = useTransferQueue({
    withCredentials,
    askOverwrite,
    onDone: (job: TransferJob, { files = [] }: TransferResult) => {
      if (files.length > 0) setPrepared((former) => [...former, { id: job.id, name: job.name, paths: files }]);
    },
    onTargetChanged: ({ kind, host: target, folder }: TransferTarget) => {
      if (kind === 'upload') remote.refresh(target.id, folder);
      else local.refresh(folder);
    },
    onProtocol: remote.noteProtocol,
  });

  const enqueue = (kind: 'upload' | 'download', files: TransferSource[]) => {
    if (!host || files.length === 0) return;
    if (!remote.isListed) return showError('Öffne erst rechts einen Ordner auf dem Server.');
    if (kind === 'download' && !isLocalFolder(local.path)) return showError('Öffne erst links ein Laufwerk oder einen Ordner.');
    const added = queue.add({ kind, host, folder: kind === 'upload' ? remote.path : local.path }, files);
    if (added === 0) show('info', 'Das steht schon in der Liste der Übertragungen.');
  };

  const uploadDropped = (dropped: File[]) => {
    const files = dropped
      .map((file) => ({ path: window.electronAPI?.getPathForFile(file) ?? '', name: file.name }))
      // An image dragged out of a web page is nowhere on the disk.
      .filter(({ path }) => path !== '');
    if (files.length === 0) return showError(`Hochladen lassen sich nur Dateien und Ordner aus dem ${SYSTEM_WORDS.fileManager}.`);
    enqueue('upload', files);
  };

  const prepareForFinder = (files: RemoteFileItem[]) => {
    if (!host) return;
    const isAdded = queue.addForDrag(host, files.length === 1 ? files[0].name : countFiles(files), files.map(({ path }) => path));
    if (!isAdded) show('info', `Das wird schon für den ${SYSTEM_WORDS.fileManager} bereitgestellt.`);
  };

  // ── Files on the server ──────────────────────────────────────────────

  const openEditor = async (file: RemoteFileItem) => {
    if (!host || !window.electronAPI) return;
    const requestId = ++editorRequestIdRef.current;
    show('info', `Lade ${file.name} …`);
    try {
      const text = await window.electronAPI.readFileSFTP(host, file.path);
      // A slower, older request must not replace a file that is already being edited.
      if (requestId !== editorRequestIdRef.current) return;
      setEditor({ requestId, host, file, folder: remote.path, ...text });
      closeBanner();
    } catch (error: unknown) {
      if (requestId === editorRequestIdRef.current) showError(`Datei konnte nicht geladen werden: ${messageOf(error)}`);
    }
  };

  const saveEditor = async (content: string) => {
    if (!editor || !window.electronAPI) throw new Error('Editor nicht verfügbar.');
    await window.electronAPI.writeFileSFTP(editor.host, editor.file.path, content);
    show('success', `„${editor.file.name}“ wurde gespeichert.`);
    remote.refresh(editor.host.id, editor.folder);
  };

  /** One after the other. It stops at the first error, because the next ones would mostly fail for the same reason. */
  const deleteFiles = async ({ host: target, path, files }: FileQuestion) => {
    const api = window.electronAPI;
    if (!api) return;
    // Of a link only the link itself, never the folder it leads to
    const isFolder = ({ isDirectory, isSymlink }: RemoteFileItem) => isDirectory && !isSymlink;
    let deleted = 0;
    try {
      for (const file of files) {
        show('info', files.length === 1 ? `Lösche „${file.name}“ …` : `Lösche ${deleted + 1} von ${files.length}: „${file.name}“ …`);
        if (isFolder(file)) await api.deleteDirSFTP(target, file.path);
        else await api.deleteFileSFTP(target, file.path);
        deleted += 1;
      }
      show('success', files.length === 1 ? `„${files[0].name}“ wurde gelöscht.` : `${files.length} Einträge wurden gelöscht.`);
    } catch (error: unknown) {
      const failed = files[deleted];
      const progress = files.length === 1 ? '' : `${deleted} von ${files.length} Einträgen sind gelöscht. `;
      const failure = isFolder(failed) ? 'konnte nicht ganz gelöscht werden, ein Teil des Inhalts kann schon weg sein' : 'konnte nicht gelöscht werden';
      showError(`${progress}„${failed.name}“ ${failure}: ${messageOf(error)}`);
    }
    remote.refresh(target.id, path);
  };

  const changePermissions = async (
    { host: target, path, files }: FileQuestion,
    changes: { mode: number; paths: string[] }[],
    isRecursive: boolean
  ) => {
    const api = window.electronAPI;
    if (!api) return;
    show('info', 'Rechte werden geändert …');
    const failures = new Set<string>();
    // Every call names the files it could not change, and the others can still work.
    for (const { mode, paths } of changes) {
      await api.chmodSFTP(target, paths, mode, isRecursive).catch((error: unknown) => failures.add(messageOf(error)));
    }
    if (failures.size > 0) showError(`Die Rechte sind nicht überall geändert. ${[...failures].join(' ')}`);
    else show('success', files.length === 1 ? `Rechte von „${files[0].name}“ geändert.` : `Rechte von ${files.length} Einträgen geändert.`);
    remote.refresh(target.id, path);
  };

  /** For the forms above the list, which show the reason themselves. */
  const change = async (failure: string, success: string, run: (target: SSHHost) => Promise<void>): Promise<string | undefined> => {
    if (!host) return undefined;
    const { path } = remote;
    try {
      await run(host);
    } catch (error: unknown) {
      return `${failure}: ${messageOf(error)}`;
    }
    show('success', success);
    remote.refresh(host.id, path);
    return undefined;
  };

  const copyPaths = async (files: (LocalFileItem | RemoteFileItem)[]) => {
    try {
      await window.electronAPI?.writeClipboard(files.map(({ path }) => path).join('\n'));
      show('success', files.length === 1 ? 'Pfad kopiert.' : `${files.length} Pfade kopiert.`);
    } catch (error: unknown) {
      showError(`Der Pfad konnte nicht kopiert werden: ${messageOf(error)}`);
    }
  };

  const handleAction = (action: RemoteFileAction, files: RemoteFileItem[]) => {
    if (!host) return;
    if (action === 'download') enqueue('download', files);
    else if (action === 'edit') void openEditor(files[0]);
    else if (action === 'prepare') prepareForFinder(files);
    else if (action === 'copyPath') void copyPaths(files);
    else setQuestion({ kind: action, host, path: remote.path, files });
  };

  const backToList = () => remoteListRef.current?.focus();

  const closeQuestion = () => {
    setQuestion(null);
    backToList();
  };

  return (
    <div className="h-full flex flex-col bg-zinc-950 p-4 gap-3">
      <HostBar hosts={hosts} selectedHost={host} onSelectHost={onSelectHost} />
      {banner && <Banner message={banner} onClose={closeBanner} />}

      {/* In a low window the open list of the transfers gives way. */}
      <div className="flex-1 min-h-60 grid grid-cols-2 grid-rows-1 gap-3">
        <LocalPane
          folder={local}
          canUpload={host !== null && remote.isListed}
          onUpload={(files) => enqueue('upload', files)}
          onDropRemoteFiles={() => enqueue('download', draggedRemoteFilesRef.current)}
          onCopyPaths={(files) => void copyPaths(files)}
        />
        <RemotePane
          key={host?.id}
          host={host}
          folder={remote}
          listRef={remoteListRef}
          onAction={handleAction}
          onCreateFolder={(path) =>
            change('Der Ordner konnte nicht erstellt werden', 'Der Ordner wurde erstellt.', async (target) =>
              window.electronAPI?.mkdirSFTP(target, path))}
          onRename={(file, path) =>
            change('Umbenennen hat nicht geklappt', `„${file.name}“ wurde umbenannt.`, async (target) =>
              window.electronAPI?.renameSFTP(target, file.path, path))}
          onDropFiles={uploadDropped}
          onDragStart={(files) => {
            draggedRemoteFilesRef.current = files;
          }}
          onOpenTerminal={onOpenTerminal}
          onOpenSCP={onOpenSCP}
        />
      </div>

      {prepared.length > 0 && (
        <DragOutTray
          prepared={prepared}
          onDismiss={(id) => setPrepared((former) => former.filter((entry) => entry.id !== id))}
          onError={showError}
        />
      )}
      <TransferPanel queue={queue} />

      {overwritePrompt}
      {question?.kind === 'delete' && (
        <DeleteDialog
          host={question.host}
          files={question.files}
          onDelete={() => {
            closeQuestion();
            void deleteFiles(question);
          }}
          onClose={closeQuestion}
        />
      )}
      {question?.kind === 'permissions' && (
        <PermissionsDialog
          host={question.host}
          files={question.files}
          onApply={(changes, isRecursive) => {
            closeQuestion();
            void changePermissions(question, changes, isRecursive);
          }}
          onClose={closeQuestion}
        />
      )}
      {editor && (
        <SFTPFileEditorModal
          key={editor.requestId}
          onClose={() => {
            setEditor(null);
            backToList();
          }}
          fileName={editor.file.name}
          filePath={editor.file.path}
          initialContent={editor.content}
          onSave={saveEditor}
          isProduction={editor.host.isProduction}
          readOnlyReason={
            editor.isUtf8 ? undefined : 'Nur Ansicht: Die Datei ist nicht UTF-8-kodiert und würde beim Speichern beschädigt.'
          }
        />
      )}
    </div>
  );
};
