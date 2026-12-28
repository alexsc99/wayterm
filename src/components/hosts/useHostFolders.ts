import { useCallback, useEffect, useMemo, useState } from 'react';
import type { SSHHost } from '../../types';
import { HOST_FOLDERS_STORAGE_KEY, readFolders } from '../../utils/hostFolders';
import { folderNames } from '../../utils/hostGroups';
import { SETTINGS_IMPORTED_EVENT } from '../../utils/settingsImport';

const load = (): string[] => {
  try {
    return readFolders(localStorage.getItem(HOST_FOLDERS_STORAGE_KEY));
  } catch {
    return [];
  }
};

export interface HostFolders {
  /** Names of all folders, sorted. */
  folders: string[];
  /** These three are only about the names, not about the hosts. False if nothing could be saved. */
  addFolder: (name: string) => boolean;
  renameFolder: (from: string, to: string) => boolean;
  removeFolder: (name: string) => boolean;
}

/** The folders of the host page. Every folder a host has ever been in stays until it is deleted. */
export function useHostFolders(hosts: readonly SSHHost[]): HostFolders {
  const [remembered, setRemembered] = useState(load);

  const edit = useCallback((change: (names: string[]) => string[]): boolean => {
    const names = load();
    const next = change(names);
    if (JSON.stringify(next) === JSON.stringify(names)) return true;
    try {
      localStorage.setItem(HOST_FOLDERS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      return false;
    }
    setRemembered(next);
    return true;
  }, []);

  useEffect(() => {
    const reload = () => setRemembered(load());
    window.addEventListener(SETTINGS_IMPORTED_EVENT, reload);
    return () => window.removeEventListener(SETTINGS_IMPORTED_EVENT, reload);
  }, []);

  useEffect(() => {
    edit((names) => folderNames(hosts, names));
  }, [hosts, edit]);

  const folders = useMemo(() => folderNames(hosts, remembered), [hosts, remembered]);
  const addFolder = useCallback((name: string) => edit((names) => folderNames([], [...names, name])), [edit]);
  const removeFolder = useCallback((name: string) => edit((names) => names.filter((other) => other !== name)), [edit]);
  const renameFolder = useCallback(
    (from: string, to: string) => edit((names) => folderNames([], [to, ...names.filter((other) => other !== from)])),
    [edit]
  );

  return { folders, addFolder, renameFolder, removeFolder };
}
