import { useCallback, useEffect, useState } from 'react';
import { SETTINGS_IMPORTED_EVENT } from '../../utils/settingsImport';

const STORAGE_KEY = 'putty_plus_collapsed_groups';

function load(): Set<string> {
  try {
    const names: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
    return new Set(Array.isArray(names) ? names.filter((name) => typeof name === 'string') : []);
  } catch {
    return new Set();
  }
}

/** Names of the groups that are closed in the host list; the empty one stands for the hosts without a group. */
export function useCollapsedGroups(): {
  collapsed: ReadonlySet<string>;
  editCollapsed: (edit: (names: Set<string>) => void) => void;
} {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(load);

  useEffect(() => {
    const reload = () => setCollapsed(load());
    window.addEventListener(SETTINGS_IMPORTED_EVENT, reload);
    return () => window.removeEventListener(SETTINGS_IMPORTED_EVENT, reload);
  }, []);

  const editCollapsed = useCallback((edit: (names: Set<string>) => void) => {
    const names = load();
    const former = JSON.stringify([...names]);
    edit(names);
    const next = JSON.stringify([...names]);
    if (next === former) return;
    localStorage.setItem(STORAGE_KEY, next);
    setCollapsed(names);
  }, []);

  return { collapsed, editCollapsed };
}
