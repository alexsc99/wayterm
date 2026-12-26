import path from 'path';
import type { SFTPWrapper } from 'ssh2';
import { withServerText } from '../../../src/utils/credentials';
import { plain } from '../serverText';
import { escapeShellPath, execConfirmed } from './remoteExec';
import { isPlainFileName } from './remoteNames';
import { limitRequests, normalizeSftpRemotePath } from './sftpHelpers';
import { PoolEntry } from './types';

// Changes permissions like chmod. Read, write and execute always become what `mode` says. The rest needs rules:
// - setuid, setgid and sticky stay as they are if `mode` has none of them, so a change of the other bits never
//   removes them by accident. Otherwise they are replaced, but not for files inside of folders: a folder with
//   setgid is common, while programs that run with the rights of their group must not come about on the way.
// - With `recursive`, whoever may read a folder may also enter it (`X` of chmod). Without that, 644 for a folder
//   would lock everybody out.
// - A path that is a link changes its target, like with chmod. Links inside of folders are left alone.

const TYPE_MASK = 0o170000;
const DIRECTORY = 0o040000;
const LINK = 0o120000;
const SPECIAL_BITS = 0o7000;
const OWNER_ACCESS = 0o500;
/** Enough to make up for the way to the server. Each listing keeps a folder open there, and servers limit those. */
const SFTP_REQUESTS = 16;
const SHOWN_FAILURES = 3;
const MAX_NAME_LENGTH = 80;

export interface ModeFailure {
  path: string;
  /** Words of the server. */
  reason: string;
}

export interface ModeChange {
  /** In the order in which they have to be changed. */
  paths: string[];
  recursive: boolean;
  file: number;
  folder: number;
  /** The owner can still look into changed folders. If not, their content comes first. */
  opensFolders: boolean;
}

const cleanPath = (item: string): string => path.posix.normalize(item).replace(/(.)\/+$/, '$1');

const isInside = (item: string, folder: string): boolean => item !== folder && item.startsWith(folder === '/' ? '/' : `${folder}/`);

function hasParentIn(folders: Set<string>, item: string): boolean {
  const parent = path.posix.dirname(item);
  return parent !== item && (folders.has(parent) || hasParentIn(folders, parent));
}

/** Throws if it makes no sense. */
export function planModeChange(remotePaths: string[], mode: number, recursive: boolean): ModeChange {
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o7777) {
    throw new Error('Diese Rechte gibt es nicht. Möglich sind 000 bis 7777.');
  }
  if (!Array.isArray(remotePaths) || remotePaths.length === 0) throw new Error('Es ist nichts ausgewählt.');
  // An empty path would mean the home directory.
  if (!remotePaths.every((item) => typeof item === 'string' && item.trim() !== '' && !item.includes('\0'))) {
    throw new Error('Einer der Pfade ist ungültig. Lade den Ordner neu und versuche es noch einmal.');
  }
  if (recursive && remotePaths.some((item) => cleanPath(item) === '/')) {
    throw new Error('Wayterm ändert die Rechte von „/“ nicht samt Inhalt, der Server würde danach nicht mehr funktionieren.');
  }
  const folder = recursive ? mode | ((mode & 0o444) >> 2) : mode;
  const opensFolders = (folder & OWNER_ACCESS) === OWNER_ACCESS;
  // Sorted, a folder comes before what is in it.
  const paths = [...new Set(remotePaths)].sort();
  return { paths: opensFolders ? paths : paths.reverse(), recursive, file: mode, folder, opensFolders };
}

async function changeOverSftp(sftp: SFTPWrapper, change: ModeChange): Promise<ModeFailure[]> {
  const failures = new Map<string, string>();
  const inTurn = limitRequests(SFTP_REQUESTS);

  /** Undefined if the server refuses it. Without an answer of the server the connection is lost, which ends everything. */
  const attempt = async <T>(item: string, request: (done: (error?: Error | null, result?: T) => void) => void): Promise<T | undefined> => {
    try {
      return await inTurn(() => new Promise<T | undefined>((resolve, reject) => {
        request((error, result) => (error ? reject(error) : resolve(result)));
      }));
    } catch (error: unknown) {
      if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'number') throw error;
      if (!failures.has(item)) failures.set(item, error.message);
      return undefined;
    }
  };

  const applyTo = async (item: string, current: number, isContent: boolean): Promise<void> => {
    const isFolder = (current & TYPE_MASK) === DIRECTORY;
    const wanted = isFolder ? change.folder : isContent ? change.file & ~SPECIAL_BITS : change.file;
    const kept = wanted & SPECIAL_BITS ? 0 : current & SPECIAL_BITS;
    const setMode = () => attempt<void>(item, (done) => sftp.chmod(item, wanted | kept, done));
    if (!isFolder || !change.recursive) {
      await setMode();
      return;
    }
    if (change.opensFolders) await setMode();
    const entries = await attempt<Array<{ filename: string; attrs: { mode?: number } }>>(item, (done) => sftp.readdir(item, done));
    await Promise.all((entries ?? []).filter(({ filename }) => isPlainFileName(filename)).map(async ({ filename, attrs }) => {
      const child = path.posix.join(item, filename);
      let mode = attrs.mode ?? 0;
      if (!(mode & TYPE_MASK)) {
        // Some servers leave out the type in a listing.
        const stats = await attempt<{ mode?: number }>(child, (done) => sftp.lstat(child, done));
        if (!stats) return;
        mode = stats.mode ?? 0;
        // It could be a link that leads somewhere else.
        if (!(mode & TYPE_MASK)) failures.set(child, '');
      }
      const type = mode & TYPE_MASK;
      if (type && type !== LINK) await applyTo(child, mode, true);
    }));
    if (!change.opensFolders) await setMode();
  };

  const applyToSelected = async (item: string): Promise<void> => {
    const stats = await attempt<{ mode?: number }>(item, (done) => sftp.stat(item, done));
    if (stats) await applyTo(item, stats.mode ?? 0, false);
  };

  const items = await Promise.all(change.paths.map((item) => normalizeSftpRemotePath(sftp, item)));
  const selected = new Set(items);
  if (items.some((item) => hasParentIn(selected, item))) {
    // A folder and what is selected inside of it keep their order.
    for (const item of items) await applyToSelected(item);
  } else {
    await Promise.all(items.map(applyToSelected));
  }
  return [...failures].map(([item, reason]) => ({ path: item, reason }));
}

/** For chmod: clauses with `+` and `-` leave the special bits alone, and five digits replace them for folders as well. */
function chmodArgument(mode: number): string {
  if (mode & SPECIAL_BITS) return mode.toString(8).padStart(5, '0');
  const clauses = ['u', 'g', 'o'].flatMap((who, index) => {
    const bits = mode >> (6 - 3 * index);
    const granted = ['r', 'w', 'x'].filter((_letter, position) => bits & (4 >> position)).join('');
    const denied = ['r', 'w', 'x'].filter((letter) => !granted.includes(letter)).join('');
    return [granted && `${who}+${granted}`, denied && `${who}-${denied}`];
  });
  return clauses.filter(Boolean).join(',');
}

/** So many files are tried once more together if something is wrong with one of thousands. */
const GROUP_SIZE = 40;
const GROUP = Array.from({ length: GROUP_SIZE }, (_item, index) => `"\${${index + 1}}"`).join(' ');

/**
 * Reports every failure as three fields that end with a null byte: its kind, the path and the words of the server.
 * `entry` is one that has not been changed, `search` a problem of `find` somewhere below the path.
 *
 * chmod gets many files at once, because a process for each of them would take minutes. Which of them have failed is
 * found out by trying again with fewer: its messages look different everywhere, but there is one line for each file.
 * Only the second complaint counts, as chmod of macOS also complains about a closed folder that it has just opened.
 */
const SHELL_FUNCTIONS = String.raw`
exec 3>&1 2>/dev/null
LC_ALL=C
export LC_ALL
change='mode=$1
shift
newline="
"
change() {
  chmod "$mode" "$@" 2>/dev/null && return
  words=$(chmod "$mode" "$@" 2>&1) && return
  lines=0
  while read -r line; do
    lines=$((lines + 1))
    last=$line
  done <<END
$words
END
  case "$*" in *"$newline"*) lines=0;; esac
  if [ $# -eq 1 ] || [ $# -eq "$lines" ]; then
    for item in "$@"; do printf "entry\0%s\0%s\0" "$item" "$last"; done
  else
    for item in "$@"; do change "$item"; done
  fi
}
'
together=$change'chmod "$mode" "$@" 2>/dev/null && exit
while [ $# -gt ${GROUP_SIZE} ]; do
  change ${GROUP}
  shift ${GROUP_SIZE}
done
change "$@"'
one_by_one=$change'for path in "$@"; do change "$path"; done'
unreadable='for item in "$@"; do
  if [ ! -r "$item" ] || [ ! -x "$item" ]; then
    printf "entry\0%s\0%s\0" "$item" "$(ls -a "$item/." 2>&1 >/dev/null)"
  fi
done'
search() {
  reason=$(find "$root" "$@" 2>&1 >&3 </dev/null) || printf 'search\0%s\0%s\0' "$root" "$reason"
}
`;

/** Without a new process: the length of its arguments is limited, and nobody would notice that it has not started. */
const changeHere = (mode: string, quotedPaths: string): string => `(set -- ${mode} ${quotedPaths}; eval "$together") </dev/null`;

function shellScript(change: ModeChange): string {
  // Without `./`, a name that begins with a hyphen would be an option.
  const quoted = change.paths.map((item) => escapeShellPath(/^[/~]/.test(item) ? item : `./${item}`)).join(' ');
  const named = chmodArgument(change.file);
  if (!change.recursive) return `${SHELL_FUNCTIONS}${changeHere(named, quoted)}\nexit 0\n`;

  const folder = chmodArgument(change.folder);
  const files = `search ! -type d ! -type l -exec sh -c "$together" sh ${chmodArgument(change.file & ~SPECIAL_BITS)} {} +`;
  const passes = change.opensFolders
    ? [
        // Closed folders one at a time, before `find` wants to look into them. That of macOS does not even begin with one.
        changeHere(folder, '"$root"'),
        `search -type d ! -perm -0500 -exec sh -c "$together" sh ${folder} {} \\;`,
        `search -type d -exec sh -c "$together" sh ${folder} {} +`,
        files,
      ]
    : [
        // What `find` cannot look into stays as it is.
        'search -type d -exec sh -c "$unreadable" sh {} +',
        files,
        // One after the other: a second attempt at several would already stand in front of closed folders.
        `search -depth -type d -exec sh -c "$one_by_one" sh ${folder} {} +`,
      ];
  return `${SHELL_FUNCTIONS}for root in ${quoted}; do
if [ -d "$root" ]; then
root=$root/
${passes.join('\n')}
else
${changeHere(named, '"$root"')}
fi
done
exit 0
`;
}

async function changeOverShell(client: PoolEntry['client'], change: ModeChange): Promise<ModeFailure[]> {
  const answer = await execConfirmed(
    client,
    'sh -s',
    'Der Server hat nicht bestätigt, dass die Rechte geändert sind. Lade den Ordner neu und sieh nach.',
    Buffer.from(shellScript(change))
  ).catch((error: Error) => {
    if (!error.message.startsWith('Zeitüberschreitung')) throw error;
    throw new Error('Der Server war nach zwei Minuten noch nicht fertig. Vielleicht ist erst ein Teil der Rechte geändert. Lade den Ordner neu und versuche es noch einmal.');
  });

  const entries = new Map<string, string>();
  const searches = new Map<string, string>();
  const fields = answer.toString('utf8').split('\0');
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const [kind, item, words] = fields.slice(index, index + 3);
    const target = kind === 'entry' ? entries : searches;
    // `chmod: a.txt: Operation not permitted`: the name is known already.
    const reason = kind === 'entry' ? words.slice(words.lastIndexOf(': ') + 1) : words.split('\n')[0];
    if (!target.has(cleanPath(item))) target.set(cleanPath(item), reason);
  }
  // `find` also complains about folders that are in the list by name.
  for (const [root, reason] of searches) {
    if (![...entries.keys()].some((item) => item === root || isInside(item, root))) entries.set(root, reason);
  }
  return [...entries].map(([item, reason]) => ({ path: item, reason }));
}

/** Changes what it can and resolves with the rest, so that one foreign file does not stop everything else. */
export async function changeMode(entry: PoolEntry, change: ModeChange): Promise<ModeFailure[]> {
  const failures = entry.mode === 'scp' || !entry.sftp
    ? await changeOverShell(entry.client, change)
    : await changeOverSftp(entry.sftp, change);
  return failures.sort((a, b) => a.path.localeCompare(b.path, 'de', { numeric: true }));
}

export function describeModeFailures(failures: ModeFailure[], { paths }: ModeChange): string {
  const roots = paths.map(cleanPath);
  const nameOf = (item: string): string => {
    const root = roots.find((candidate) => item === candidate || isInside(item, candidate));
    const name = plain(root && root !== '/' ? path.posix.relative(path.posix.dirname(root), item) : item).replace(/\s+/g, ' ').replace(/[„“”]/g, '"');
    const letters = [...name];
    // The end tells more than the beginning.
    return `„${letters.length > MAX_NAME_LENGTH ? `…${letters.slice(-MAX_NAME_LENGTH).join('')}` : name}“`;
  };
  const names = failures.slice(0, SHOWN_FAILURES).map((failure) => nameOf(failure.path)).join(', ');
  const more = failures.length > SHOWN_FAILURES ? ` und ${failures.length - SHOWN_FAILURES} weitere` : '';
  const reason = failures.find((failure) => failure.reason)?.reason ?? '';
  const hint = /permission denied|not permitted/i.test(reason) ? ' Das dürfen nur der Eigentümer und root.' : '';
  const what = failures.length === 1
    ? `Die Rechte von ${names} ließen sich nicht ändern.`
    : `Bei ${failures.length} Einträgen ließen sich die Rechte nicht ändern: ${names}${more}.`;
  return withServerText(`${what}${hint}`, plain(reason));
}
