/** Name of the system as in Node (`darwin`, `win32`). A plain browser counts as macOS. */
const platform = typeof window === 'undefined' ? process.platform : window.electronAPI?.platform ?? 'darwin';

export const IS_WINDOWS = platform === 'win32';

/** For terminals on this computer, whose output comes through the pseudoconsole of Windows. */
export const windowsPty = (): { backend: 'conpty'; buildNumber: number } | undefined =>
  IS_WINDOWS ? { backend: 'conpty', buildNumber: Number(window.electronAPI?.systemVersion.split('.')[2]) || 0 } : undefined;

/** Words that differ between the systems. */
export const SYSTEM_WORDS = IS_WINDOWS
  ? {
    system: 'Windows',
    /** „auf diesem PC“ */
    thisComputer: 'diesem PC',
    ofThisComputer: 'dieses PCs',
    fileManager: 'Explorer',
    localShell: 'PowerShell',
  }
  : {
    system: 'macOS',
    thisComputer: 'diesem Mac',
    ofThisComputer: 'dieses Macs',
    fileManager: 'Finder',
    localShell: 'MacBook (zsh)',
  };
