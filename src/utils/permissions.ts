import type { RemoteFileItem } from '../types';

// Unix permissions as the dialog shows them: nine bits, each of which can differ between several files.
// The list also tells setuid, setgid and sticky (`2755`). They are not in here, and stay as they are on the server.

export const PERMISSION_CLASSES = [
  { name: 'Eigentümer', shift: 6 },
  { name: 'Gruppe', shift: 3 },
  { name: 'Andere', shift: 0 },
] as const;

export const PERMISSION_RIGHTS = [
  { name: 'Lesen', bit: 4 },
  { name: 'Schreiben', bit: 2 },
  { name: 'Ausführen', bit: 1 },
] as const;

export interface PermissionChoice {
  /** Bits that all files get. */
  readonly mode: number;
  /** Bits that every file keeps as they are, because the files differ and the user has not decided. */
  readonly mixed: number;
}

type PermissionItem = Pick<RemoteFileItem, 'path' | 'permissions' | 'isDirectory'>;

const modeOf = ({ permissions }: PermissionItem): number => parseInt(permissions, 8) & 0o777;

export const hasSpecialBits = ({ permissions }: PermissionItem): boolean => parseInt(permissions, 8) > 0o777;

/** What the files have in common. */
export function commonPermissions(items: readonly PermissionItem[]): PermissionChoice {
  const modes = items.map(modeOf);
  const inAll = modes.reduce((bits, mode) => bits & mode, 0o777);
  const inAny = modes.reduce((bits, mode) => bits | mode, 0);
  return { mode: inAll, mixed: inAny & ~inAll };
}

/** After a click on a checkbox. One that differs is checked first. */
export function togglePermission({ mode, mixed }: PermissionChoice, bit: number): PermissionChoice {
  if (mixed & bit) return { mode: mode | bit, mixed: mixed & ~bit };
  return { mode: mode ^ bit, mixed };
}

/** `644`; empty as long as something differs. */
export const permissionNumber = ({ mode, mixed }: PermissionChoice): string => (mixed ? '' : mode.toString(8).padStart(3, '0'));

/** Reads what was typed, also `0644`; null if it is not a complete number. */
export const parsePermissionNumber = (text: string): number | null =>
  /^0?[0-7]{3}$/.test(text.trim()) ? parseInt(text.trim(), 8) : null;

/** `rw-r--r--`, with `?` for what differs. */
export const permissionLetters = ({ mode, mixed }: PermissionChoice): string =>
  Array.from('rwxrwxrwx', (letter, index) => {
    const bit = 0o400 >> index;
    if (mixed & bit) return '?';
    return mode & bit ? letter : '-';
  }).join('');

const modeAfter = (item: PermissionItem, { mode, mixed }: PermissionChoice): number => mode | (modeOf(item) & mixed);

/** The files by the mode they get. */
export function permissionChanges(items: readonly PermissionItem[], choice: PermissionChoice): { mode: number; paths: string[] }[] {
  const changes = new Map<number, string[]>();
  for (const item of items) {
    const mode = modeAfter(item, choice);
    const paths = changes.get(mode);
    if (paths) paths.push(item.path);
    else changes.set(mode, [item.path]);
  }
  return Array.from(changes, ([mode, paths]) => ({ mode, paths }));
}

/** True if the owner could not open one of the folders any more. */
export const locksFolder = (items: readonly PermissionItem[], choice: PermissionChoice): boolean =>
  items.some((item) => item.isDirectory && !(modeAfter(item, choice) & 0o100));
