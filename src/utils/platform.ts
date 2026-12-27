import type { TransparencySupport } from './transparency';

/** Name of the system as in Node (`darwin`, `win32`). A plain browser counts as macOS. */
const platform = typeof window === 'undefined' ? process.platform : window.electronAPI?.platform ?? 'darwin';

export const IS_WINDOWS = platform === 'win32';

/** Room for the window buttons of macOS, which begin at `trafficLightPosition` (main.ts). */
export const WINDOW_BUTTONS_WIDTH = 84;

const windowsBuild = (): number => Number(window.electronAPI?.systemVersion.split('.')[2]) || 0;

/** Windows has the blur (acrylic) since Windows 11 22H2, and can only make the whole window transparent without it. */
export const TRANSPARENCY: TransparencySupport = IS_WINDOWS
  ? { blur: typeof window !== 'undefined' && windowsBuild() >= 22621, background: false }
  : { blur: true, background: true };

/** For terminals on this computer, whose output comes through the pseudoconsole of Windows. */
export const windowsPty = (): { backend: 'conpty'; buildNumber: number } | undefined =>
  IS_WINDOWS ? { backend: 'conpty', buildNumber: windowsBuild() } : undefined;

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
