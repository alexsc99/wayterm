import React, { useState, useEffect, useRef } from 'react';
import { SSHHost, RemoteFileItem, RemoteTextFile, LocalFileItem } from '../types';
import {
  FolderGit2,
  Folder,
  File,
  ArrowUp,
  ArrowRight,
  ArrowLeft,
  RefreshCw,
  Trash2,
  Edit2,
  FolderPlus,
  HardDrive,
  Cloud,
  CheckCircle,
  AlertCircle,
  X,
  Terminal,
  Send,
  Copy,
  Check,
  FileText,
} from 'lucide-react';
import { SFTPFileEditorModal } from './SFTPFileEditorModal';
import { SFTPPathBar } from './SFTPPathBar';
import type { WithCredentials } from '../hooks/useLoginDialogs';
import { useOverwritePrompt } from '../hooks/useOverwritePrompt';
import { useVirtualRows } from '../hooks/useVirtualRows';
import { isLoginCancelled, isLoginRequired, LOGIN_REQUIRED } from '../utils/credentials';
import { parentPosixPath, resolvePathInput } from '../utils/posixPath';
import { describeSkipped, TRANSFER_CANCELLED } from '../utils/transferNotice';

type TransferDirection = 'upload' | 'download';

interface TransferItem {
  path: string;
  name: string;
}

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
  const selectedHost = chosenHost ?? hosts[0] ?? null;

  // Local state
  const [localPath, setLocalPath] = useState<string>('~');
  const [localFiles, setLocalFiles] = useState<LocalFileItem[]>([]);
  const [selectedLocal, setSelectedLocal] = useState<LocalFileItem | null>(null);

  // Remote state
  const [remotePath, setRemotePath] = useState<string>('.');
  const [remoteFiles, setRemoteFiles] = useState<RemoteFileItem[]>([]);
  const [selectedRemote, setSelectedRemote] = useState<RemoteFileItem | null>(null);
  const [loadingRemote, setLoadingRemote] = useState<boolean>(false);
  const [protocolMode, setProtocolMode] = useState<'sftp' | 'scp' | null>(null);
  // The editor keeps the host it read from: the selection can change while a file is open.
  const [editor, setEditor] = useState<
    ({ requestId: number; host: SSHHost; file: RemoteFileItem } & RemoteTextFile) | null
  >(null);
  const editorRequestIdRef = useRef(0);

  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [copiedCommand, setCopiedCommand] = useState(false);

  // Non-blocking status/error banner
  const [bannerMessage, setBannerMessage] = useState<{
    type: 'error' | 'success' | 'info';
    text: string;
  } | null>(null);

  // Inline modals / actions for Remote operations
  const [deleteConfirmItem, setDeleteConfirmItem] = useState<RemoteFileItem | null>(null);
  const [renameItem, setRenameItem] = useState<RemoteFileItem | null>(null);
  const [renameValue, setRenameValue] = useState<string>('');
  const [isCreatingFolder, setIsCreatingFolder] = useState<boolean>(false);
  const [newFolderName, setNewFolderName] = useState<string>('');

  // Drag-and-drop state
  const [isDraggingOverLocal, setIsDraggingOverLocal] = useState<boolean>(false);
  const [isDraggingOverRemote, setIsDraggingOverRemote] = useState<boolean>(false);

  // Transfer state
  const [transferStatus, setTransferStatus] = useState<string | null>(null);
  const [transferProgress, setTransferProgress] = useState<number>(0);
  const [transferCurrentFile, setTransferCurrentFile] = useState<string | null>(null);
  const [transferSpeed, setTransferSpeed] = useState<number | null>(null);
  const [activeTransferId, setActiveTransferId] = useState<string | null>(null);
  const activeTransferIdRef = useRef<string | null>(null);
  // Set while the target is checked and the user is asked, so a second click does not ask twice
  const isPreparingTransferRef = useRef(false);
  const { askOverwrite, overwritePrompt } = useOverwritePrompt();

  // Race condition protection for host switching and directory loads
  const fetchRequestIdRef = useRef<number>(0);
  // Load that is under way in the main process
  const loadIdRef = useRef<string>('');
  // Selected host completed by secrets the user entered; its listing is already loaded
  const authenticatedHostRef = useRef<SSHHost | null>(null);
  // The initial listing is still to be loaded when the tab becomes active
  const pendingInitialLoadRef = useRef<boolean>(false);

  // Keep refs for callbacks
  const hostRef = useRef(selectedHost);
  hostRef.current = selectedHost;
  const localPathRef = useRef(localPath);
  localPathRef.current = localPath;
  const localHomeRef = useRef<string | undefined>(undefined);
  const remotePathRef = useRef(remotePath);
  remotePathRef.current = remotePath;

  const handleOpenRemoteFile = async (file: RemoteFileItem) => {
    if (!selectedHost || !window.electronAPI?.readFileSFTP) return;
    const host = selectedHost;
    const requestId = ++editorRequestIdRef.current;
    try {
      setBannerMessage({ type: 'info', text: `Lade ${file.name}...` });
      const text = await window.electronAPI.readFileSFTP(host, file.path);
      // A slower, older request must not replace a file that is already being edited.
      if (requestId !== editorRequestIdRef.current) return;
      setEditor({ requestId, host, file, ...text });
      setBannerMessage(null);
    } catch (err: unknown) {
      if (requestId !== editorRequestIdRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      setBannerMessage({ type: 'error', text: `Datei konnte nicht geladen werden: ${msg}` });
    }
  };

  const handleSaveRemoteFile = async (newContent: string) => {
    if (!editor || !window.electronAPI?.writeFileSFTP) throw new Error('Editor nicht verfügbar.');
    await window.electronAPI.writeFileSFTP(editor.host, editor.file.path, newContent);
    setBannerMessage({ type: 'success', text: `${editor.file.name} erfolgreich gespeichert.` });
    setTimeout(() => setBannerMessage(null), 3000);
    if (hostRef.current?.id === editor.host.id) loadRemoteFiles(hostRef.current, remotePathRef.current);
  };

  const joinRemotePath = (basePath: string, name: string): string => {
    const cleanName = name.replace(/^\/+/, '');
    if (!basePath || basePath === '.') {
      return cleanName;
    }
    if (basePath === '/') {
      return `/${cleanName}`;
    }
    return `${basePath.replace(/\/+$/, '')}/${cleanName}`;
  };

  // Initialize local path and transfer progress listener
  useEffect(() => {
    if (window.electronAPI) {
      window.electronAPI.getLocalHome().then((home) => {
        localHomeRef.current = home;
        loadLocalFiles(home);
      });

      const cleanup = window.electronAPI.onTransferProgress((data) => {
        if (data.transferId === activeTransferIdRef.current) {
          setTransferProgress(data.percent);
          if (data.currentFile !== undefined) {
            setTransferCurrentFile(data.currentFile);
          }
          if (data.speedBytesPerSec !== undefined) {
            setTransferSpeed(data.speedBytesPerSec);
          }
          if (data.protocol) {
            setProtocolMode(data.protocol);
          }
        }
      });
      return () => {
        if (cleanup) cleanup();
      };
    }
  }, []);

  // When selected host changes, reset state immediately; fetch only while the tab is visible
  useEffect(() => {
    const isAlreadyLoaded = selectedHost !== null && selectedHost === authenticatedHostRef.current;
    authenticatedHostRef.current = null;
    if (isAlreadyLoaded) return;
    fetchRequestIdRef.current += 1;
    // Its login could still ask for something
    void window.electronAPI?.cancelTransfer(loadIdRef.current);
    loadIdRef.current = '';
    setRemoteFiles([]);
    setRemotePath('.');
    setSelectedRemote(null);
    setRemoteError(null);
    setProtocolMode(null);
    setDeleteConfirmItem(null);
    setRenameItem(null);
    setIsCreatingFolder(false);
    setNewFolderName('');
    setLoadingRemote(false);

    pendingInitialLoadRef.current = false;
    if (!selectedHost) return;
    if (isActive) {
      loadRemoteFiles(selectedHost, '.', !chosenHost);
    } else {
      pendingInitialLoadRef.current = true;
    }
  }, [selectedHost]);

  // On activation, run the deferred initial load; already loaded listings are kept
  useEffect(() => {
    if (!isActive || !pendingInitialLoadRef.current || !hostRef.current) return;
    loadRemoteFiles(hostRef.current, '.', !chosenHost);
  }, [isActive]);

  // Runs after the host reset above, so its newer request id wins over the initial '.' listing.
  useEffect(() => {
    if (!requestedPath || !selectedHost || selectedHost.id !== requestedPath.hostId) return;
    loadRemoteFiles(selectedHost, requestedPath.path);
  }, [requestedPath?.nonce]);

  const localVirtual = useVirtualRows(localFiles.length, { rowGap: 4 });
  const remoteVirtual = useVirtualRows(remoteFiles.length, { rowGap: 4 });

  const loadLocalFiles = async (dir: string) => {
    if (!window.electronAPI) return;
    try {
      const items = await window.electronAPI.listLocalFiles(dir);
      setLocalFiles(items);
      setLocalPath(dir);
      setSelectedLocal(null);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setBannerMessage({
        type: 'error',
        text: `Fehler beim Lesen des lokalen Verzeichnisses: ${msg}`,
      });
    }
  };
  /** `isAutomatic`: the user did not ask for it, so no login dialog may open. */
  const loadRemoteFiles = async (host: SSHHost, dir: string, isAutomatic = false) => {
    const api = window.electronAPI;
    if (!api) return;
    const fetchId = ++fetchRequestIdRef.current;
    const isCurrent = () => fetchId === fetchRequestIdRef.current;
    const requestId = `list_${Date.now()}_${fetchId}`;
    const formerId = loadIdRef.current;
    loadIdRef.current = requestId;

    pendingInitialLoadRef.current = false;
    setLoadingRemote(true);
    setRemoteError(null);
    let target = dir;
    const loadQuietly = async () => {
      // First the listing, because it is the only request that can log in without asking
      const items = await api.listSFTP(host, dir, { automatic: true, requestId });
      target = await api.resolveSFTPPath(host, dir, requestId);
      return { host, items };
    };
    try {
      const loading = isAutomatic ? loadQuietly() : withCredentials(host, async (current) => {
        try {
          if (!isCurrent()) return null;
          // Absolute path instead of `.` / `..`, so navigation is not confined to the start directory
          target = await api.resolveSFTPPath(current, dir, requestId);
          if (!isCurrent()) return null;
          return { host: current, items: await api.listSFTP(current, target, { requestId }) };
        } catch (err: unknown) {
          // Nobody waits for this login any more, so it must not ask for a password.
          if (!isCurrent()) return null;
          throw err;
        }
      });
      // Not before: a login that both need goes on as long as somebody waits for it
      void api.cancelTransfer(formerId);
      const listing = await loading;
      if (!isCurrent()) return;
      // Cancelled by the user: the same situation as after an automatic attempt that would have had to ask
      if (!listing) throw new Error(LOGIN_REQUIRED);
      if (listing.host !== host) {
        authenticatedHostRef.current = listing.host;
        onSelectHost(listing.host);
      }
      setRemoteFiles(listing.items);
      setRemotePath(target);
      setSelectedRemote(null);
      setRemoteError(null);

      try {
        const mode = await api.getSFTPProtocolMode(listing.host);
        if (isCurrent()) {
          setProtocolMode(mode);
        }
      } catch {
        if (isCurrent()) {
          setProtocolMode('sftp');
        }
      }
    } catch (err: unknown) {
      if (!isCurrent()) return;
      const msg = err instanceof Error ? err.message : String(err);
      setRemoteError(target.startsWith('/') ? `${target}: ${msg}` : msg);
      setRemoteFiles([]);
      if (isLoginRequired(msg)) {
        // „Anmelden“ goes on with this directory
        setRemotePath(target);
        // By the next visit the user may have logged in elsewhere, or have chosen the host
        pendingInitialLoadRef.current = isAutomatic;
      }
    } finally {
      if (isCurrent()) {
        loadIdRef.current = '';
        setLoadingRemote(false);
      }
    }
  };

  const navigateLocalUp = () => {
    loadLocalFiles(parentPosixPath(localPath));
  };

  const navigateRemoteUp = () => {
    if (!selectedHost) return;
    loadRemoteFiles(selectedHost, parentPosixPath(remotePath));
  };

  /** Transfers one item; null means it failed or was cancelled, otherwise the entries left out. */
  const transferSingleItem = async (
    direction: TransferDirection,
    host: SSHHost,
    item: TransferItem,
    targetPath: string
  ): Promise<string[] | null> => {
    if (!window.electronAPI) return null;
    const isUpload = direction === 'upload';
    const verb = isUpload ? 'Upload' : 'Download';
    const transferId = `${direction}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

    activeTransferIdRef.current = transferId;
    setActiveTransferId(transferId);
    setTransferStatus(isUpload ? `Lade hoch: ${item.name}...` : `Lade herunter: ${item.name}...`);
    setTransferCurrentFile(item.name);
    setTransferSpeed(null);
    setTransferProgress(0);
    setBannerMessage(null);

    try {
      if (isUpload) {
        await window.electronAPI.uploadSFTP(host, item.path, targetPath, transferId);
        return [];
      }
      return await window.electronAPI.downloadSFTP(host, item.path, targetPath, transferId);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === TRANSFER_CANCELLED || isLoginCancelled(msg)) {
        setBannerMessage({ type: 'info', text: `${verb} von "${item.name}" wurde abgebrochen.` });
      } else {
        setBannerMessage({ type: 'error', text: `${verb} fehlgeschlagen (${item.name}): ${msg}` });
      }
      return null;
    } finally {
      if (activeTransferIdRef.current === transferId) {
        activeTransferIdRef.current = null;
        setActiveTransferId(null);
        setTransferCurrentFile(null);
        setTransferSpeed(null);
      }
    }
  };

  /** Asks about items that already exist at the target and returns those to transfer. */
  const confirmOverwrite = async (
    items: TransferItem[],
    targetDirectory: string,
    findExisting: (names: string[]) => Promise<string[]>
  ): Promise<TransferItem[]> => {
    const existingNames = await findExisting(items.map(({ name }) => name));
    if (existingNames.length === 0) return items;
    const newItems = items.filter(({ name }) => !existingNames.includes(name));
    const choice = await askOverwrite({ targetDirectory, existingNames, newCount: newItems.length });
    if (choice === 'cancel') return [];
    return choice === 'skip' ? newItems : items;
  };

  /** Transfers items into the directory shown in the other pane. */
  const transferItems = async (direction: TransferDirection, items: TransferItem[]) => {
    const api = window.electronAPI;
    const host = selectedHost;
    if (!host || !api || items.length === 0 || isPreparingTransferRef.current) return;
    const isUpload = direction === 'upload';
    const targetDirectory = isUpload ? remotePathRef.current : localPathRef.current;
    const targetOf = (item: TransferItem) =>
      isUpload ? joinRemotePath(targetDirectory, item.name) : `${targetDirectory.replace(/\/+$/, '')}/${item.name}`;

    let pending: TransferItem[];
    isPreparingTransferRef.current = true;
    try {
      pending = await confirmOverwrite(items, targetDirectory, (names) =>
        isUpload ? api.findExistingSFTP(host, targetDirectory, names) : api.findExistingLocal(targetDirectory, names)
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setBannerMessage({ type: 'error', text: `Das Ziel konnte nicht geprüft werden: ${msg}` });
      return;
    } finally {
      isPreparingTransferRef.current = false;
    }
    if (pending.length === 0) return;

    let completed = 0;
    const skipped: string[] = [];
    for (const item of pending) {
      const leftOut = await transferSingleItem(direction, host, item, targetOf(item));
      if (!leftOut) break;
      completed += 1;
      skipped.push(...leftOut);
    }
    if (completed > 0) {
      if (!isUpload) loadLocalFiles(localPathRef.current);
      else if (hostRef.current?.id === host.id) loadRemoteFiles(hostRef.current, remotePathRef.current);
    }
    if (completed < pending.length) {
      setTransferStatus(null);
      return;
    }

    if (skipped.length > 0) {
      setBannerMessage({ type: 'error', text: describeSkipped(skipped) });
      setTransferStatus('Download unvollständig');
    } else if (completed === 1) {
      setTransferStatus(isUpload ? 'Upload erfolgreich!' : 'Download erfolgreich!');
    } else {
      setTransferStatus(`${completed} Elemente erfolgreich ${isUpload ? 'hochgeladen' : 'heruntergeladen'}!`);
    }
    setTimeout(() => setTransferStatus(null), 2500);
  };

  const handleCancelTransfer = async () => {
    const idToCancel = activeTransferIdRef.current || activeTransferId;
    if (!idToCancel || !window.electronAPI) return;
    try {
      await window.electronAPI.cancelTransfer(idToCancel);
      activeTransferIdRef.current = null;
      setActiveTransferId(null);
      setTransferCurrentFile(null);
      setTransferSpeed(null);
      setTransferStatus(null);
      setBannerMessage({ type: 'info', text: 'Übertragung abgebrochen.' });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setBannerMessage({ type: 'error', text: `Abbruch fehlgeschlagen: ${msg}` });
    }
  };

  /** Item dragged from the other pane; null when the drop carries something else. */
  const readDraggedItem = (e: React.DragEvent, type: string): TransferItem | null => {
    const raw = e.dataTransfer.getData(type);
    if (!raw) return null;
    try {
      const { path, name } = JSON.parse(raw) as Partial<TransferItem>;
      if (typeof path === 'string' && typeof name === 'string' && path && name) return { path, name };
    } catch {
      // Reported below.
    }
    setBannerMessage({ type: 'error', text: 'Ungültige Drag-and-Drop-Daten.' });
    return null;
  };

  // Drop onto Remote pane (from Local pane or macOS Finder)
  const handleDropOnRemote = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingOverRemote(false);
    if (!selectedHost) return;

    const dragged = readDraggedItem(e, 'application/x-wayterm-local');
    if (dragged) {
      void transferItems('upload', [dragged]);
      return;
    }
    const files = Array.from(e.dataTransfer.files, (file) => ({
      path: window.electronAPI?.getPathForFile(file) ?? '',
      name: file.name,
    }));
    const onDisk = files.filter((file) => file.path !== '');
    if (files.length > 0 && onDisk.length === 0) {
      setBannerMessage({ type: 'error', text: 'Hochladen lassen sich nur Dateien und Ordner aus dem Finder.' });
    }
    void transferItems('upload', onDisk);
  };

  // Drop onto Local pane (from Remote pane)
  const handleDropOnLocal = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingOverLocal(false);
    if (!selectedHost) return;
    const dragged = readDraggedItem(e, 'application/x-wayterm-remote');
    if (dragged) void transferItems('download', [dragged]);
  };

  // Confirm and execute remote deletion
  const handleConfirmDeleteRemote = async () => {
    if (!selectedHost || !deleteConfirmItem || !window.electronAPI) return;
    const itemToDelete = deleteConfirmItem;
    setDeleteConfirmItem(null);

    try {
      if (itemToDelete.isDirectory) {
        await window.electronAPI.deleteDirSFTP(selectedHost, itemToDelete.path);
      } else {
        await window.electronAPI.deleteFileSFTP(selectedHost, itemToDelete.path);
      }
      setBannerMessage({
        type: 'success',
        text: `"${itemToDelete.name}" wurde gelöscht.`,
      });
      loadRemoteFiles(selectedHost, remotePath);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setBannerMessage({ type: 'error', text: `Fehler beim Löschen: ${msg}` });
    }
  };

  // Rename remote file or folder
  const handleRenameSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedHost || !renameItem || !window.electronAPI) return;
    const trimmed = renameValue.trim();
    if (!trimmed || trimmed === renameItem.name) {
      setRenameItem(null);
      return;
    }

    const lastSlash = renameItem.path.lastIndexOf('/');
    const newPath =
      lastSlash === -1
        ? joinRemotePath(remotePath, trimmed)
        : joinRemotePath(renameItem.path.substring(0, lastSlash) || '/', trimmed);

    try {
      await window.electronAPI.renameSFTP(selectedHost, renameItem.path, newPath);
      setRenameItem(null);
      setBannerMessage({
        type: 'success',
        text: `"${renameItem.name}" wurde in "${trimmed}" umbenannt.`,
      });
      loadRemoteFiles(selectedHost, remotePath);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setBannerMessage({ type: 'error', text: `Fehler beim Umbenennen: ${msg}` });
    }
  };

  // Create remote directory
  const handleCreateRemoteDirSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedHost || !window.electronAPI) return;
    const trimmed = newFolderName.trim();
    if (!trimmed) return;

    const newPath = joinRemotePath(remotePath, trimmed);

    try {
      await window.electronAPI.mkdirSFTP(selectedHost, newPath);
      setIsCreatingFolder(false);
      setNewFolderName('');
      setBannerMessage({
        type: 'success',
        text: `Ordner "${trimmed}" wurde erstellt.`,
      });
      loadRemoteFiles(selectedHost, remotePath);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setBannerMessage({ type: 'error', text: `Fehler beim Erstellen des Ordners: ${msg}` });
    }
  };
  const formatSize = (bytes: number) => {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
  };

  return (
    <div className="h-full flex flex-col bg-zinc-950 p-4 space-y-3">
      {/* Top Bar: Host Selector & Status */}
      <div className="flex items-center justify-between bg-zinc-900 border border-zinc-800 rounded-xl px-4 py-2.5">
        <div className="flex items-center gap-3">
          <FolderGit2 className="w-5 h-5 text-emerald-400" />
          <span className="text-xs font-semibold text-zinc-200">SFTP Dual-Pane:</span>

          <select
            value={selectedHost ? selectedHost.id : ''}
            onChange={(e) => {
              const h = hosts.find((item) => item.id === e.target.value);
              if (h) onSelectHost(h);
            }}
            className="bg-zinc-950 border border-zinc-700 text-xs text-zinc-200 rounded-lg px-2.5 py-1.5 focus:outline-none focus:border-emerald-500"
          >
            <option value="" disabled>
              -- Server für SFTP auswählen --
            </option>
            {hosts.map((h) => (
              <option key={h.id} value={h.id}>
                {h.label || h.hostname} ({h.username}@{h.hostname})
              </option>
            ))}
          </select>
        </div>

        {transferStatus && (
          <div className="flex items-center gap-3 text-xs text-zinc-200 flex-wrap">
            <span className="font-medium text-zinc-200">{transferStatus}</span>
            {transferCurrentFile && (
              <span
                className="font-mono text-[11px] text-zinc-400 max-w-[160px] truncate"
                title={transferCurrentFile}
              >
                ({transferCurrentFile})
              </span>
            )}
            <div className="w-28 bg-zinc-800 rounded-full h-2 overflow-hidden border border-zinc-700">
              <div
                className="bg-emerald-500 h-full transition-all duration-200"
                style={{ width: `${transferProgress}%` }}
              />
            </div>
            <span className="font-mono text-zinc-300">{transferProgress}%</span>
            {transferSpeed !== null && transferSpeed > 0 && (
              <span className="font-mono text-[11px] text-emerald-400">
                {formatSize(transferSpeed)}/s
              </span>
            )}
            {activeTransferId && (
              <button
                type="button"
                onClick={handleCancelTransfer}
                className="px-2 py-0.5 bg-red-500/15 hover:bg-red-500/25 text-red-300 border border-red-500/30 rounded text-[11px] font-medium transition-colors flex items-center gap-1"
              >
                <X className="w-3 h-3" />
                <span>Abbrechen</span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* Non-blocking Status / Error Banner */}
      {bannerMessage && (
        <div
          className={`flex items-center justify-between px-4 py-2 rounded-xl border text-xs ${
            bannerMessage.type === 'error'
              ? 'bg-red-500/10 border-red-500/30 text-red-300'
              : bannerMessage.type === 'success'
              ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
              : 'bg-blue-500/10 border-blue-500/30 text-blue-300'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            {bannerMessage.type === 'error' ? (
              <AlertCircle className="w-4 h-4 shrink-0 text-red-400" />
            ) : (
              <CheckCircle className="w-4 h-4 shrink-0 text-emerald-400" />
            )}
            <span className="truncate">{bannerMessage.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setBannerMessage(null)}
            className="p-1 hover:bg-zinc-800/60 rounded text-zinc-400 hover:text-zinc-200 shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Main Dual-Pane View */}
      <div className="flex-1 grid grid-cols-2 gap-3 min-h-0">
        {/* Left Pane: Local Files */}
        <div
          onDragOver={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!isDraggingOverLocal) setIsDraggingOverLocal(true);
          }}
          onDragLeave={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setIsDraggingOverLocal(false);
            }
          }}
          onDrop={handleDropOnLocal}
          className={`relative bg-zinc-900/80 border rounded-xl flex flex-col overflow-hidden transition-all ${
            isDraggingOverLocal
              ? 'border-blue-500 ring-2 ring-blue-500/50 bg-blue-950/10'
              : 'border-zinc-800'
          }`}
        >
          {isDraggingOverLocal && (
            <div className="pointer-events-none absolute inset-0 bg-blue-500/10 backdrop-blur-[1px] flex items-center justify-center z-20">
              <div className="px-4 py-2 rounded-xl bg-zinc-900/95 border border-blue-500/50 text-blue-300 text-xs font-medium shadow-lg flex items-center gap-2">
                <ArrowLeft className="w-4 h-4" />
                <span>Hier ablegen zum Herunterladen nach {localPath}</span>
              </div>
            </div>
          )}

          {/* Header */}
          <div className="p-3 border-b border-zinc-800 flex items-center justify-between bg-zinc-900">
            <div className="flex items-center gap-2 min-w-0 flex-1 mr-2">
              <HardDrive className="w-4 h-4 text-blue-400 shrink-0" />
              <span className="text-xs font-semibold text-zinc-300 shrink-0">Lokal</span>
              <SFTPPathBar
                path={localPath}
                accent="blue"
                onNavigate={(p) => loadLocalFiles(p)}
                onSubmitPath={(input) =>
                  loadLocalFiles(resolvePathInput(localPath, input, localHomeRef.current))
                }
              />
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button
                onClick={navigateLocalUp}
                className="p-1 hover:bg-zinc-800 rounded text-zinc-400 hover:text-zinc-200"
                title="Übergeordneter Ordner"
              >
                <ArrowUp className="w-3.5 h-3.5" />
              </button>
              <button
                onClick={() => loadLocalFiles(localPath)}
                className="p-1 hover:bg-zinc-800 rounded text-zinc-400 hover:text-zinc-200"
                title="Aktualisieren"
              >
                <RefreshCw className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {/* Local File List */}
          <div
            ref={localVirtual.containerRef}
            onScroll={localVirtual.onScroll}
            className="flex-1 overflow-y-auto p-2 space-y-1"
          >
            {localVirtual.padTop > 0 && <div aria-hidden style={{ height: localVirtual.padTop }} />}
            {localFiles.slice(localVirtual.start, localVirtual.end).map((file) => {
              const isSelected = selectedLocal?.path === file.path;
              return (
                <div
                  key={file.path}
                  data-vrow
                  draggable
                  onDragStart={(e) => {
                    e.dataTransfer.setData(
                      'application/x-wayterm-local',
                      JSON.stringify({
                        path: file.path,
                        name: file.name,
                        isDirectory: file.isDirectory,
                      })
                    );
                    e.dataTransfer.effectAllowed = 'copy';
                  }}
                  onClick={() => setSelectedLocal(file)}
                  onDoubleClick={() => {
                    if (file.isDirectory) {
                      loadLocalFiles(file.path);
                    }
                  }}
                  className={`flex items-center justify-between px-2.5 py-1.5 rounded-lg text-xs cursor-pointer select-none transition-colors ${
                    isSelected
                      ? 'bg-blue-600 text-white'
                      : 'hover:bg-zinc-800 text-zinc-300'
                  }`}
                >
                  <div className="flex items-center gap-2 truncate">
                    {file.isDirectory ? (
                      <Folder className="w-4 h-4 text-amber-400 shrink-0" />
                    ) : (
                      <File className="w-4 h-4 text-zinc-400 shrink-0" />
                    )}
                    <span className="truncate">{file.name}</span>
                  </div>
                  {!file.isDirectory && (
                    <span className="text-[11px] font-mono text-zinc-500 shrink-0">
                      {formatSize(file.size)}
                    </span>
                  )}
                </div>
              );
            })}
            {localVirtual.padBottom > 0 && (
              <div aria-hidden style={{ height: localVirtual.padBottom }} />
            )}
          </div>

          {/* Local Action Bar */}
          <div className="p-2.5 border-t border-zinc-800 bg-zinc-900 flex items-center justify-between">
            <span className="text-[11px] text-zinc-400 truncate max-w-[65%]">
              {selectedLocal
                ? `Ausgewählt: ${selectedLocal.name}${selectedLocal.isDirectory ? ' (Ordner)' : ''}`
                : 'Keine Datei oder Ordner ausgewählt'}
            </span>
            <button
              onClick={() => selectedLocal && void transferItems('upload', [selectedLocal])}
              disabled={!selectedLocal || !selectedHost || Boolean(activeTransferId)}
              className="flex items-center gap-1.5 px-3 py-1 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium rounded-lg transition-colors disabled:opacity-40"
            >
              <span>Hochladen</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* Right Pane: Remote SFTP Files */}
        <div
          onDragOver={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (selectedHost && !isDraggingOverRemote) {
              setIsDraggingOverRemote(true);
            }
          }}
          onDragLeave={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setIsDraggingOverRemote(false);
            }
          }}
          onDrop={handleDropOnRemote}
          className={`relative bg-zinc-900/80 border rounded-xl flex flex-col overflow-hidden transition-all ${
            isDraggingOverRemote
              ? 'border-emerald-500 ring-2 ring-emerald-500/50 bg-emerald-950/10'
              : 'border-zinc-800'
          }`}
        >
          {isDraggingOverRemote && (
            <div className="pointer-events-none absolute inset-0 bg-emerald-500/10 backdrop-blur-[1px] flex items-center justify-center z-20">
              <div className="px-4 py-2 rounded-xl bg-zinc-900/95 border border-emerald-500/50 text-emerald-300 text-xs font-medium shadow-lg flex items-center gap-2">
                <ArrowRight className="w-4 h-4" />
                <span>Hier ablegen zum Hochladen nach {remotePath}</span>
              </div>
            </div>
          )}

          {/* Header */}
          <div className="p-3 border-b border-zinc-800 flex items-center justify-between bg-zinc-900">
            <div className="flex items-center gap-2 min-w-0 flex-1 mr-2">
              <Cloud className="w-4 h-4 text-emerald-400 shrink-0" />
              <span className="text-xs font-semibold text-zinc-300 shrink-0">Remote</span>
              {selectedHost && protocolMode === 'sftp' && (
                <span
                  className="px-2 py-0.5 text-[10px] font-semibold rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 shrink-0"
                  title="Verbunden über SFTP-Subsystem"
                >
                  SFTP
                </span>
              )}
              {selectedHost && protocolMode === 'scp' && (
                <span
                  className="px-2 py-0.5 text-[10px] font-semibold rounded-full bg-amber-500/15 text-amber-300 border border-amber-500/30 shrink-0 cursor-help"
                  title="SFTP-Subsystem ist auf dem Server nicht verfügbar. Wayterm verwendet automatisch den SSH/SCP-Modus."
                >
                  SCP-Fallback
                </span>
              )}
              <SFTPPathBar
                path={remotePath}
                accent="emerald"
                disabled={!selectedHost}
                onNavigate={(p) => selectedHost && loadRemoteFiles(selectedHost, p)}
                onSubmitPath={(input) =>
                  selectedHost && loadRemoteFiles(selectedHost, resolvePathInput(remotePath, input))
                }
              />
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button
                onClick={() => {
                  setIsCreatingFolder((prev) => !prev);
                  setNewFolderName('');
                  setRenameItem(null);
                }}
                disabled={!selectedHost}
                className="p-1 hover:bg-zinc-800 rounded text-zinc-400 hover:text-zinc-200 disabled:opacity-30"
                title="Neues Verzeichnis anlegen"
              >
                <FolderPlus className="w-3.5 h-3.5" />
              </button>
              <button
                onClick={navigateRemoteUp}
                disabled={!selectedHost}
                className="p-1 hover:bg-zinc-800 rounded text-zinc-400 hover:text-zinc-200 disabled:opacity-30"
                title="Übergeordneter Ordner"
              >
                <ArrowUp className="w-3.5 h-3.5" />
              </button>
              <button
                onClick={() => selectedHost && loadRemoteFiles(selectedHost, remotePath)}
                disabled={!selectedHost}
                className="p-1 hover:bg-zinc-800 rounded text-zinc-400 hover:text-zinc-200 disabled:opacity-30"
                title="Aktualisieren"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingRemote ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>

          {/* SCP-Fallback Mode Subtitle */}
          {selectedHost && protocolMode === 'scp' && (
            <div className="px-3 py-1.5 bg-amber-500/10 border-b border-amber-500/20 flex items-center gap-2 text-[11px] text-amber-300">
              <AlertCircle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
              <span className="truncate">
                SFTP-Subsystem auf dem Server nicht verfügbar – Wayterm nutzt automatisch den SSH/SCP-Modus.
              </span>
            </div>
          )}

          {/* Inline New Folder Form */}
          {selectedHost && isCreatingFolder && (
            <form
              onSubmit={handleCreateRemoteDirSubmit}
              className="p-2.5 bg-zinc-900/95 border-b border-zinc-800 flex items-center gap-2"
            >
              <FolderPlus className="w-4 h-4 text-emerald-400 shrink-0" />
              <input
                type="text"
                autoFocus
                value={newFolderName}
                onChange={(e) => setNewFolderName(e.target.value)}
                placeholder="Name des neuen Ordners..."
                className="flex-1 bg-zinc-950 border border-zinc-700 rounded-lg px-2.5 py-1 text-xs text-zinc-100 focus:outline-none focus:border-emerald-500"
              />
              <button
                type="submit"
                className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg text-xs font-medium transition-colors"
              >
                Erstellen
              </button>
              <button
                type="button"
                onClick={() => {
                  setIsCreatingFolder(false);
                  setNewFolderName('');
                }}
                className="p-1 text-zinc-400 hover:text-zinc-200 rounded"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </form>
          )}

          {/* Inline Rename Form */}
          {selectedHost && renameItem && (
            <form
              onSubmit={handleRenameSubmit}
              className="p-2.5 bg-zinc-900/95 border-b border-zinc-800 flex items-center gap-2"
            >
              <Edit2 className="w-3.5 h-3.5 text-blue-400 shrink-0" />
              <input
                type="text"
                autoFocus
                value={renameValue}
                onChange={(e) => setRenameValue(e.target.value)}
                placeholder="Neuer Name..."
                className="flex-1 bg-zinc-950 border border-zinc-700 rounded-lg px-2.5 py-1 text-xs text-zinc-100 focus:outline-none focus:border-blue-500"
              />
              <button
                type="submit"
                className="px-2.5 py-1 bg-blue-600 hover:bg-blue-500 text-white rounded-lg text-xs font-medium transition-colors"
              >
                Umbenennen
              </button>
              <button
                type="button"
                onClick={() => setRenameItem(null)}
                className="p-1 text-zinc-400 hover:text-zinc-200 rounded"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </form>
          )}

          {/* Remote File List */}
          <div
            ref={remoteVirtual.containerRef}
            onScroll={remoteVirtual.onScroll}
            className="flex-1 overflow-y-auto p-2 space-y-1"
          >
            {!selectedHost ? (
              <div className="h-full flex items-center justify-center text-xs text-zinc-500">
                Wähle oben einen Server aus, um dessen Dateien anzuzeigen.
              </div>
            ) : remoteError && isLoginRequired(remoteError) ? (
              <div className="h-full flex flex-col items-center justify-center gap-3 text-xs text-zinc-400">
                <p>{LOGIN_REQUIRED}</p>
                <button
                  type="button"
                  onClick={() => loadRemoteFiles(selectedHost, remotePath)}
                  className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white font-medium rounded-lg transition-colors"
                >
                  Anmelden
                </button>
              </div>
            ) : remoteError ? (
              remoteError.includes('SFTP-Subsystem') || remoteError.includes('subsystem: sftp') || remoteError.includes('sftp-server') ? (
                <div className="h-full flex flex-col items-center justify-center p-5 text-center max-w-lg mx-auto">
                  <div className="w-12 h-12 rounded-2xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-400 mb-3">
                    <AlertCircle className="w-6 h-6" />
                  </div>
                  <h4 className="text-sm font-semibold text-zinc-100 mb-1">
                    SFTP-Subsystem auf diesem Server nicht verfügbar
                  </h4>
                  <p className="text-xs text-zinc-400 mb-4 leading-relaxed">
                    Der SSH-Server hat den Start des SFTP-Dienstes verweigert (<span className="text-amber-300 font-mono text-[11px]">Unable to start subsystem: sftp</span>).
                  </p>

                  <div className="w-full bg-zinc-950 border border-zinc-800 rounded-xl p-3 text-left mb-4 space-y-2">
                    <div className="text-[11px] font-medium text-zinc-300 flex items-center justify-between">
                      <span>Lösung 1 (Debian/Ubuntu/Linux Server):</span>
                      <button
                        type="button"
                        onClick={() => {
                          navigator.clipboard.writeText('sudo apt update && sudo apt install -y openssh-sftp-server');
                          setCopiedCommand(true);
                          setTimeout(() => setCopiedCommand(false), 2000);
                        }}
                        className="text-[10px] text-zinc-400 hover:text-zinc-200 flex items-center gap-1 bg-zinc-800 px-2 py-0.5 rounded transition-colors"
                      >
                        {copiedCommand ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                        <span>{copiedCommand ? 'Kopiert' : 'Kopieren'}</span>
                      </button>
                    </div>
                    <pre className="text-[11px] font-mono text-emerald-400 bg-zinc-900/80 p-2 rounded border border-zinc-800/80 overflow-x-auto select-all">
                      sudo apt update && sudo apt install -y openssh-sftp-server
                    </pre>

                    <div className="text-[11px] font-medium text-zinc-300 pt-1 border-t border-zinc-800/60">
                      <span>Lösung 2 (/etc/ssh/sshd_config):</span>
                    </div>
                    <pre className="text-[11px] font-mono text-zinc-300 bg-zinc-900/80 p-2 rounded border border-zinc-800/80 overflow-x-auto select-all">
                      Subsystem sftp internal-sftp
                    </pre>
                    <p className="text-[10px] text-zinc-500">
                      Danach sshd neu starten: <code className="text-zinc-400 font-mono">sudo systemctl restart ssh</code>
                    </p>
                  </div>

                  <div className="flex items-center gap-2 flex-wrap justify-center">
                    {onOpenTerminal && selectedHost && (
                      <button
                        type="button"
                        onClick={() => onOpenTerminal(selectedHost)}
                        className="px-3 py-1.5 bg-blue-600 hover:bg-blue-500 text-white rounded-lg text-xs font-medium flex items-center gap-1.5 transition-colors shadow-sm"
                        title="Terminal mit diesem Host öffnen, um den Befehl auszuführen"
                      >
                        <Terminal className="w-3.5 h-3.5" />
                        <span>Im Terminal ausführen</span>
                      </button>
                    )}
                    {onOpenSCP && selectedHost && (
                      <button
                        type="button"
                        onClick={() => onOpenSCP(selectedHost)}
                        className="px-3 py-1.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-700 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-colors"
                        title="SCP nutzen (funktioniert auch ohne SFTP-Subsystem)"
                      >
                        <Send className="w-3.5 h-3.5 text-purple-400" />
                        <span>SCP nutzen</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => selectedHost && loadRemoteFiles(selectedHost, remotePath)}
                      className="px-3 py-1.5 hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 rounded-lg text-xs transition-colors"
                    >
                      Erneut prüfen
                    </button>
                  </div>
                </div>
              ) : (
                <div className="h-full flex flex-col items-center justify-center p-6 text-center text-xs text-red-400 max-w-sm mx-auto">
                  <AlertCircle className="w-8 h-8 mb-2 text-red-400" />
                  <p className="font-semibold text-zinc-200 mb-1">Fehler beim Laden des Verzeichnisses</p>
                  <p className="text-zinc-400 mb-3">{remoteError}</p>
                  <button
                    type="button"
                    onClick={() => selectedHost && loadRemoteFiles(selectedHost, remotePath)}
                    className="px-3 py-1.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 rounded-lg text-xs"
                  >
                    Erneut versuchen
                  </button>
                </div>
              )
            ) : remoteFiles.length === 0 && !loadingRemote ? (
              <div className="h-full flex items-center justify-center text-xs text-zinc-500">
                Verzeichnis ist leer.
              </div>
            ) : (
              <>
              {remoteVirtual.padTop > 0 && (
                <div aria-hidden style={{ height: remoteVirtual.padTop }} />
              )}
              {remoteFiles.slice(remoteVirtual.start, remoteVirtual.end).map((file) => {
                const isSelected = selectedRemote?.path === file.path;
                return (
                  <div
                    key={file.path}
                    data-vrow
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData(
                        'application/x-wayterm-remote',
                        JSON.stringify({
                          path: file.path,
                          name: file.name,
                          isDirectory: file.isDirectory,
                        })
                      );
                      e.dataTransfer.effectAllowed = 'copy';
                    }}
                    onClick={() => setSelectedRemote(file)}
                    onDoubleClick={() => {
                      if (file.isDirectory && selectedHost) {
                        loadRemoteFiles(selectedHost, file.path);
                      } else if (!file.isDirectory && selectedHost) {
                        handleOpenRemoteFile(file);
                      }
                    }}
                    className={`flex items-center justify-between px-2.5 py-1.5 rounded-lg text-xs cursor-pointer select-none transition-colors ${
                      isSelected
                        ? 'bg-emerald-600 text-white'
                        : 'hover:bg-zinc-800 text-zinc-300'
                    }`}
                  >
                    <div className="flex items-center gap-2 truncate">
                      {file.isDirectory ? (
                        <Folder className="w-4 h-4 text-amber-400 shrink-0" />
                      ) : (
                        <File className="w-4 h-4 text-zinc-400 shrink-0" />
                      )}
                      <span className="truncate">{file.name}</span>
                    </div>
                    <div className="flex items-center gap-3 shrink-0">
                      <span className="text-[10px] text-zinc-500 font-mono">
                        {file.permissions}
                      </span>
                      {!file.isDirectory && (
                        <span className="text-[11px] font-mono text-zinc-400">
                          {formatSize(file.size)}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
              {remoteVirtual.padBottom > 0 && (
                <div aria-hidden style={{ height: remoteVirtual.padBottom }} />
              )}
              </>
            )}
          </div>

          {/* Remote Action Bar */}
          <div className="p-2.5 border-t border-zinc-800 bg-zinc-900 flex items-center justify-between">
            <button
              onClick={() => selectedRemote && void transferItems('download', [selectedRemote])}
              disabled={!selectedRemote || !selectedHost || Boolean(activeTransferId)}
              className="flex items-center gap-1.5 px-3 py-1 bg-blue-600 hover:bg-blue-500 text-white text-xs font-medium rounded-lg transition-colors disabled:opacity-40"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Herunterladen</span>
            </button>
            {selectedRemote && !selectedRemote.isDirectory && (
              <button
                type="button"
                onClick={() => handleOpenRemoteFile(selectedRemote)}
                className="flex items-center gap-1.5 px-3 py-1 bg-zinc-800 hover:bg-zinc-700 text-blue-300 text-xs font-medium rounded-lg transition-colors border border-blue-500/30 cursor-pointer"
                title="Datei im Editor ansehen / bearbeiten"
              >
                <FileText className="w-3.5 h-3.5 text-blue-400" />
                <span>Bearbeiten</span>
              </button>
            )}

            <div className="flex items-center gap-2 min-w-0">
              <span className="text-[11px] text-zinc-400 truncate max-w-[160px]">
                {selectedRemote
                  ? `${selectedRemote.name}${selectedRemote.isDirectory ? ' (Ordner)' : ''}`
                  : ''}
              </span>
              {selectedRemote && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setRenameItem(selectedRemote);
                      setRenameValue(selectedRemote.name);
                      setIsCreatingFolder(false);
                    }}
                    className="p-1 hover:bg-blue-500/10 text-zinc-400 hover:text-blue-400 rounded transition-colors"
                    title="Umbenennen"
                  >
                    <Edit2 className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setDeleteConfirmItem(selectedRemote)}
                    className="p-1 hover:bg-red-500/10 text-zinc-400 hover:text-red-400 rounded transition-colors"
                    title="Auf Server löschen"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      </div>

      {overwritePrompt}

      {/* Delete Confirmation Modal */}
      {deleteConfirmItem && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <div className="bg-zinc-900 border border-zinc-700 rounded-2xl w-full max-w-md shadow-2xl overflow-hidden">
            <div className="px-5 py-4 border-b border-zinc-800 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-lg bg-red-500/10 border border-red-500/20 flex items-center justify-center text-red-400">
                  <Trash2 className="w-4 h-4" />
                </div>
                <h3 className="font-semibold text-sm text-zinc-100">
                  {deleteConfirmItem.isDirectory ? 'Ordner löschen' : 'Datei löschen'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setDeleteConfirmItem(null)}
                className="p-1 hover:bg-zinc-800 rounded-md text-zinc-400 hover:text-zinc-200"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-4">
              <p className="text-xs text-zinc-300 leading-relaxed">
                Soll{' '}
                <span className="font-mono font-semibold text-zinc-100">
                  &quot;{deleteConfirmItem.name}&quot;
                </span>{' '}
                {deleteConfirmItem.isDirectory
                  ? 'inklusive aller enthaltenen Dateien und Unterordner '
                  : ''}
                auf dem Server wirklich unwiderruflich gelöscht werden?
              </p>
              <div className="flex items-center justify-end gap-2 pt-2 border-t border-zinc-800">
                <button
                  type="button"
                  onClick={() => setDeleteConfirmItem(null)}
                  className="px-3 py-1.5 text-xs text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 rounded-lg transition-colors"
                >
                  Abbrechen
                </button>
                <button
                  type="button"
                  onClick={handleConfirmDeleteRemote}
                  className="px-4 py-1.5 bg-red-600 hover:bg-red-500 text-white text-xs font-medium rounded-lg transition-colors shadow-sm"
                >
                  Endgültig löschen
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      {/* Remote File Quick Editor Modal */}
      {editor && (
        <SFTPFileEditorModal
          key={editor.requestId}
          onClose={() => setEditor(null)}
          fileName={editor.file.name}
          filePath={editor.file.path}
          initialContent={editor.content}
          onSave={handleSaveRemoteFile}
          readOnlyReason={
            editor.isUtf8
              ? undefined
              : 'Nur Ansicht: Die Datei ist nicht UTF-8-kodiert und würde beim Speichern beschädigt.'
          }
        />
      )}
    </div>
  );
};
