import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SSHHost } from '../src/types';
import { LOGIN_CANCELLED } from '../src/utils/credentials';
import { TRANSFER_CANCELLED } from '../src/utils/transferNotice';
import {
  orderForDisplay,
  summarize,
  type OverwriteQuestion,
  type TransferBackend,
  type TransferJob,
  TransferQueue,
  type TransferResult,
  type TransferSource,
  type TransferTarget,
} from '../src/utils/transferQueue';

const host = (id: string): SSHHost => ({ id, hostname: `${id}.test`, port: 22, username: 'user', authType: 'password' } as SSHHost);
const web = host('web');
const upload = (folder = '/srv', to = web): TransferTarget => ({ kind: 'upload', host: to, folder });
const download = (folder = '/Users/me', from = web): TransferTarget => ({ kind: 'download', host: from, folder });
const files = (...names: string[]): TransferSource[] => names.map((name) => ({ name, path: `/from/${name}` }));

/** Lets everything run that does not wait for something from outside. */
const settle = async () => {
  for (let i = 0; i < 50; i += 1) await Promise.resolve();
};

interface Run {
  job: TransferJob;
  transferId: string;
  finish: (result?: TransferResult) => Promise<void>;
  fail: (message: string) => Promise<void>;
}

let now: number;
/** What the target folders hold. */
let existing: Set<string>;
let runs: Run[];
let backend: { [Key in keyof TransferBackend]: ReturnType<typeof vi.fn<TransferBackend[Key]>> };
let queue: TransferQueue;

beforeEach(() => {
  now = 1_000_000;
  existing = new Set();
  runs = [];
  backend = {
    run: vi.fn<TransferBackend['run']>((job, transferId, signal) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('Verbindung beendet')));
      runs.push({
        job,
        transferId,
        finish: async (result = {}) => {
          existing.add(job.name);
          resolve(result);
          await settle();
        },
        fail: async (message) => {
          reject(new Error(message));
          await settle();
        },
      });
    })),
    findExisting: vi.fn<TransferBackend['findExisting']>(async (_target, names) => names.filter((name) => existing.has(name))),
    ask: vi.fn<TransferBackend['ask']>(async () => 'overwrite'),
    reach: vi.fn<TransferBackend['reach']>(async () => {}),
    onDone: vi.fn<TransferBackend['onDone']>(),
    onTargetChanged: vi.fn<TransferBackend['onTargetChanged']>(),
  };
  queue = new TransferQueue(backend, () => now);
});

const states = () => queue.getJobs().map(({ name, state }) => `${name}: ${state}`);
const job = (name: string) => queue.getJobs().find((candidate) => candidate.name === name)!;
const last = () => runs[runs.length - 1];
const questions = () => backend.ask.mock.calls.map(([question]) => question);

describe('order of the transfers', () => {
  it('runs one after the other, also those added meanwhile', async () => {
    expect(queue.add(upload(), files('a', 'b'))).toBe(2);
    expect(states()).toEqual(['a: waiting', 'b: waiting']);
    await settle();
    expect(states()).toEqual(['a: running', 'b: waiting']);
    expect(runs[0].job).toMatchObject({ sourcePaths: ['/from/a'], targetPath: '/srv/a' });

    queue.add(download(), files('c'));
    await settle();
    expect(runs).toHaveLength(1);
    await runs[0].finish();
    expect(states()).toEqual(['a: done', 'b: running', 'c: waiting']);
    await runs[1].finish();
    await runs[2].finish({ skipped: ['c/socket'] });
    expect(states()).toEqual(['a: done', 'b: done', 'c: done']);
    expect(job('c')).toMatchObject({ percent: 100, targetPath: '/Users/me/c', skipped: ['c/socket'] });
    expect(backend.onDone.mock.calls.map(([{ name }]) => name)).toEqual(['a', 'b', 'c']);
  });

  it('starts again after it was empty', async () => {
    queue.add(upload(), files('a'));
    await settle();
    await last().finish();
    queue.add(upload(), files('b'));
    await settle();
    expect(states()).toEqual(['a: done', 'b: running']);
  });

  it('does not wait for a batch the user is asked about', async () => {
    existing.add('a');
    let answer: (choice: 'overwrite') => void = () => {};
    backend.ask.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    queue.add(upload(), files('a'));
    await settle();
    expect(job('a').note).toBe('Wartet auf deine Antwort');
    queue.add(upload('/other'), files('b'));
    await settle();
    expect(states()).toEqual(['a: waiting', 'b: running']);
    answer('overwrite');
    await settle();
    await last().finish();
    expect(states()).toEqual(['a: running', 'b: done']);
    expect(job('a').note).toBe('');
  });

  it('ignores files that are in the queue already', async () => {
    queue.add(upload(), files('a', 'b'));
    // A double click: the first is not even checked yet
    expect(queue.add(upload(), files('a', 'b'))).toBe(0);
    await settle();
    expect(queue.add(upload(), files('a', 'b', 'c'))).toBe(1);
    expect(queue.add(upload('/other'), files('a'))).toBe(1);
    expect(queue.add(upload('/srv', host('db')), files('a'))).toBe(1);
    expect(queue.add(download('/srv'), files('a'))).toBe(1);
    expect(queue.getJobs()).toHaveLength(6);
    expect(queue.add(upload('/twice'), [...files('x'), ...files('x')])).toBe(1);
  });

  it('takes a file again that is finished', async () => {
    queue.add(upload(), files('a'));
    await settle();
    await last().finish();
    expect(queue.add(upload(), files('a'))).toBe(1);
  });

  it('tells its listeners about every change, with a new list', async () => {
    const seen: (readonly TransferJob[])[] = [];
    const stop = queue.subscribe(() => seen.push(queue.getJobs()));
    queue.add(upload(), files('a'));
    await settle();
    expect(new Set(seen).size).toBe(seen.length);
    const count = seen.length;
    expect(count).toBeGreaterThan(1);
    stop();
    await last().finish();
    expect(seen).toHaveLength(count);
  });

  it('goes on after an error in the interface', async () => {
    const onUnhandled = vi.fn();
    process.on('unhandledRejection', onUnhandled);
    backend.onDone.mockImplementationOnce(() => {
      throw new Error('Anzeige kaputt');
    });
    queue.add(upload(), files('a'));
    await settle();
    await last().finish();
    await new Promise((resolve) => setTimeout(resolve, 5));
    process.off('unhandledRejection', onUnhandled);
    expect(onUnhandled).toHaveBeenCalledTimes(1);
    queue.add(upload(), files('b'));
    await settle();
    expect(states()).toEqual(['a: done', 'b: running']);
  });
});

describe('question before something is replaced', () => {
  it('comes once for all files of a batch, before it starts', async () => {
    existing = new Set(['a', 'c', 'unrelated']);
    queue.add(upload(), files('a', 'b', 'c'));
    await settle();
    expect(questions()).toEqual<OverwriteQuestion[]>([{ target: upload(), existingNames: ['a', 'c'], newCount: 1 }]);
    for (const _name of ['a', 'b', 'c']) await last().finish();
    expect(states()).toEqual(['a: done', 'b: done', 'c: done']);
    expect(backend.ask).toHaveBeenCalledTimes(1);
  });

  it('does not come if nothing is there', async () => {
    queue.add(upload(), files('a'));
    await settle();
    expect(backend.ask).not.toHaveBeenCalled();
  });

  it('leaves out what exists if the user wants that', async () => {
    existing.add('b');
    backend.ask.mockResolvedValue('skip');
    queue.add(upload(), files('a', 'b', 'c'));
    await settle();
    expect(states()).toEqual(['a: running', 'b: cancelled', 'c: waiting']);
    expect(job('b').note).toBe('Nicht übertragen, weil es am Ziel schon vorhanden ist.');
  });

  it('cancels the batch if the user wants that, but not the others', async () => {
    existing.add('b');
    backend.ask.mockResolvedValue('cancel');
    queue.add(upload(), files('a', 'b'));
    queue.add(upload('/other'), files('c'));
    await settle();
    expect(states()).toEqual(['a: cancelled', 'b: cancelled', 'c: running']);
  });

  it('comes again if somebody has put a file there while the batch was waiting', async () => {
    queue.add(download(), files('big'));
    await settle();
    existing.add('b');
    queue.add(upload(), files('a', 'b', 'c'));
    await settle();
    expect(questions().map(({ existingNames }) => existingNames)).toEqual([['b']]);
    existing.add('c');
    now += 3_600_000;
    await runs[0].finish();
    // Only about the file the user does not know about
    expect(questions().map(({ existingNames }) => existingNames)).toEqual([['b'], ['c']]);
    expect(questions()[1].newCount).toBe(2);
    expect(states()).toEqual(['big: done', 'a: running', 'b: waiting', 'c: waiting']);
  });

  it('comes again during a long batch', async () => {
    backend.ask.mockResolvedValue('skip');
    queue.add(upload(), files('a', 'b', 'c'));
    await settle();
    existing.add('b');
    now += 31_000;
    await last().finish();
    expect(questions().map(({ existingNames }) => existingNames)).toEqual([['b']]);
    expect(states()).toEqual(['a: done', 'b: cancelled', 'c: running']);
  });

  it('does not check again after every single file', async () => {
    queue.add(upload(), files('a', 'b', 'c'));
    await settle();
    now += 10_000;
    await last().finish();
    now += 10_000;
    await last().finish();
    expect(backend.findExisting).toHaveBeenCalledTimes(1);
  });

  it('notices what another batch has written meanwhile', async () => {
    queue.add(upload(), [{ path: '/one/a', name: 'a' }]);
    queue.add(upload(), [{ path: '/two/a', name: 'a' }]);
    await settle();
    expect(backend.ask).not.toHaveBeenCalled();
    await last().finish();
    expect(questions()).toHaveLength(1);
    expect(questions()[0].existingNames).toEqual(['a']);
  });

  it('comes for files of the same name that were added together', async () => {
    backend.ask.mockResolvedValue('cancel');
    queue.add(download(), [
      { path: '/one/Makefile', name: 'Makefile' },
      { path: '/two/makefile', name: 'makefile' },
      { path: '/one/b', name: 'b' },
    ]);
    // A Mac takes both names for the same file
    backend.findExisting.mockImplementation(async (_target, names) =>
      names.filter((name) => [...existing].some((other) => other.toLowerCase() === name.toLowerCase())));
    await settle();
    expect(backend.ask).not.toHaveBeenCalled();
    await last().finish();
    await last().finish();
    expect(questions().map(({ existingNames }) => existingNames)).toEqual([['makefile']]);
    expect(states()).toEqual(['Makefile: done', 'b: done', 'makefile: cancelled']);
  });

  it('is not outdated by a transfer that ends during the check', async () => {
    queue.add(upload(), files('a'));
    await settle();
    let answer: (names: string[]) => void = () => {};
    backend.findExisting.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    queue.add(upload(), [{ path: '/other/a', name: 'a' }]);
    await settle();
    await last().finish();
    // What the server has seen before the file was there
    answer([]);
    await settle();
    expect(questions().map(({ existingNames }) => existingNames)).toEqual([['a']]);
  });

  it('is asked one at a time', async () => {
    existing = new Set(['a', 'b']);
    const answers: ((choice: 'overwrite') => void)[] = [];
    backend.ask.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    queue.add(upload(), files('a'));
    queue.add(upload(), files('b'));
    await settle();
    expect(answers).toHaveLength(1);
    answers[0]('overwrite');
    await settle();
    expect(answers).toHaveLength(2);
    expect(questions()[1].existingNames).toEqual(['b']);
  });

  it('fails if the target cannot be checked', async () => {
    backend.findExisting.mockRejectedValueOnce(new Error('Kein Zugriff'));
    queue.add(upload(), files('a', 'b'));
    queue.add(upload('/other'), files('c'));
    await settle();
    expect(states()).toEqual(['a: failed', 'b: failed', 'c: running']);
    expect(job('a').note).toBe('Das Ziel konnte nicht geprüft werden: Kein Zugriff');
    queue.retry([job('a').id, job('b').id]);
    await last().finish();
    expect(states()).toEqual(['a: running', 'b: waiting', 'c: done']);
  });
});

describe('cancelling', () => {
  it('takes a waiting file out', async () => {
    queue.add(upload(), files('a', 'b', 'c'));
    await settle();
    queue.cancel(job('b').id);
    await last().finish();
    expect(states()).toEqual(['a: done', 'b: cancelled', 'c: running']);
  });

  it('ends the running one and goes on with the next', async () => {
    queue.add(upload(), files('a', 'b'));
    await settle();
    queue.cancel(job('a').id);
    expect(job('a')).toMatchObject({ state: 'running', note: 'Wird abgebrochen …' });
    await settle();
    expect(states()).toEqual(['a: cancelled', 'b: running']);
    expect(job('a').note).toBe('');
    // It was not the server
    expect(backend.reach).not.toHaveBeenCalled();
  });

  it('calls a transfer done that was finished before it could be cancelled', async () => {
    backend.run.mockImplementation(async () => ({}));
    let finish: () => void = () => {};
    backend.run.mockImplementationOnce(() => new Promise((resolve) => (finish = () => resolve({}))));
    queue.add(upload(), files('a'));
    await settle();
    queue.cancel(job('a').id);
    finish();
    await settle();
    expect(states()).toEqual(['a: done']);
  });

  it('ends everything', async () => {
    existing.add('c');
    const signals: AbortSignal[] = [];
    backend.ask.mockImplementation((_question, signal) => {
      signals.push(signal);
      return new Promise((resolve) => signal.addEventListener('abort', () => resolve('cancel')));
    });
    queue.add(upload(), files('a', 'b'));
    queue.add(upload('/other'), files('c'));
    await settle();
    queue.cancelAll();
    await settle();
    expect(states()).toEqual(['a: cancelled', 'b: cancelled', 'c: cancelled']);
    // The question about a file that nobody transfers any more is closed
    expect(signals[0].aborted).toBe(true);
    queue.add(upload(), files('d'));
    await settle();
    expect(job('d').state).toBe('running');
  });

  it('does not wait for a check nobody needs any more', async () => {
    backend.findExisting.mockImplementationOnce(() => new Promise(() => {}));
    queue.add(upload(), files('a'));
    await settle();
    expect(job('a').note).toBe('Das Ziel wird geprüft …');
    queue.cancel(job('a').id);
    await settle();
    queue.retry([job('a').id]);
    await settle();
    expect(states()).toEqual(['a: running']);
  });

  it('goes on when a file is taken out that was just being checked again', async () => {
    queue.add(upload(), files('a'));
    queue.add(upload('/other'), files('b'));
    queue.add(upload('/third'), files('c'));
    await settle();
    backend.findExisting.mockImplementationOnce(() => new Promise(() => {}));
    await last().finish();
    expect(job('b')).toMatchObject({ state: 'waiting', note: 'Das Ziel wird geprüft …' });
    queue.cancel(job('b').id);
    await settle();
    expect(states()).toEqual(['a: done', 'b: cancelled', 'c: running']);
  });

  it('ignores finished and unknown transfers', async () => {
    queue.add(upload(), files('a'));
    await settle();
    await last().finish();
    queue.cancel(job('a').id);
    queue.cancel('unknown');
    queue.cancelAll();
    expect(states()).toEqual(['a: done']);
  });
});

describe('failures', () => {
  it('goes on with the next file and tells the reason', async () => {
    queue.add(upload(), files('a', 'b'));
    await settle();
    await last().fail('Keine Rechte');
    expect(states()).toEqual(['a: failed', 'b: running']);
    expect(job('a').note).toBe('Keine Rechte');
    expect(backend.reach).toHaveBeenCalledTimes(1);
  });

  it('does not run into the same timeout with every file of a server that is gone', async () => {
    backend.reach.mockRejectedValue(new Error('Zeitüberschreitung'));
    queue.add(upload(), files('a', 'b'));
    queue.add(download(), files('c'));
    queue.add(upload('/srv', host('db')), files('d'));
    await settle();
    await last().fail('Verbindung verloren');
    expect(states()).toEqual(['a: failed', 'b: failed', 'c: failed', 'd: running']);
    expect(job('c').note).toBe('Zeitüberschreitung');
  });

  it('does not ask a server nobody needs any more', async () => {
    queue.add(upload(), files('a'));
    queue.add(upload('/srv', host('db')), files('d'));
    await settle();
    await last().fail('Keine Rechte');
    expect(backend.reach).not.toHaveBeenCalled();
  });

  it('asks for a login only once', async () => {
    queue.add(upload(), files('a', 'b'));
    queue.add(upload('/srv', host('db')), files('d'));
    await settle();
    await last().fail(LOGIN_CANCELLED);
    expect(states()).toEqual(['a: cancelled', 'b: cancelled', 'd: running']);
    expect(job('b').note).toBe(LOGIN_CANCELLED);
    expect(backend.reach).not.toHaveBeenCalled();
  });

  it('can be cancelled while it looks for the server', async () => {
    backend.reach.mockImplementation(() => new Promise(() => {}));
    queue.add(upload(), files('a', 'b'));
    await settle();
    await last().fail('Verbindung verloren');
    expect(states()).toEqual(['a: failed', 'b: waiting']);
    queue.cancelAll();
    await settle();
    expect(states()).toEqual(['a: failed', 'b: cancelled']);
    queue.add(upload(), files('c'));
    await settle();
    expect(job('c').state).toBe('running');
  });
});

describe('retry', () => {
  it('tries failed and cancelled ones again', async () => {
    queue.add(upload(), files('a', 'b', 'c'));
    await settle();
    await last().fail('Keine Rechte');
    queue.cancel(job('c').id);
    queue.retry(queue.getJobs().map(({ id }) => id));
    expect(states()).toEqual(['a: waiting', 'b: running', 'c: waiting']);
    expect(job('a')).toMatchObject({ note: 'Das Ziel wird geprüft …', percent: 0 });
    await last().finish();
    await last().finish();
    await last().finish();
    expect(states()).toEqual(['a: done', 'b: done', 'c: done']);
  });

  it('uses a new id each time, because the main process remembers cancelled ones', async () => {
    queue.add(upload(), files('a'));
    await settle();
    queue.cancel(job('a').id);
    await settle();
    queue.retry([job('a').id]);
    await settle();
    expect(runs[0].transferId).not.toBe(runs[1].transferId);
  });

  it('does not ask about the part it has written itself', async () => {
    queue.add(upload(), files('a', 'b'));
    await settle();
    queue.progress({ transferId: last().transferId, transferred: 100, total: 1000, percent: 10 });
    existing.add('a');
    await last().fail('Verbindung verloren');
    queue.retry([job('a').id]);
    await last().finish();
    expect(backend.ask).not.toHaveBeenCalled();
    expect(job('a').state).toBe('running');
  });

  it('asks about a file that has come there since nothing was written', async () => {
    queue.add(upload(), files('a'));
    await settle();
    await last().fail('Keine Verbindung');
    existing.add('a');
    queue.retry([job('a').id]);
    await settle();
    expect(questions().map(({ existingNames }) => existingNames)).toEqual([['a']]);
  });

  it('remembers what the user has agreed to', async () => {
    existing.add('a');
    queue.add(upload(), files('a'));
    await settle();
    await last().fail('Keine Verbindung');
    queue.retry([job('a').id]);
    await settle();
    expect(backend.ask).toHaveBeenCalledTimes(1);
    expect(job('a').state).toBe('running');
  });
});

describe('progress', () => {
  it('belongs to the running transfer', async () => {
    queue.add(upload(), files('a', 'b'));
    await settle();
    const { transferId } = last();
    const event = { transferId, transferred: 5, total: 10, percent: 50, speedBytesPerSec: 7, currentFile: 'x' };
    expect(queue.progress(event)?.name).toBe('a');
    expect(job('a')).toMatchObject({ percent: 50, bytesPerSecond: 7, currentFile: 'x' });
    // The last event of a folder comes without file and speed
    queue.progress({ transferId, transferred: 10, total: 10, percent: 100 });
    expect(job('a')).toMatchObject({ percent: 100, bytesPerSecond: 7, currentFile: 'x' });
    expect(job('b').percent).toBe(0);
    expect(queue.progress({ ...event, transferId: 'scp_1' })).toBeNull();
    await last().finish();
    // Too late
    expect(queue.progress(event)).toBeNull();
    expect(job('a')).toMatchObject({ state: 'done', currentFile: '' });
  });
});

describe('changed folders', () => {
  const reported = () => backend.onTargetChanged.mock.calls.map(([{ folder }]) => folder);

  it('are reported at the end, and in between not too often', async () => {
    queue.add(upload(), files('a', 'b', 'c', 'd'));
    await settle();
    await last().finish();
    expect(reported()).toEqual(['/srv']);
    now += 1000;
    await last().finish();
    expect(reported()).toHaveLength(1);
    now += 2500;
    queue.progress({ transferId: last().transferId, transferred: 1, total: 2, percent: 50 });
    expect(reported()).toHaveLength(2);
    await last().finish();
    expect(reported()).toHaveLength(2);
    await last().finish();
    expect(reported()).toHaveLength(3);
  });

  it('are reported when the rest is cancelled', async () => {
    queue.add(upload(), files('a', 'b', 'c'));
    await settle();
    await last().finish();
    await last().finish();
    expect(reported()).toHaveLength(1);
    queue.cancelAll();
    await settle();
    expect(reported()).toHaveLength(2);
  });

  it('are those with parts of a failed transfer, too', async () => {
    queue.add(download('/Users/me/x'), files('a'));
    await settle();
    await last().fail('Verbindung verloren');
    expect(reported()).toEqual(['/Users/me/x']);
  });

  it('are not those where nothing was tried', async () => {
    existing.add('a');
    backend.ask.mockResolvedValue('cancel');
    queue.add(upload(), files('a'));
    await settle();
    expect(reported()).toEqual([]);
  });
});

describe('files for the Finder', () => {
  it('come together, without a question', async () => {
    expect(queue.addForDrag(web, '2 Dateien', ['/from/a', '/from/b'])).toBe(true);
    expect(queue.addForDrag(web, '2 Dateien', ['/from/a', '/from/b'])).toBe(false);
    expect(queue.addForDrag(web, 'c', ['/from/c'])).toBe(true);
    expect(queue.addForDrag(web, '', [])).toBe(false);
    await settle();
    expect(states()).toEqual(['2 Dateien: running', 'c: waiting']);
    expect(last().job.sourcePaths).toEqual(['/from/a', '/from/b']);
    await last().finish({ files: ['/tmp/a', '/tmp/b'] });
    expect(backend.onDone.mock.calls[0][1]).toEqual({ files: ['/tmp/a', '/tmp/b'] });
    expect(backend.findExisting).not.toHaveBeenCalled();
    expect(backend.onTargetChanged).not.toHaveBeenCalled();
  });
});

describe('list for the panel', () => {
  it('removes finished transfers only', async () => {
    queue.add(upload(), files('a', 'b', 'c'));
    await settle();
    await last().finish();
    queue.remove(queue.getJobs().map(({ id }) => id));
    expect(states()).toEqual(['b: running', 'c: waiting']);
    await last().finish();
    await last().finish();
    expect(states()).toEqual(['b: done', 'c: done']);
  });

  it('shows what matters first', async () => {
    queue.add(upload(), files('a', 'b', 'c', 'd', 'e', 'f'));
    await settle();
    await last().finish();
    await last().finish({ skipped: ['x'] });
    await last().fail('Keine Rechte');
    queue.cancel(job('f').id);
    const jobs = queue.getJobs();
    expect(orderForDisplay(jobs).map(({ name }) => name)).toEqual(['d', 'c', 'e', 'f', 'b', 'a']);
    const summary = summarize(jobs);
    expect(summary.running?.name).toBe('d');
    expect(summary.waiting).toHaveLength(1);
    expect(summary.failed).toHaveLength(1);
    expect(summary.incomplete.map(({ name }) => name)).toEqual(['b']);
    expect(summary.finished).toHaveLength(3);
    expect(summarize([]).running).toBeUndefined();
  });

  it('copes with thousands of files', async () => {
    const many = files(...Array.from({ length: 3000 }, (_, index) => `f${index}`));
    backend.run.mockImplementation(async () => ({}));
    const start = Date.now();
    queue.add(upload(), many);
    while (queue.getJobs().some(({ state }) => state !== 'done')) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(backend.run).toHaveBeenCalledTimes(3000);
    expect(Date.now() - start).toBeLessThan(5000);
  });
});

it('reports a cancelled transfer by its text as well', async () => {
  queue.add(upload(), files('a'));
  await settle();
  await last().fail(TRANSFER_CANCELLED);
  expect(job('a')).toMatchObject({ state: 'cancelled', note: '' });
});
