import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { WithCredentials } from '../../hooks/useLoginDialogs';
import type { RemoteFileItem, SSHHost } from '../../types';
import { isLoginRequired, LOGIN_REQUIRED } from '../../utils/credentials';
import { hasSameLogin } from '../../utils/savedHost';

type ProtocolMode = 'sftp' | 'scp';

interface RemoteFolderOptions {
  host: SSHHost | null;
  /** False for the host that is shown until the user has chosen one. Its login must not ask for anything. */
  isChosen: boolean;
  /** Listings are only fetched while the file manager is visible. */
  isActive: boolean;
  /** Folder to open for the host with `hostId` (new `nonce` = new request). */
  requestedPath?: { hostId: string; path: string; nonce: number } | null;
  withCredentials: WithCredentials;
  /** Receives the host completed by the secrets the user has entered. */
  onLogin: (host: SSHHost) => void;
  /** The list belongs to another host now. */
  onHostChange: () => void;
  onRefreshError: (text: string) => void;
}

export interface RemoteFolder {
  path: string;
  files: RemoteFileItem[];
  /** The list shows the content of `path`. */
  isListed: boolean;
  error: string | null;
  isLoading: boolean;
  protocolMode: ProtocolMode | null;
  load: (path: string) => void;
  /** Loads the folder again without a login, but only if the list still shows it. */
  refresh: (hostId: string, path: string) => void;
  /** A transfer has found out what a server can do. */
  noteProtocol: (hostId: string, mode: ProtocolMode) => void;
}

const NO_FILES: RemoteFileItem[] = [];

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Folder of the chosen server in the right list. */
export function useRemoteFolder(options: RemoteFolderOptions): RemoteFolder {
  const { host, isActive, requestedPath } = options;
  const [path, setPath] = useState('.');
  const [files, setFiles] = useState(NO_FILES);
  const [isListed, setIsListed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [protocolMode, setProtocolMode] = useState<ProtocolMode | null>(null);

  // Before the effects below, which use it
  const latest = useRef(options);
  useLayoutEffect(() => {
    latest.current = options;
  });

  // Protects against answers for a host or folder that is not wanted any more
  const lastRequestRef = useRef(0);
  /** Load that is under way in the main process. */
  const loadIdRef = useRef('');
  /** Folder of the load under way, otherwise the one that is shown. Null while there is an error instead. */
  const wantedPathRef = useRef<string | null>(null);
  /** Something has come into the folder while it was being loaded. */
  const isOutdatedRef = useRef(false);
  const [outdatedListings, setOutdatedListings] = useState(0);
  /** Host that everything above belongs to. */
  const shownHostRef = useRef<SSHHost | null>(null);
  /** The initial listing is still to be loaded when the file manager becomes visible. */
  const isInitialLoadPendingRef = useRef(false);

  /**
   * `automatic`: the user did not ask for it, so no login dialog may open.
   * `quiet`: neither may the list disappear if it fails.
   */
  const load = useCallback(async (target: SSHHost, dir: string, mode: 'asked' | 'automatic' | 'quiet'): Promise<void> => {
    const api = window.electronAPI;
    if (!api) return;
    const { withCredentials, onLogin, onRefreshError } = latest.current;
    const request = ++lastRequestRef.current;
    const isCurrent = () => request === lastRequestRef.current;
    const requestId = `list_${Date.now()}_${request}`;
    const formerId = loadIdRef.current;
    loadIdRef.current = requestId;
    wantedPathRef.current = dir;
    isOutdatedRef.current = false;
    isInitialLoadPendingRef.current = false;
    if (mode !== 'quiet') {
      setIsLoading(true);
      setError(null);
    }

    let resolved = dir;
    const loadWithoutLogin = async () => {
      // First the listing, because it is the only request that can log in without asking
      const items = await api.listSFTP(target, dir, { automatic: true, requestId });
      resolved = await api.resolveSFTPPath(target, dir, requestId);
      return { host: target, items };
    };
    try {
      const loading = mode !== 'asked' ? loadWithoutLogin() : withCredentials(target, async (current) => {
        try {
          if (!isCurrent()) return null;
          // Absolute path instead of `.` / `..`, so navigation is not confined to the start directory
          resolved = await api.resolveSFTPPath(current, dir, requestId);
          if (!isCurrent()) return null;
          wantedPathRef.current = resolved;
          return { host: current, items: await api.listSFTP(current, resolved, { requestId }) };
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
      if (listing.host !== target) onLogin(listing.host);
      wantedPathRef.current = resolved;
      setFiles(listing.items);
      setPath(resolved);
      setIsListed(true);
      setError(null);

      const protocol = await api.getSFTPProtocolMode(listing.host).catch((): ProtocolMode => 'sftp');
      if (isCurrent()) setProtocolMode(protocol);
    } catch (err: unknown) {
      if (!isCurrent()) return;
      const message = messageOf(err);
      if (mode === 'quiet') {
        onRefreshError(`Die Liste konnte nicht aktualisiert werden: ${message}`);
        return;
      }
      wantedPathRef.current = null;
      setError(resolved.startsWith('/') ? `${resolved}: ${message}` : message);
      setFiles(NO_FILES);
      setIsListed(false);
      if (isLoginRequired(message)) {
        // „Anmelden“ goes on with this directory
        setPath(resolved);
        // By the next visit the user may have logged in elsewhere, or have chosen the host
        isInitialLoadPendingRef.current = mode === 'automatic';
      }
    } finally {
      if (isCurrent()) {
        loadIdRef.current = '';
        setIsLoading(false);
        if (isOutdatedRef.current) setOutdatedListings((count) => count + 1);
      }
    }
  }, []);

  const refresh = useCallback((hostId: string, changed: string) => {
    const { host: shown } = latest.current;
    if (shown?.id !== hostId || wantedPathRef.current !== changed) return;
    if (loadIdRef.current) isOutdatedRef.current = true;
    else void load(shown, changed, 'quiet');
  }, [load]);

  const noteProtocol = useCallback((hostId: string, mode: ProtocolMode) => {
    if (latest.current.host?.id === hostId) setProtocolMode(mode);
  }, []);

  // The list may have been read before the last file was there.
  useEffect(() => {
    const { host: shown } = latest.current;
    if (outdatedListings === 0 || loadIdRef.current || !shown || wantedPathRef.current === null) return;
    void load(shown, wantedPathRef.current, 'quiet');
  }, [outdatedListings, load]);

  // Another host: reset at once; fetch only while the file manager is visible
  useEffect(() => {
    const former = shownHostRef.current;
    shownHostRef.current = host;
    // Only saved again, or completed by what the user has entered
    if (host && former && hasSameLogin(host, former)) return;
    lastRequestRef.current += 1;
    // Its login could still ask for something
    void window.electronAPI?.cancelTransfer(loadIdRef.current);
    loadIdRef.current = '';
    wantedPathRef.current = null;
    isOutdatedRef.current = false;
    isInitialLoadPendingRef.current = false;
    setFiles(NO_FILES);
    setPath('.');
    setIsListed(false);
    setError(null);
    setProtocolMode(null);
    setIsLoading(false);
    latest.current.onHostChange();

    if (!host) return;
    if (latest.current.isActive) void load(host, '.', latest.current.isChosen ? 'asked' : 'automatic');
    else isInitialLoadPendingRef.current = true;
  }, [host, load]);

  // When it becomes visible, run the deferred initial load; already loaded listings are kept
  useEffect(() => {
    const { host: shown, isChosen } = latest.current;
    if (!isActive || !isInitialLoadPendingRef.current || !shown) return;
    void load(shown, '.', isChosen ? 'asked' : 'automatic');
  }, [isActive, load]);

  // Runs after the reset above, so its newer request wins over the initial '.' listing.
  const requestNonce = requestedPath?.nonce;
  useEffect(() => {
    const { host: shown, requestedPath: requested } = latest.current;
    if (requestNonce === undefined || !requested || shown?.id !== requested.hostId) return;
    void load(shown, requested.path, 'asked');
  }, [requestNonce, load]);

  return {
    path,
    files,
    isListed,
    error,
    isLoading,
    protocolMode,
    load: (dir) => {
      if (host) void load(host, dir, 'asked');
    },
    refresh,
    noteProtocol,
  };
}
