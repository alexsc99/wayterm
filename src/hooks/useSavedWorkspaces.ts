import { useCallback, useEffect, useState } from 'react';
import { loadSavedWorkspaces, storeSavedWorkspaces, type SavedWorkspace } from '../utils/savedWorkspaces';
import { SETTINGS_IMPORTED_EVENT } from '../utils/settingsImport';

/** The saved tab groups. `updateWorkspaces` returns false if the change could not be saved. */
export function useSavedWorkspaces(): {
  savedWorkspaces: SavedWorkspace[];
  updateWorkspaces: (update: (saved: SavedWorkspace[]) => SavedWorkspace[]) => boolean;
} {
  const [savedWorkspaces, setSavedWorkspaces] = useState(loadSavedWorkspaces);

  useEffect(() => {
    const reload = () => setSavedWorkspaces(loadSavedWorkspaces());
    window.addEventListener(SETTINGS_IMPORTED_EVENT, reload);
    return () => window.removeEventListener(SETTINGS_IMPORTED_EVENT, reload);
  }, []);

  const updateWorkspaces = useCallback((update: (saved: SavedWorkspace[]) => SavedWorkspace[]) => {
    const isStored = storeSavedWorkspaces(update(loadSavedWorkspaces()));
    if (isStored) setSavedWorkspaces(loadSavedWorkspaces());
    return isStored;
  }, []);

  return { savedWorkspaces, updateWorkspaces };
}
