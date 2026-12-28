import { cleanGroupName, MAX_GROUP_LENGTH } from './hostEdit';

/**
 * Names of the folders on the host page. A host only knows the name of its own folder, so without this list a folder
 * would be gone with its last host.
 */
export const HOST_FOLDERS_STORAGE_KEY = 'putty_plus_host_folders';

/** The names in a stored value; whatever is not one is left out. */
export function readFolders(raw: string | null): string[] {
  try {
    const names: unknown = JSON.parse(raw ?? '[]');
    if (!Array.isArray(names)) return [];
    return names
      .filter((name): name is string => typeof name === 'string')
      .map((name) => cleanGroupName(name.slice(0, MAX_GROUP_LENGTH)))
      .filter((name) => name !== '');
  } catch {
    return [];
  }
}
