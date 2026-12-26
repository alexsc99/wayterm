import { useCallback, useEffect, useRef, useState } from 'react';
import type { LocalFileItem } from '../../types';
import { SYSTEM_WORDS } from '../../utils/platform';
import { LOCAL_PATHS } from '../../utils/localPath';

export interface LocalFolder {
  path: string;
  files: LocalFileItem[];
  isLoading: boolean;
  /** For `~` in the path bar. */
  home: string | undefined;
  load: (path: string) => void;
  goUp: () => void;
  /** Loads the folder again, but only if the list still shows it. */
  refresh: (path: string) => void;
}

const NO_FILES: LocalFileItem[] = [];

/** Folder of this Mac in the left list. `onError` has to stay the same function. */
export function useLocalFolder(onError: (text: string) => void): LocalFolder {
  const [{ path, files }, setFolder] = useState({ path: '~', files: NO_FILES });
  const [isLoading, setIsLoading] = useState(false);
  const [home, setHome] = useState<string>();
  const lastRequestRef = useRef(0);
  const shownPathRef = useRef(path);
  /** Folder of the request under way, otherwise the one that is shown. */
  const wantedPathRef = useRef(path);

  const load = useCallback(async (wanted: string) => {
    const api = window.electronAPI;
    if (!api) return;
    const request = ++lastRequestRef.current;
    wantedPathRef.current = wanted;
    setIsLoading(true);
    try {
      const items = await api.listLocalFiles(wanted);
      if (request !== lastRequestRef.current) return;
      shownPathRef.current = wanted;
      setFolder({ path: wanted, files: items });
    } catch (error: unknown) {
      if (request !== lastRequestRef.current) return;
      wantedPathRef.current = shownPathRef.current;
      onError(`Der Ordner auf ${SYSTEM_WORDS.thisComputer} konnte nicht gelesen werden: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (request === lastRequestRef.current) setIsLoading(false);
    }
  }, [onError]);

  useEffect(() => {
    void window.electronAPI?.getLocalHome().then((folder) => {
      setHome(folder);
      return load(folder);
    });
  }, [load]);

  const refresh = useCallback((changed: string) => {
    if (changed === wantedPathRef.current) void load(changed);
  }, [load]);

  return {
    path,
    files,
    isLoading,
    home,
    load: (wanted) => void load(wanted),
    goUp: () => void load(LOCAL_PATHS.parent(path)),
    refresh,
  };
}
