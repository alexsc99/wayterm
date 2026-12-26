import { Client } from 'ssh2';
import path from 'path';
import { RemoteFileItem } from '../../../src/types';
import { escapeShellPath, execCommand } from './remoteExec';
import { isPlainFileName } from './remoteNames';
import { formatMode } from './sftpHelpers';

// Directory listing for SCP/exec-only hosts: parses `ls -la` output.

const MONTH_MAP: Record<string, number> = {
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11,
};

const DAY_MS = 86_400_000;

/** Type, permissions, size, time and name. The time is a number or the one that `ls` prints without being asked. */
const LS_LINE =
  /^([bcdlsp-])([rwxstST-]{9})[+@.]?\s+\d+\s+\S+\s+\S+\s+(\d+)\s+(\d{1,12}|[A-Z][a-z]{2}\s+\d+\s+(?:\d{1,2}:\d{2}|\d{4})) (.+)$/;

/** `rwxr-s---` as `2750`: the letters of setuid, setgid and sticky stand where execute is, as capitals without it. */
function parsePermissions(letters: string): string {
  let mode = 0;
  for (const [index, letter] of [...letters].entries()) {
    if (letter !== '-' && letter !== 'S' && letter !== 'T') mode |= 0o400 >> index;
    if (/[st]/i.test(letter)) mode |= [0o4000, 0o2000, 0o1000][Math.floor(index / 3)];
  }
  return formatMode(mode);
}

/** Seconds since 1970, or `Jan  2 10:30` and `Jan  2  2024` in UTC. */
function parseTimestamp(date: string): number {
  if (/^\d+$/.test(date)) return parseInt(date, 10) * 1000;
  const [monthName, day, yearOrTime] = date.split(/\s+/);
  const month = MONTH_MAP[monthName] ?? 0;
  if (!yearOrTime.includes(':')) return Date.UTC(parseInt(yearOrTime, 10), month, parseInt(day, 10));
  const [hours, minutes] = yearOrTime.split(':').map((part) => parseInt(part, 10));
  const now = new Date();
  const time = (year: number) => Date.UTC(year, month, parseInt(day, 10), hours, minutes);
  // There is no year for the last six months. The clock of the server may be ahead.
  const thisYear = time(now.getUTCFullYear());
  return thisYear - now.getTime() > 2 * DAY_MS ? time(now.getUTCFullYear() - 1) : thisYear;
}

interface LsEntry {
  type: string;
  /** With the target if it is a link. */
  name: string;
  size: number;
  modifyTime: number;
  permissions: string;
}

/** Null for everything that is no entry, e.g. the line with the total size. */
function parseLine(line: string): LsEntry | null {
  const match = LS_LINE.exec(line);
  if (!match) return null;
  const [, type, letters, size, date, name] = match;
  return { type, name, size: parseInt(size, 10), modifyTime: parseTimestamp(date), permissions: parsePermissions(letters) };
}

/** Also what `LS_LINE` does not know, like devices. */
const ENTRY_START = /^[a-zA-Z-][rwxstST?-]{9}/;

/** A line that is no entry belongs to the name above it, because names can contain line breaks. */
function parseListing(output: string): LsEntry[] {
  const entries: LsEntry[] = [];
  let current: LsEntry | null = null;
  for (const line of output.replace(/\r?\n$/, '').split(/\r?\n/)) {
    if (current && !ENTRY_START.test(line)) {
      current.name += `\n${line}`;
      continue;
    }
    current = parseLine(line);
    if (current) entries.push(current);
  }
  return entries;
}

/** The slash at the end leads through a link to its folder. Without exact times those of the server are asked for in UTC. */
const lsCommand = (directory: string, flags: string): string =>
  `sh -c 'LC_ALL=C; export LC_ALL; if ls -d --time-style=+%s / >/dev/null 2>&1; then ls ${flags} --time-style=+%s "$1"; else TZ=UTC0 ls ${flags} "$1"; fi' sh ${escapeShellPath(directory)}/`;

/** Entries with what the links among them lead to, by name. Broken links are missing. */
async function listLinkTargets(client: Client, directory: string): Promise<Map<string, LsEntry>> {
  try {
    const { stdout } = await execCommand(client, lsCommand(directory, '-laL'), 10000);
    return new Map(parseListing(stdout).filter(({ type }) => type !== 'l').map((entry) => [entry.name, entry]));
  } catch {
    // Then the links are shown as what they are.
    return new Map();
  }
}

export async function listDirectoryViaExec(client: Client, remotePath: string): Promise<RemoteFileItem[]> {
  // Names may end with a space, so an absolute path stays as it is.
  const targetPath = remotePath.startsWith('/') ? remotePath : remotePath.trim() || '.';

  let resolvedBasePath = targetPath;
  if (targetPath === '.' || targetPath === '~' || targetPath.startsWith('~/')) {
    const pwdRes = await execCommand(
      client,
      `cd ${escapeShellPath(targetPath)} 2>/dev/null && pwd`,
      10000
    );
    const resolvedLine = pwdRes.stdout.trim().split(/\r?\n/)[0];
    if (pwdRes.code === 0 && resolvedLine.startsWith('/')) {
      resolvedBasePath = resolvedLine;
    }
  }

  const res = await execCommand(client, lsCommand(targetPath, '-la'), 20000);
  const entries = parseListing(res.stdout);
  // Even an empty folder has `.` and `..`.
  if (entries.length === 0 && (res.code !== 0 || res.stderr.trim())) {
    throw new Error(res.stderr.trim() || `Verzeichnis konnte nicht gelesen werden: ${targetPath}`);
  }

  const targets = entries.some(({ type }) => type === 'l') ? await listLinkTargets(client, targetPath) : new Map<string, LsEntry>();
  const names = new Set<string>();
  const items = entries.flatMap(({ type, name: shownName, ...entry }): RemoteFileItem[] => {
    const isSymlink = type === 'l';
    const name = isSymlink ? shownName.split(' -> ')[0] : shownName;
    // The rest of a name can look like an entry. Twice the same path would mix up the list of the file manager.
    if (!isPlainFileName(name) || names.has(name)) return [];
    names.add(name);
    const target = isSymlink ? targets.get(name) : undefined;
    const isDirectory = (target?.type ?? type) === 'd';
    return [{
      name,
      path: resolvedBasePath === '.' ? name : path.posix.join(resolvedBasePath, name),
      isDirectory,
      isSymlink,
      size: target && !isDirectory ? target.size : entry.size,
      modifyTime: entry.modifyTime,
      // Those of the link itself have no effect, and nobody can change them.
      permissions: target?.permissions ?? entry.permissions,
    }];
  });

  items.sort((a, b) => {
    if (a.isDirectory === b.isDirectory) {
      return a.name.localeCompare(b.name);
    }
    return a.isDirectory ? -1 : 1;
  });

  return items;
}
