// POSIX path helpers for the SFTP explorer's path bars (remote and local side).

/** Collapses `//`, `.` and `..` in an absolute path; relative paths only lose trailing slashes. */
export function normalizePosixPath(value: string): string {
  if (!value.startsWith('/')) {
    return value.replace(/\/+$/, '') || '.';
  }
  const segments: string[] = [];
  for (const segment of value.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      segments.pop();
    } else {
      segments.push(segment);
    }
  }
  return `/${segments.join('/')}`;
}

/** Parent directory; relative paths climb with `..` so the server can resolve them. */
export function parentPosixPath(value: string): string {
  const current = normalizePosixPath(value || '.');
  if (current === '/') return '/';
  if (current.startsWith('/')) {
    return current.slice(0, current.lastIndexOf('/')) || '/';
  }
  if (current === '.') return '..';
  const segments = current.split('/').filter(Boolean);
  if (segments.every((segment) => segment === '..')) {
    return `${current}/..`;
  }
  segments.pop();
  return segments.join('/') || '.';
}

/**
 * Target of a path typed into a path bar: absolute paths are taken as they are, relative ones
 * are joined to `current`. `~` expands to `home` when given, otherwise it is left for the server.
 */
export function resolvePathInput(current: string, input: string, home?: string): string {
  const typed = input.trim();
  if (!typed) return current;

  if (typed === '~' || typed.startsWith('~/')) {
    if (!home) return typed;
    return normalizePosixPath(`${home}/${typed.slice(1)}`);
  }
  if (typed.startsWith('/')) {
    return normalizePosixPath(typed);
  }
  if (!current || current === '.') {
    return normalizePosixPath(typed);
  }
  return normalizePosixPath(`${current}/${typed}`);
}
