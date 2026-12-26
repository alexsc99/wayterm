import type { SSHHost } from '../types';

/** Picks the hosts to change out of all saved ones and returns them with their new values. */
export type HostChange = (hosts: readonly SSHHost[]) => SSHHost[];

/**
 * Changes saved hosts one after the other. A host is always saved as a whole, so every change has to start from the
 * result of the one before. The list on the screen shows that a moment later: two quick clicks would undo each other.
 */
export class HostChanges {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private hosts: readonly SSHHost[]) {}

  /** The hosts as they are saved now. */
  update(hosts: readonly SSHHost[]): void {
    this.hosts = hosts;
  }

  /** `save` returns false if nothing was saved. */
  apply(change: HostChange, save: (changed: SSHHost[]) => Promise<boolean>): Promise<boolean> {
    const run = this.queue.then(async () => {
      const changed = change(this.hosts);
      if (changed.length === 0) return true;
      const isSaved = await save(changed);
      if (isSaved) {
        const byId = new Map(changed.map((host) => [host.id, host]));
        this.hosts = this.hosts.map((host) => byId.get(host.id) ?? host);
      }
      return isSaved;
    });
    this.queue = run.catch(() => false);
    return run;
  }
}
