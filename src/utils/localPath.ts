import { childPath, entryTowards } from './fileList';
import { IS_WINDOWS } from './platform';
import { parentPosixPath, resolvePathInput } from './posixPath';

/** How the paths of a file system are put together, for the path bar and the list. */
export interface PathStyle {
  parent: (path: string) => string;
  /** Target of what was typed into the path bar. */
  resolve: (current: string, input: string, home?: string) => string;
  /** `name` comes from a server. */
  child: (folder: string, name: string) => string;
  /** Entry of `folder` that leads to `former`, or null. */
  entryTowards: (folder: string, former: string) => string | null;
  /** Folders on the way to `path`, the outermost first. */
  steps: (path: string) => { name: string; path: string }[];
}

export const POSIX_PATHS: PathStyle = {
  parent: parentPosixPath,
  resolve: resolvePathInput,
  child: childPath,
  entryTowards,
  steps: (path) => {
    const isAbsolute = path.startsWith('/');
    const names = path.split('/').filter(Boolean);
    return [
      { name: isAbsolute ? '/' : '.', path: isAbsolute ? '/' : '.' },
      ...names.map((name, index) => ({ name, path: (isAbsolute ? '/' : '') + names.slice(0, index + 1).join('/') })),
    ];
  },
};

// ── Windows ────────────────────────────────────────────────────────────

/** Stands for the list of all drives, which has no path of its own. */
export const DRIVES = '/';

const SPECIAL: Readonly<Record<string, string>> = {
  '\\': '＼', '/': '／', ':': '：', '*': '＊', '?': '？', '"': '＂', '<': '＜', '>': '＞', '|': '｜',
};

/**
 * File name for Windows. Linux allows characters there that Windows does not, and some of them are dangerous: with
 * `..\` a file would leave its folder, and `a:b` would be hidden inside of another file. They are replaced by
 * characters that look the same.
 */
export function windowsFileName(name: string): string {
  const safe = name
    .replace(/[\\/:*?"<>|]/g, (character) => SPECIAL[character])
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f]/g, (character) => String.fromCharCode(0x2400 + character.charCodeAt(0)))
    // Windows drops these at the end without a word.
    .replace(/[. ]+$/, (end) => end.replace(/\./g, '．').replace(/ /g, '␠'));
  // Devices, with any extension.
  return safe.replace(/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(?=\.|$)/i, '$1_');
}

/** Name for a file from a server on this computer. */
export const localFileName = (name: string, isWindows = IS_WINDOWS): string => (isWindows ? windowsFileName(name) : name);

const WINDOWS_ROOT = /^(?:[a-z]:|\\\\[^\\]+\\[^\\]+)(?=\\|$)/i;

/** Root (`C:` or `\\server\share`) and folders of an absolute path; null for a relative one. */
function splitWindowsPath(path: string): { root: string; names: string[] } | null {
  const text = path.replace(/\//g, '\\');
  const [root] = WINDOWS_ROOT.exec(text) ?? [];
  if (!root) return null;
  const names: string[] = [];
  for (const name of text.slice(root.length).split('\\')) {
    if (name === '..') names.pop();
    else if (name && name !== '.') names.push(name);
  }
  return { root: /^[a-z]:$/i.test(root) ? root.toUpperCase() : root, names };
}

const joinWindowsPath = (root: string, names: readonly string[]): string => `${root}\\${names.join('\\')}`;

export const WINDOWS_PATHS: PathStyle = {
  parent: (path) => {
    const parts = splitWindowsPath(path);
    return !parts || parts.names.length === 0 ? DRIVES : joinWindowsPath(parts.root, parts.names.slice(0, -1));
  },
  resolve: (current, input, home) => {
    // Copied from the Explorer a path is in quotes.
    const typed = input.trim().replace(/^"(.*)"$/, '$1');
    if (!typed) return current;
    if (typed === '/' || typed === '\\') return DRIVES;
    const isHome = home !== undefined && /^~(?=[\\/]|$)/.test(typed);
    const wanted = splitWindowsPath(isHome ? `${home}\\${typed.slice(1)}` : typed);
    if (wanted) return joinWindowsPath(wanted.root, wanted.names);
    const here = splitWindowsPath(current);
    if (!here) return current;
    const target = splitWindowsPath(/^[\\/]/.test(typed) ? here.root + typed : `${joinWindowsPath(here.root, here.names)}\\${typed}`)!;
    return joinWindowsPath(target.root, target.names);
  },
  child: (folder, name) => `${folder.replace(/[\\/]+$/, '')}\\${windowsFileName(name)}`,
  entryTowards: (folder, former) => {
    const target = splitWindowsPath(former);
    if (!target) return null;
    if (folder === DRIVES) return joinWindowsPath(target.root, []);
    const here = splitWindowsPath(folder);
    if (!here || here.root !== target.root || here.names.length >= target.names.length) return null;
    if (here.names.some((name, index) => name !== target.names[index])) return null;
    return joinWindowsPath(target.root, target.names.slice(0, here.names.length + 1));
  },
  steps: (path) => {
    const parts = splitWindowsPath(path);
    const drives = { name: 'PC', path: DRIVES };
    if (!parts) return [drives];
    return [
      drives,
      { name: parts.root, path: joinWindowsPath(parts.root, []) },
      ...parts.names.map((name, index) => ({ name, path: joinWindowsPath(parts.root, parts.names.slice(0, index + 1)) })),
    ];
  },
};

/** Paths on this computer. Those on servers always are `POSIX_PATHS`. */
export const LOCAL_PATHS: PathStyle = IS_WINDOWS ? WINDOWS_PATHS : POSIX_PATHS;

/** Whether files can be put into a local folder. The list of drives only looks like one. */
export const isLocalFolder = (path: string, isWindows = IS_WINDOWS): boolean => !isWindows || path !== DRIVES;
