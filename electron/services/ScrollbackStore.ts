import fs from 'fs';
import path from 'path';

/** Per-snapshot cap; larger snapshots are dropped rather than truncated mid escape sequence. */
const MAX_SNAPSHOT_CHARS = 4 * 1024 * 1024;
const VALID_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Terminal contents of open tabs, saved on quit and consumed once on the next start.
 * Files are user-only readable: scrollback can contain secrets.
 */
export class ScrollbackStore {
  constructor(private readonly dir: string) {}

  /** Replaces all stored snapshots with `snapshots` (an empty object clears the store). */
  public replaceAll(snapshots: unknown): void {
    fs.rmSync(this.dir, { recursive: true, force: true });
    if (!snapshots || typeof snapshots !== 'object') return;
    const entries = Object.entries(snapshots as Record<string, unknown>).filter(
      (entry): entry is [string, string] =>
        VALID_ID.test(entry[0]) && typeof entry[1] === 'string' && entry[1].length > 0 && entry[1].length <= MAX_SNAPSHOT_CHARS
    );
    if (entries.length === 0) return;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    for (const [id, content] of entries) {
      fs.writeFileSync(path.join(this.dir, `${id}.ans`), content, { mode: 0o600 });
    }
  }

  /** Returns the snapshot and deletes it, or null when none exists. */
  public take(id: unknown): string | null {
    if (typeof id !== 'string' || !VALID_ID.test(id)) return null;
    const file = path.join(this.dir, `${id}.ans`);
    try {
      const content = fs.readFileSync(file, 'utf8');
      fs.rmSync(file, { force: true });
      return content;
    } catch {
      return null;
    }
  }
}
