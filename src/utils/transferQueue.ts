import type { SSHHost, TransferProgressEvent } from '../types';
import type { OverwriteChoice } from '../components/OverwriteConfirmModal';
import { isLoginCancelled } from './credentials';
import { LOCAL_PATHS, POSIX_PATHS } from './localPath';
import { TRANSFER_CANCELLED } from './transferNotice';

/** `prepare` downloads into a temporary folder, for a drag into the Finder. */
export type TransferKind = 'upload' | 'download' | 'prepare';

export type TransferState = 'waiting' | 'running' | 'done' | 'failed' | 'cancelled';

/** Folder that files go to: on the server for uploads, on this Mac for downloads. */
export interface TransferTarget {
  readonly kind: TransferKind;
  readonly host: SSHHost;
  /** Empty for `prepare`. */
  readonly folder: string;
}

export interface TransferSource {
  readonly path: string;
  readonly name: string;
}

export interface TransferJob {
  readonly id: string;
  readonly batchId: string;
  readonly target: TransferTarget;
  readonly name: string;
  /** Several only for `prepare`. */
  readonly sourcePaths: readonly string[];
  readonly targetPath: string;
  readonly state: TransferState;
  readonly percent: number;
  readonly bytesPerSecond: number;
  /** File of a folder that is being transferred. */
  readonly currentFile: string;
  /** Why it has failed or was cancelled, or what it is waiting for. */
  readonly note: string;
  /** Entries of a folder that had to be left out. */
  readonly skipped: readonly string[];
}

export interface TransferResult {
  skipped?: readonly string[];
  /** Local copies made by `prepare`. */
  files?: readonly string[];
}

export interface OverwriteQuestion {
  target: TransferTarget;
  existingNames: string[];
  /** How many of the files do not exist at the target. */
  newCount: number;
}

/** What the queue needs from the rest of the app. Everything rejects when `signal` is aborted. */
export interface TransferBackend {
  run: (job: TransferJob, transferId: string, signal: AbortSignal) => Promise<TransferResult>;
  /** Those of the names that are taken in the target folder. */
  findExisting: (target: TransferTarget, names: string[], signal: AbortSignal) => Promise<string[]>;
  ask: (question: OverwriteQuestion, signal: AbortSignal) => Promise<OverwriteChoice>;
  /** Rejects if the server does not answer or the login fails. */
  reach: (host: SSHHost, signal: AbortSignal) => Promise<void>;
  onDone: (job: TransferJob, result: TransferResult) => void;
  /** Files have come into the folder, or parts of them. */
  onTargetChanged: (target: TransferTarget) => void;
}

/** Files that were added together and are asked about together. All of them have different names. */
interface Batch {
  readonly id: string;
  readonly target: TransferTarget;
  /** May be replaced: the user has agreed to it, or a former attempt has begun to write it. */
  readonly approved: Set<string>;
  /** When the target was looked at. */
  checkedAt: number;
  /** The first check is over. */
  isReady: boolean;
  readonly controller: AbortController;
}

/** After this time somebody else may have put something at the target. */
const CHECK_VALID_MS = 30_000;
/** A list that shows a target of many files is loaded again at most this often. */
const REPORT_INTERVAL_MS = 3000;

const NOT_CHECKED = 'Das Ziel konnte nicht geprüft werden: ';
const LEFT_OUT = 'Nicht übertragen, weil es am Ziel schon vorhanden ist.';

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export const isUnfinished = ({ state }: TransferJob): boolean => state === 'waiting' || state === 'running';

const targetKey = ({ kind, host, folder }: TransferTarget): string => JSON.stringify([kind, host.id, folder]);

/** Settles like `promise`, but rejects at once when the user cancels. */
function untilAborted<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(new Error(TRANSFER_CANCELLED));
    if (signal.aborted) cancel();
    signal.addEventListener('abort', cancel, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
  });
}

/** Files with the same name come from different folders. Each of them needs a batch, so that the user is asked. */
function splitByName(files: readonly TransferSource[]): TransferSource[][] {
  const batches: TransferSource[][] = [];
  const counts = new Map<string, number>();
  for (const file of files) {
    // On this Mac `Makefile` and `makefile` are the same file.
    const name = file.name.normalize('NFC').toLowerCase();
    const count = counts.get(name) ?? 0;
    counts.set(name, count + 1);
    batches[count] = [...(batches[count] ?? []), file];
  }
  return batches;
}

/**
 * Transfers of the file manager, one after the other. Holds what to show in `getJobs`, which returns a new
 * list after every change. It knows nothing about the lists on the screen: those can show something else by now.
 */
export class TransferQueue {
  private jobs: readonly TransferJob[] = [];
  private readonly batches = new Map<string, Batch>();
  private readonly listeners = new Set<() => void>();
  private lastId = 0;
  private isWorking = false;
  /** Transfer under way. The attempt has an id of its own, by which the main process knows it. */
  private current: { jobId: string; transferId: string; controller: AbortController } | null = null;
  private probe: AbortController | null = null;
  private lastQuestion: Promise<unknown> = Promise.resolve();
  /** Folders that have got files since they were reported. */
  private readonly changedTargets = new Map<string, TransferTarget>();
  private readonly reportedAt = new Map<string, number>();

  constructor(
    private readonly backend: TransferBackend,
    private readonly now: () => number = Date.now
  ) {}

  readonly getJobs = (): readonly TransferJob[] => this.jobs;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Returns how many files are new; the others are in the queue already, e.g. after a double click. */
  add(target: TransferTarget, files: readonly TransferSource[]): number {
    const known = new Set(this.unfinishedFor(target).map(({ sourcePaths }) => sourcePaths[0]));
    const added = files.filter(({ path }) => {
      const isNew = !known.has(path);
      known.add(path);
      return isNew;
    });
    for (const names of splitByName(added)) {
      const batch = this.createBatch(target);
      this.append(batch, names.map(({ path, name }) => ({ name, sourcePaths: [path], targetPath: (target.kind === 'download' ? LOCAL_PATHS : POSIX_PATHS).child(target.folder, name) })));
      void this.open(batch);
    }
    return added.length;
  }

  /** Downloads the entries together for a drag into the Finder; `name` stands for all of them. False if just that is under way. */
  addForDrag(host: SSHHost, name: string, sourcePaths: readonly string[]): boolean {
    const target: TransferTarget = { kind: 'prepare', host, folder: '' };
    const isQueued = this.unfinishedFor(target).some((job) => job.sourcePaths.join('\0') === sourcePaths.join('\0'));
    if (sourcePaths.length === 0 || isQueued) return false;
    const batch = this.createBatch(target);
    this.append(batch, [{ name, sourcePaths, targetPath: '' }]);
    void this.open(batch);
    return true;
  }

  progress({ transferId, percent, speedBytesPerSec, currentFile, transferred }: TransferProgressEvent): TransferJob | null {
    if (transferId !== this.current?.transferId) return null;
    const job = this.find(this.current.jobId);
    if (!job) return null;
    if (transferred > 0) this.batches.get(job.batchId)?.approved.add(job.name);
    this.update([job], {
      percent,
      bytesPerSecond: speedBytesPerSec ?? job.bytesPerSecond,
      currentFile: currentFile ?? job.currentFile,
    });
    return job;
  }

  cancel(id: string): void {
    const job = this.find(id);
    if (job?.state === 'waiting') {
      this.update([job], { state: 'cancelled', note: '' });
      this.closeSettledBatches();
    }
    if (job?.state === 'running') {
      this.update([job], { note: 'Wird abgebrochen …' });
      this.current?.controller.abort();
    }
  }

  cancelAll(): void {
    this.update(this.waiting(), { state: 'cancelled', note: '' });
    this.closeSettledBatches();
    this.probe?.abort();
    if (this.current) this.cancel(this.current.jobId);
  }

  /** Tries failed or cancelled transfers again. What was added together is asked about together again. */
  retry(ids: readonly string[]): void {
    const again = this.jobs.filter((job) => ids.includes(job.id) && (job.state === 'failed' || job.state === 'cancelled'));
    for (const formerId of new Set(again.map(({ batchId }) => batchId))) {
      const former = this.batches.get(formerId);
      if (!former) continue;
      const batch = this.createBatch(former.target, former.approved);
      this.update(again.filter(({ batchId }) => batchId === formerId), {
        batchId: batch.id,
        state: 'waiting',
        percent: 0,
        bytesPerSecond: 0,
        currentFile: '',
        note: '',
      });
      void this.open(batch);
    }
  }

  /** Takes finished transfers off the list. */
  remove(ids: readonly string[]): void {
    const removed = new Set(ids);
    this.jobs = this.jobs.filter((job) => isUnfinished(job) || !removed.has(job.id));
    const used = new Set(this.jobs.map(({ batchId }) => batchId));
    for (const id of this.batches.keys()) if (!used.has(id)) this.batches.delete(id);
    this.publish();
  }

  // ── List ─────────────────────────────────────────────────────────────

  private find(id: string): TransferJob | undefined {
    return this.jobs.find((job) => job.id === id);
  }

  private waiting(batchId?: string): TransferJob[] {
    return this.jobs.filter((job) => job.state === 'waiting' && (batchId === undefined || job.batchId === batchId));
  }

  private unfinishedFor(target: TransferTarget): TransferJob[] {
    const key = targetKey(target);
    return this.jobs.filter((job) => isUnfinished(job) && targetKey(job.target) === key);
  }

  private createBatch(target: TransferTarget, approved: Iterable<string> = []): Batch {
    const batch: Batch = {
      id: `batch-${++this.lastId}`,
      target,
      approved: new Set(approved),
      checkedAt: -Infinity,
      isReady: false,
      controller: new AbortController(),
    };
    this.batches.set(batch.id, batch);
    return batch;
  }

  private append(batch: Batch, jobs: Pick<TransferJob, 'name' | 'sourcePaths' | 'targetPath'>[]): void {
    this.jobs = [
      ...this.jobs,
      ...jobs.map((job): TransferJob => ({
        ...job,
        id: `transfer-${++this.lastId}`,
        batchId: batch.id,
        target: batch.target,
        state: 'waiting',
        percent: 0,
        bytesPerSecond: 0,
        currentFile: '',
        note: '',
        skipped: [],
      })),
    ];
    this.publish();
  }

  private update(changed: readonly TransferJob[], change: Partial<TransferJob>): void {
    if (changed.length === 0) return;
    const ids = new Set(changed.map(({ id }) => id));
    this.jobs = this.jobs.map((job) => (ids.has(job.id) ? { ...job, ...change } : job));
    this.publish();
  }

  private publish(): void {
    for (const listener of this.listeners) listener();
    this.reportTargets();
  }

  private reportTargets(): void {
    for (const [key, target] of this.changedTargets) {
      const isBusy = this.jobs.some((job) => isUnfinished(job) && targetKey(job.target) === key);
      if (isBusy && this.now() - (this.reportedAt.get(key) ?? -Infinity) < REPORT_INTERVAL_MS) continue;
      this.changedTargets.delete(key);
      if (isBusy) this.reportedAt.set(key, this.now());
      else this.reportedAt.delete(key);
      this.backend.onTargetChanged(target);
    }
  }

  /** Nobody waits for the check or question of a batch without waiting files any more. */
  private closeSettledBatches(): void {
    for (const batch of this.batches.values()) {
      if (this.waiting(batch.id).length === 0) batch.controller.abort();
    }
  }

  /** The same error would hit all of these. */
  private giveUp(jobs: readonly TransferJob[], error: unknown, context = ''): void {
    const message = messageOf(error);
    if (message === TRANSFER_CANCELLED) this.update(jobs, { state: 'cancelled', note: '' });
    else if (isLoginCancelled(message)) this.update(jobs, { state: 'cancelled', note: message });
    else this.update(jobs, { state: 'failed', note: `${context}${message}` });
  }

  // ── Target ───────────────────────────────────────────────────────────

  private async open(batch: Batch): Promise<void> {
    await this.check(batch);
    batch.isReady = true;
    void this.work();
  }

  /** Asks the user about files that are at the target and that they do not know about yet. */
  private async check(batch: Batch): Promise<void> {
    const { target, approved, controller: { signal } } = batch;
    if (target.kind === 'prepare') return;
    // Noted before the request: a transfer that ends during it makes the answer outdated.
    batch.checkedAt = this.now();
    const unknown = this.waiting(batch.id).filter(({ name }) => !approved.has(name));
    if (unknown.length === 0) return;
    this.update(unknown, { note: 'Das Ziel wird geprüft …' });
    try {
      const existing = await untilAborted(signal, this.backend.findExisting(target, unknown.map(({ name }) => name), signal));
      if (existing.length > 0) await this.askAbout(batch, new Set(existing));
      this.update(this.waiting(batch.id), { note: '' });
    } catch (error) {
      this.giveUp(this.waiting(batch.id), error, NOT_CHECKED);
    }
  }

  private async askAbout(batch: Batch, existing: ReadonlySet<string>): Promise<void> {
    const isThere = ({ name }: TransferJob) => existing.has(name);
    const { signal } = batch.controller;
    // One question at a time. Another batch may be waiting for its answer.
    const answer = this.lastQuestion.then(() => {
      const waiting = this.waiting(batch.id);
      const names = waiting.filter(isThere).map(({ name }) => name);
      if (names.length === 0) return 'skip';
      this.update(waiting, { note: 'Wartet auf deine Antwort' });
      return this.backend.ask({ target: batch.target, existingNames: names, newCount: waiting.length - names.length }, signal);
    });
    this.lastQuestion = answer.catch(() => undefined);
    const choice = await answer;
    if (choice === 'cancel') this.update(this.waiting(batch.id), { state: 'cancelled', note: '' });
    if (choice === 'skip') this.update(this.waiting(batch.id).filter(isThere), { state: 'cancelled', note: LEFT_OUT });
    if (choice === 'overwrite') for (const name of existing) batch.approved.add(name);
  }

  // ── Work ─────────────────────────────────────────────────────────────

  private async work(): Promise<void> {
    if (this.isWorking) return;
    this.isWorking = true;
    try {
      for (;;) {
        const next = this.waiting().find(({ batchId }) => this.batches.get(batchId)?.isReady);
        const batch = next && this.batches.get(next.batchId);
        if (!next || !batch) return;
        if (this.now() - batch.checkedAt > CHECK_VALID_MS) await this.check(batch);
        // The check can have ended it, or the user during the check.
        const job = this.find(next.id);
        if (job?.state === 'waiting') await this.transfer(job);
      }
    } finally {
      this.isWorking = false;
    }
  }

  private async transfer(job: TransferJob): Promise<void> {
    const controller = new AbortController();
    const transferId = `${job.id}-${this.now()}-${++this.lastId}`;
    this.current = { jobId: job.id, transferId, controller };
    this.update([job], { state: 'running', note: '' });
    let result: TransferResult | null = null;
    let failure: unknown;
    try {
      result = await this.backend.run(job, transferId, controller.signal);
    } catch (error) {
      failure = controller.signal.aborted ? new Error(TRANSFER_CANCELLED) : error;
    }
    this.current = null;

    const { target } = job;
    if (target.kind !== 'prepare') {
      this.changedTargets.set(targetKey(target), target);
      // It may have created what others have not found when they looked.
      for (const batch of this.batches.values()) if (batch.id !== job.batchId) batch.checkedAt = -Infinity;
    }
    if (result) {
      const skipped = result.skipped ?? [];
      this.update([job], { state: 'done', percent: 100, currentFile: '', note: '', skipped });
      this.backend.onDone({ ...job, state: 'done', skipped }, result);
      return;
    }
    this.giveUp([job], failure);
    const message = messageOf(failure);
    if (isLoginCancelled(message)) this.giveUp(this.waitingFor(target.host), failure);
    else if (message !== TRANSFER_CANCELLED) await this.probeServer(target.host);
  }

  private waitingFor(host: SSHHost): TransferJob[] {
    return this.waiting().filter(({ target }) => target.host.id === host.id);
  }

  /** After a failure: if the server cannot be reached, every other file would only run into the same timeout. */
  private async probeServer(host: SSHHost): Promise<void> {
    if (this.waitingFor(host).length === 0) return;
    const controller = new AbortController();
    this.probe = controller;
    try {
      await untilAborted(controller.signal, this.backend.reach(host, controller.signal));
    } catch (error) {
      this.giveUp(this.waitingFor(host), error);
    }
    this.probe = null;
  }
}

// ── What the panel shows ───────────────────────────────────────────────

export interface TransferSummary {
  running: TransferJob | undefined;
  waiting: TransferJob[];
  failed: TransferJob[];
  /** Done, but without some entries of a folder. */
  incomplete: TransferJob[];
  /** Done or cancelled. */
  finished: TransferJob[];
}

export function summarize(jobs: readonly TransferJob[]): TransferSummary {
  const inState = (...states: TransferState[]) => jobs.filter(({ state }) => states.includes(state));
  return {
    running: jobs.find(({ state }) => state === 'running'),
    waiting: inState('waiting'),
    failed: inState('failed'),
    incomplete: jobs.filter(({ skipped }) => skipped.length > 0),
    finished: inState('done', 'cancelled'),
  };
}

/** What matters first: the running transfer, failures, what comes next, and at the end the latest finished ones. */
export function orderForDisplay(jobs: readonly TransferJob[]): TransferJob[] {
  const { running, failed, waiting, finished } = summarize(jobs);
  return [...(running ? [running] : []), ...failed, ...waiting, ...finished.reverse()];
}
