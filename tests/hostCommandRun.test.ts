import fs from 'fs';
import os from 'os';
import path from 'path';
import v8 from 'v8';
import vm from 'vm';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Session } from 'ssh2';
import { RemoteCommands } from '../electron/services/RemoteCommands';
import { pressOnce } from '../src/components/commands/pressOnce';
import type { SSHHost } from '../src/types';
import type { HostCommandRequest, HostCommandResult } from '../src/types/hostCommand';
import { connectWithCredentials, LOGIN_CANCELLED, LOGIN_REJECTED, PASSWORD_MISSING, type SecretAnswer } from '../src/utils/credentials';
import {
  cleanOutput, countRuns, describeCounts, describeDuration, describeStatus, executeOnHost, explainStatus, exportRuns,
  groupEqualOutputs, HostCommandRun, isFailure, joinOutput, MAX_GIVEN_UP_LOGINS, MAX_PARALLEL, outputRows,
  type ExecuteCommand, type HostRun,
} from '../src/utils/hostCommandRun';
import { SecretRequests } from '../src/utils/loginDialogs';
import { testLinks } from './helpers/links';
import { shellSession, socketOf, startSshServer, TEST_PASSWORD, testHost } from './helpers/sshTestServer';

vi.mock('electron', () => ({}));
delete process.env.SSH_AUTH_SOCK;

const hostNamed = (id: string, changes: Partial<SSHHost> = {}): SSHHost =>
  ({ id, label: id, hostname: `${id}.example`, port: 22, username: 'anna', authType: 'password', createdAt: 0, ...changes });
const hostsNamed = (count: number): SSHHost[] => Array.from({ length: count }, (_, index) => hostNamed(`web${index + 1}`));

const resultOf = (changes: Partial<HostCommandResult> = {}): HostCommandResult =>
  ({ stdout: '', stderr: '', code: 0, isTimedOut: false, isTruncated: false, durationMs: 100, ...changes });

/** Long enough for everything that waits for nothing but promises. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Servers that answer when the test says so. */
function startRun(hosts: SSHHost[]) {
  const calls: string[] = [];
  const open = new Map<string, PromiseWithResolvers<HostCommandResult | null> & { signal: AbortSignal }>();
  const execute: ExecuteCommand = (host, signal) => {
    calls.push(host.id);
    const answer = { ...Promise.withResolvers<HostCommandResult | null>(), signal };
    open.set(host.id, answer);
    return answer.promise;
  };
  const run = new HostCommandRun(hosts, execute);
  return {
    run,
    /** Hosts in the order in which they have been started. */
    calls,
    signalOf: (id: string) => open.get(id)!.signal,
    answer: async (id: string, result: HostCommandResult | null) => {
      open.get(id)!.resolve(result);
      await settle();
    },
    fail: async (id: string, message: string) => {
      open.get(id)!.reject(new Error(message));
      await settle();
    },
    phases: () => run.state.runs.map(({ phase }) => phase),
    of: (id: string): HostRun => run.state.runs.find(({ host }) => host.id === id)!,
  };
}

describe('HostCommandRun', () => {
  it('runs a few servers at the same time and starts the next when one is done', async () => {
    const { calls, answer, phases, run } = startRun(hostsNamed(7));
    expect(calls).toEqual(['web1', 'web2', 'web3', 'web4', 'web5']);
    expect(calls).toHaveLength(MAX_PARALLEL);
    expect(phases()).toEqual([...Array(5).fill('running'), 'waiting', 'waiting']);
    await answer('web3', resultOf());
    expect(calls.at(-1)).toBe('web6');
    expect(phases()).toEqual(['running', 'running', 'ok', 'running', 'running', 'running', 'waiting']);
    expect(run.state.isRunning).toBe(true);
  });

  it('puts every result to its server if they end in another order', async () => {
    const { answer, run, of } = startRun(hostsNamed(3));
    await answer('web3', resultOf({ stdout: 'drei\n' }));
    await answer('web1', resultOf({ stdout: 'eins\n', code: 1 }));
    expect(run.state.isRunning).toBe(true);
    await answer('web2', resultOf({ stdout: 'zwei\n', isTimedOut: true, code: null }));
    expect(run.state.isRunning).toBe(false);
    expect(run.state.runs.map(({ host }) => host.id)).toEqual(['web1', 'web2', 'web3']);
    expect(of('web1')).toMatchObject({ phase: 'failed', output: { stdout: 'eins\n', code: 1 }, durationMs: 100 });
    expect(of('web2')).toMatchObject({ phase: 'timeout', output: { stdout: 'zwei\n' } });
    expect(of('web3')).toMatchObject({ phase: 'ok', output: { stdout: 'drei\n' } });
  });

  it('goes on after a server that cannot be reached', async () => {
    const { answer, fail, of, run, calls } = startRun(hostsNamed(6));
    await fail('web2', 'Host web2.example wurde nicht gefunden (DNS).');
    expect(of('web2')).toMatchObject({ phase: 'unreachable', reason: 'Host web2.example wurde nicht gefunden (DNS).', hasBegun: false });
    expect(calls).toContain('web6');
    for (const id of ['web1', 'web3', 'web4', 'web5', 'web6']) await answer(id, resultOf());
    expect(countRuns(run.state.runs)).toEqual({ ok: 5, failed: 1, cancelled: 0, running: 0, waiting: 0 });
  });

  it('survives an execution that fails before it returns a promise', async () => {
    const run = new HostCommandRun(hostsNamed(1), () => { throw new Error('kaputt'); });
    await settle();
    expect(run.state).toMatchObject({ isRunning: false, runs: [{ phase: 'unreachable', reason: 'kaputt' }] });
  });

  it('does not claim that nothing has happened if the connection is lost', async () => {
    const { fail, of } = startRun(hostsNamed(1));
    await fail('web1', 'Die Verbindung wurde getrennt.');
    expect(of('web1')).toMatchObject({ phase: 'unreachable', hasBegun: true });
    expect(describeStatus(of('web1'))).toBe('Verbindung verloren');
  });

  it('cancels one server and leaves the others alone', async () => {
    const { run, signalOf, of, answer, calls } = startRun(hostsNamed(6));
    run.cancel('web2');
    expect(signalOf('web2').aborted).toBe(true);
    expect(signalOf('web1').aborted).toBe(false);
    expect(of('web2')).toMatchObject({ phase: 'cancelled', during: 'running' });
    // It still takes its place until it is really over.
    expect(calls).not.toContain('web6');
    // What comes afterwards does not change what the user has been told.
    await answer('web2', resultOf({ stdout: 'zu spät' }));
    expect(of('web2').phase).toBe('cancelled');
    expect(calls).toContain('web6');
  });

  it('does not start a server that was cancelled while it waited', async () => {
    const { run, answer, calls, of } = startRun(hostsNamed(7));
    run.cancel('web6');
    expect(of('web6')).toMatchObject({ phase: 'cancelled', during: 'waiting' });
    await answer('web1', resultOf());
    expect(calls.at(-1)).toBe('web7');
    expect(calls).not.toContain('web6');
  });

  it('does not start on a server that was deleted while it waited', async () => {
    const { run, answer, calls, of } = startRun(hostsNamed(7));
    const listener = vi.fn();
    run.subscribe(listener);
    run.cancelDeleted(hostsNamed(7));
    expect(listener).not.toHaveBeenCalled();
    // web1 has begun already, so its result still counts.
    run.cancelDeleted(hostsNamed(7).filter(({ id }) => id !== 'web1' && id !== 'web6'));
    expect(of('web6')).toMatchObject({ phase: 'cancelled', during: 'waiting' });
    await answer('web1', resultOf());
    expect(of('web1').phase).toBe('ok');
    expect(calls.at(-1)).toBe('web7');
    expect(calls).not.toContain('web6');
  });

  it('cancels everything, but keeps the results that are there', async () => {
    const { run, answer, fail, phases, calls } = startRun(hostsNamed(8));
    await answer('web1', resultOf());
    run.cancel();
    expect(phases()).toEqual(['ok', ...Array(7).fill('cancelled')]);
    expect(run.state.isRunning).toBe(false);
    for (const id of ['web2', 'web3', 'web4', 'web5', 'web6']) await fail(id, 'Abgebrochen.');
    expect(phases()).toEqual(['ok', ...Array(7).fill('cancelled')]);
    expect(calls).toHaveLength(6);
  });

  it('cancels nothing that is over', async () => {
    const { run, answer, phases } = startRun(hostsNamed(1));
    await answer('web1', resultOf());
    run.cancel();
    run.cancel('web1');
    expect(phases()).toEqual(['ok']);
  });

  it('stops after several logins that were closed one after the other, until the user goes on', async () => {
    const { run, answer, calls, phases, of } = startRun(hostsNamed(12));
    for (const id of ['web1', 'web2', 'web3']) await answer(id, null);
    expect(MAX_GIVEN_UP_LOGINS).toBe(3);
    expect(of('web1')).toMatchObject({ phase: 'cancelled', during: 'login' });
    expect(run.state).toMatchObject({ isPaused: true, isRunning: true });
    expect(calls).toHaveLength(7);
    // Those that were on their way before do not let the others go on.
    await answer('web4', resultOf());
    expect(run.state.isPaused).toBe(true);
    expect(calls).toHaveLength(7);
    run.resume();
    expect(run.state.isPaused).toBe(false);
    expect(calls).toHaveLength(9);
    expect(phases().filter((phase) => phase === 'waiting')).toHaveLength(3);
  });

  it('does not stop for logins that were closed between others that work', async () => {
    const { run, answer } = startRun(hostsNamed(12));
    for (const [id, result] of [['web1', null], ['web2', null], ['web3', resultOf()], ['web4', null], ['web5', null]] as const) await answer(id, result);
    expect(run.state.isPaused).toBe(false);
  });

  it('does not take servers that were cancelled one by one for closed logins', async () => {
    const { run, answer, calls } = startRun(hostsNamed(12));
    for (const id of ['web1', 'web2', 'web3']) {
      run.cancel(id);
      await answer(id, null);
    }
    expect(run.state.isPaused).toBe(false);
    expect(calls).toHaveLength(8);
  });

  it('ends a run that is held up', async () => {
    const { run, answer, calls } = startRun(hostsNamed(12));
    for (const id of ['web1', 'web2', 'web3']) await answer(id, null);
    run.cancel();
    expect(run.state).toMatchObject({ isPaused: false, isRunning: false });
    await answer('web4', resultOf());
    expect(calls).toHaveLength(7);
  });

  it('repeats only what has failed, with the current host', async () => {
    const { run, answer, fail, calls, phases, of } = startRun(hostsNamed(5));
    await answer('web1', resultOf({ stdout: 'gut' }));
    await answer('web2', resultOf({ code: 1 }));
    await fail('web3', 'weg');
    await answer('web4', null);
    run.retryFailed(hostsNamed(5));
    // One of them still runs.
    expect(calls).toHaveLength(5);
    await answer('web5', resultOf({ isTimedOut: true, code: null }));

    const changed = hostNamed('web2', { password: 'neu' });
    // web3 has been deleted in the meantime.
    run.retryFailed([hostNamed('web1'), changed, hostNamed('web4'), hostNamed('web5')]);
    // A second click.
    run.retryFailed([hostNamed('web1'), changed, hostNamed('web4'), hostNamed('web5')]);
    expect(calls.slice(5)).toEqual(['web2', 'web5']);
    expect(phases()).toEqual(['ok', 'running', 'unreachable', 'cancelled', 'running']);
    expect(of('web2').host).toBe(changed);
    await answer('web2', resultOf());
    await answer('web5', resultOf());
    expect(countRuns(run.state.runs)).toMatchObject({ ok: 3, failed: 1, cancelled: 1 });
  });

  it('repeats with another time limit if there is one', async () => {
    const { run, answer, calls } = startRun(hostsNamed(1));
    await answer('web1', resultOf({ isTimedOut: true, code: null }));
    const execute = vi.fn(async () => resultOf());
    run.retryFailed(hostsNamed(1), execute);
    await settle();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(1);
    expect(run.state.runs[0].phase).toBe('ok');
  });

  it('tells every change and replaces only the entries that have changed', async () => {
    const { run, answer } = startRun(hostsNamed(2));
    const listener = vi.fn();
    const unsubscribe = run.subscribe(listener);
    const before = run.state;
    await answer('web1', resultOf());
    expect(listener).toHaveBeenCalledTimes(1);
    expect(run.state).not.toBe(before);
    expect(run.state.runs[1]).toBe(before.runs[1]);
    unsubscribe();
    await answer('web2', resultOf());
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('is done at once without a server', () => {
    expect(new HostCommandRun([], async () => null).state).toEqual({ runs: [], isRunning: false, isPaused: false });
  });

  it('keeps output that is large and the same only once', async () => {
    const { answer, of } = startRun(hostsNamed(2));
    await answer('web1', resultOf({ stdout: 'x'.repeat(1000) }));
    await answer('web2', resultOf({ stdout: 'x'.repeat(1000), durationMs: 7 }));
    const [first, second] = [of('web1'), of('web2')];
    if (!('output' in first) || !('output' in second)) throw new Error('Ergebnis fehlt');
    expect(second.output).toBe(first.output);
    expect(second.durationMs).toBe(7);
  });

  it('lets go of the outputs of former attempts', async () => {
    v8.setFlagsFromString('--expose-gc');
    const collectGarbage = vm.runInNewContext('gc') as () => void;
    const { run, answer } = startRun(hostsNamed(2));
    const former: WeakRef<object>[] = [];
    for (let attempt = 1; attempt <= 4; attempt++) {
      if (attempt > 1) run.retryFailed(hostsNamed(2));
      for (const id of ['web1', 'web2']) await answer(id, resultOf({ code: 1, stdout: `${id}: Versuch ${attempt}` }));
      const [first] = run.state.runs;
      if ('output' in first) former.push(new WeakRef(first.output));
    }
    collectGarbage();
    // Those of the attempt before may still be needed for a row that is open.
    expect(former.map((ref) => ref.deref() !== undefined)).toEqual([false, false, true, true]);
  });

  it('keeps the row of a group if a repetition ends in the same way, and never gives its key to another one', async () => {
    const { run, answer } = startRun(hostsNamed(3));
    const keys = () => groupEqualOutputs(run.state.runs).map(({ key }) => key);
    const attempt = async (...outputs: string[]) => {
      for (const [index, stdout] of outputs.entries()) await answer(`web${index + 1}`, resultOf({ code: 1, stdout }));
      return keys();
    };
    const first = await attempt('a', 'b', 'b');
    run.retryFailed(hostsNamed(3));
    const second = await attempt('c', 'b', 'b');
    expect(second[0]).toBe(first[0]);
    run.retryFailed(hostsNamed(3));
    const third = await attempt('d', 'e', 'b');
    expect(new Set([...first, ...second, ...third]).size).toBe(5);
    expect(new Set(third).size).toBe(3);
  });

  it('shows the error first where the command has failed', async () => {
    const { answer, of } = startRun(hostsNamed(3));
    await answer('web1', resultOf({ stdout: '\n\n  Ausgabe\nmehr', stderr: 'Warnung', code: 0 }));
    await answer('web2', resultOf({ stdout: 'Ausgabe', stderr: '\nKein Zugriff\n', code: 1 }));
    await answer('web3', resultOf({ stdout: 'nur das', code: 1 }));
    const previews = ['web1', 'web2', 'web3'].map((id) => (of(id) as { output: { preview: string } }).output.preview);
    expect(previews).toEqual(['Ausgabe', 'Kein Zugriff', 'nur das']);
  });
});

describe('pressOnce', () => {
  it('runs once for a double click, and once for every key press and single click', () => {
    const action = vi.fn();
    const { onClick } = pressOnce(action);
    // 0: by the keyboard
    for (const detail of [1, 2, 3, 0, 1]) onClick({ detail });
    expect(action).toHaveBeenCalledTimes(3);
  });

  it('stops only the repetitions of a held Return', () => {
    const { onKeyDown } = pressOnce(() => {});
    const isStopped = (key: string, repeat: boolean): boolean => {
      const preventDefault = vi.fn();
      onKeyDown({ key, repeat, preventDefault });
      return preventDefault.mock.calls.length > 0;
    };
    expect([isStopped('Enter', false), isStopped('Enter', true), isStopped('Tab', true)]).toEqual([false, true, false]);
  });
});

describe('groupEqualOutputs', () => {
  it('puts servers with the same end into one row, the largest group first', async () => {
    const { run, answer, fail } = startRun(hostsNamed(6));
    await answer('web1', resultOf({ stdout: 'anders' }));
    for (const id of ['web2', 'web3']) await answer(id, resultOf({ stdout: 'gleich' }));
    // The same text, but not the same status.
    await answer('web4', resultOf({ stdout: 'gleich', code: 1 }));
    const idsOf = () => groupEqualOutputs(run.state.runs).map(({ runs }) => runs.map(({ host }) => host.id));
    // While others are running, nothing moves.
    expect(idsOf()).toEqual([['web1'], ['web2', 'web3'], ['web4'], ['web5'], ['web6']]);
    await answer('web5', resultOf({ stdout: 'gleich' }));
    await fail('web6', 'weg');
    expect(idsOf()).toEqual([['web2', 'web3', 'web5'], ['web1'], ['web4'], ['web6']]);
    const keys = groupEqualOutputs(run.state.runs).map(({ key }) => key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('tells the output from the error output', async () => {
    const { run, answer } = startRun(hostsNamed(3));
    await answer('web1', resultOf({ stdout: 'a' }));
    await answer('web2', resultOf({ stderr: 'a' }));
    await answer('web3', resultOf({ stdout: 'a', stderr: 'a' }));
    expect(groupEqualOutputs(run.state.runs)).toHaveLength(3);
  });

  it('ignores colours', async () => {
    const { run, answer } = startRun(hostsNamed(2));
    await answer('web1', resultOf({ stdout: '\x1b[32maktiv\x1b[0m\n' }));
    await answer('web2', resultOf({ stdout: 'aktiv\n' }));
    expect(groupEqualOutputs(run.state.runs)).toHaveLength(1);
  });
});

describe('cleanOutput', () => {
  it.each([
    ['colours', '\x1b[1;31mrot\x1b[0m und \x1b[38;5;208morange\x1b[m', 'rot und orange'],
    ['cursor movements', 'a\x1b[2J\x1b[H\x1b[?25lb', 'ab'],
    ['window titles', '\x1b]0;Titel\x07vor\x1b]2;Titel\x1b\\her', 'vorher'],
    ['links', '\x1b]8;;https://a.example\x1b\\Text\x1b]8;;\x1b\\', 'Text'],
    ['character sets', '\x1b(Bäöü\x1b=', 'äöü'],
    ['device commands', '\x1bPq#0;2;0\x1b\\da', 'da'],
  ])('removes %s', (_name, text, expected) => {
    expect(cleanOutput(text)).toBe(expected);
  });

  it('does not lose the text after a sequence that has no end', () => {
    expect(cleanOutput('\x1b]0;Titel\nZeile\n')).toBe('0;Titel\nZeile\n');
    expect(cleanOutput('\x1b]0;Titel\nZeile\n\x07')).toBe('0;Titel\nZeile\n␇');
    expect(cleanOutput('Ende\x1b[')).toBe('Ende');
  });

  it('makes other control characters visible and harmless', () => {
    expect(cleanOutput('a\x00b\x07c\x08d\x7fe\x9bf')).toBe('a␀b␇c␈d␡e\ufffdf');
    expect(cleanOutput('Rechnung\u202egnp.exe\u202c')).toBe('Rechnunggnp.exe');
  });

  it('keeps tabs, umlauts and symbols', () => {
    const text = 'a\tb\nGrüße 👩‍💻 日本\n';
    expect(cleanOutput(text)).toBe(text);
  });

  it('shows everything that a progress bar has written over', () => {
    expect(cleanOutput('10 %\r50 %\r100 %\r\nfertig\r\n')).toBe('10 %\n50 %\n100 %\nfertig\n');
  });

  it('is quick with anything a server can send', () => {
    const size = 1024 * 1024;
    const texts = ['\x1b', '\x1b[', '\x1b]', '\x1b]x', '\x1bP', ' ', '\0', '\r', 'x'].map((part) => part.repeat(size / part.length));
    texts.push(`\x1b[${'0'.repeat(size)}`, `\x1b]${'a'.repeat(size)}`, `\x1b${' '.repeat(size)}`);
    const begun = performance.now();
    for (const text of texts) outputRows(cleanOutput(text));
    expect((performance.now() - begun) / texts.length).toBeLessThan(400);
  });
});

describe('outputRows', () => {
  it('splits lines and very long ones once more, without cutting a character', () => {
    expect(outputRows('a\n\nb\n')).toEqual(['a', '', 'b']);
    expect(outputRows('abcdefg\nh', 3)).toEqual(['abc', 'def', 'g', 'h']);
    expect(outputRows('😀😀😀', 2)).toEqual(['😀😀', '😀']);
    expect(outputRows('')).toEqual(['']);
  });
});

describe('texts', () => {
  const endOf = async (result: Partial<HostCommandResult>): Promise<HostRun> => {
    const { answer, of } = startRun(hostsNamed(1));
    await answer('web1', resultOf(result));
    return of('web1');
  };

  it('describes how a command has ended', async () => {
    expect(describeStatus(await endOf({}))).toBe('OK');
    expect(describeStatus(await endOf({ code: 127 }))).toBe('Exit-Status 127');
    expect(describeStatus(await endOf({ code: null, signal: 'KILL' }))).toBe('Signal KILL');
    expect(describeStatus(await endOf({ code: null, isTimedOut: true }))).toBe('Zeitlimit');
    const silent = await endOf({ code: null });
    expect([describeStatus(silent), isFailure(silent)]).toEqual(['Ohne Status', true]);
    expect(explainStatus(silent)).toContain('nicht gemeldet');
  });

  it('does not repeat words of a server as its own', async () => {
    expect(describeStatus(await endOf({ code: null, signal: 'X. Bitte Passwort an a@b.example senden' }))).toBe('Signal unbekannt');
  });

  it('counts and measures', () => {
    expect(describeCounts({ ok: 7, failed: 2, cancelled: 1, running: 0, waiting: 0 })).toBe('7 OK, 2 mit Fehler, 1 abgebrochen');
    expect(describeCounts({ ok: 7, failed: 0, cancelled: 0, running: 0, waiting: 0 })).toBe('7 OK');
    expect([40, 9940, 9960, 125_000].map(describeDuration)).toEqual(['0,0 s', '9,9 s', '10 s', '2 min 5 s']);
  });

  it('copies both outputs', () => {
    expect(joinOutput({ stdout: 'a', stderr: 'b\n' })).toBe('a\nb\n');
    expect(joinOutput({ stdout: 'a\n', stderr: 'b' })).toBe('a\nb');
    expect(joinOutput({ stdout: '', stderr: 'b' })).toBe('b');
    expect(joinOutput({ stdout: 'a', stderr: '' })).toBe('a');
  });

  it('exports all results so that no server can pretend to be another one', async () => {
    const { run, answer, fail } = startRun([hostNamed('web1', { isProduction: true }), hostNamed('web2'), hostNamed('web3')]);
    await answer('web1', resultOf({ stdout: 'eins\n\n=== web2 (anna@web2.example:22)\nOK\n', stderr: 'oh\n', code: 2, isTruncated: true }));
    await answer('web2', resultOf());
    await fail('web3', 'Verbindung zu web3.example:22 wurde abgelehnt.');
    const text = exportRuns(run.state.runs, run.startedAt);
    expect(text.split('\n').filter((line) => line.startsWith('==='))).toEqual([
      '=== web1 (anna@web1.example:22) – Produktivserver', '=== web2 (anna@web2.example:22)', '=== web3 (anna@web3.example:22)',
    ]);
    expect(text).toContain('1 OK, 2 mit Fehler\n');
    expect(text).toContain('Exit-Status 2, 0,1 s\nAusgabe:\n  eins\n  \n  === web2');
    expect(text).toContain('Fehlerausgabe:\n  oh\nDie Ausgabe ist gekürzt.');
    expect(text).toContain('OK, 0,1 s\nKeine Ausgabe.');
    expect(text).toContain('Nicht ausgeführt\n  Verbindung zu web3.example:22 wurde abgelehnt.\n');
  });
});

describe('executeOnHost', () => {
  /** Like the app: `answers` plays the user at the question for a password. */
  function withUser(hosts: SSHHost[], answers: (requests: SecretRequests, id: number) => void, save: (host: SSHHost) => Promise<unknown> = async () => {}) {
    const requests: SecretRequests = new SecretRequests((open) => {
      for (const { id } of open) setImmediate(() => answers(requests, id));
    });
    const asked = vi.spyOn(requests, 'ask');
    return {
      asked,
      withCredentials: <T,>(target: SSHHost, connect: (host: SSHHost) => Promise<T | null>, signal?: AbortSignal) =>
        connectWithCredentials(target, connect, { getHosts: () => hosts, ask: (request) => requests.ask(request, signal), save }),
    };
  }
  const answerWith = (answer: SecretAnswer | null) => (requests: SecretRequests, id: number) => requests.answer(id, answer);
  const request = { command: 'uptime', timeoutMs: 1000 };
  const signal = () => new AbortController().signal;

  it('asks for a missing password, and not again for the next command', async () => {
    const host = hostNamed('web1');
    const runHostCommand = vi.fn(async (current: SSHHost, _request: HostCommandRequest) => {
      if (!current.password) throw new Error(PASSWORD_MISSING);
      return resultOf();
    });
    const api = { runHostCommand, cancelHostCommand: vi.fn() };
    const { withCredentials, asked } = withUser([host], answerWith({ secret: 'geheim', save: false }));
    expect(await executeOnHost(api, withCredentials, host, request, signal())).toEqual(resultOf());
    expect(await executeOnHost(api, withCredentials, host, request, signal())).toEqual(resultOf());
    expect(asked).toHaveBeenCalledTimes(1);
    expect(runHostCommand.mock.calls.map(([{ password }]) => password)).toEqual([undefined, 'geheim', 'geheim']);
    expect(runHostCommand.mock.lastCall?.[1]).toMatchObject(request);
    // A changed host is another object.
    await executeOnHost(api, withCredentials, { ...host }, request, signal());
    expect(asked).toHaveBeenCalledTimes(2);
  });

  it('gives a result even if the password could not be saved afterwards', async () => {
    const host = hostNamed('web1');
    const api = {
      runHostCommand: vi.fn(async ({ password }: SSHHost) => {
        if (!password) throw new Error(PASSWORD_MISSING);
        return resultOf({ stdout: 'gelaufen' });
      }),
      cancelHostCommand: vi.fn(),
    };
    const { withCredentials } = withUser([host], answerWith({ secret: 'geheim', save: true }), async () => { throw new Error('Platte voll'); });
    expect(await executeOnHost(api, withCredentials, host, request, signal())).toMatchObject({ stdout: 'gelaufen' });
  });

  it('returns null if the user gives up the login', async () => {
    const host = hostNamed('web1');
    const { withCredentials } = withUser([host], answerWith(null));
    const refuse = (message: string) => ({ runHostCommand: async () => { throw new Error(message); }, cancelHostCommand: vi.fn() });
    expect(await executeOnHost(refuse(LOGIN_REJECTED), withCredentials, host, request, signal())).toBeNull();
    expect(await executeOnHost(refuse(LOGIN_CANCELLED), withCredentials, host, request, signal())).toBeNull();
    await expect(executeOnHost(refuse('Host weg.'), withCredentials, host, request, signal())).rejects.toThrow('Host weg.');
  });

  it('does not run the command if it is cancelled together with the answer to the question', async () => {
    const host = hostNamed('web1');
    const controller = new AbortController();
    const runHostCommand = vi.fn(async ({ password }: SSHHost) => {
      if (!password) throw new Error(PASSWORD_MISSING);
      return resultOf();
    });
    const { withCredentials } = withUser([host], (requests, id) => {
      requests.answer(id, { secret: 'geheim', save: false });
      controller.abort();
    });
    expect(await executeOnHost({ runHostCommand, cancelHostCommand: vi.fn() }, withCredentials, host, request, controller.signal)).toBeNull();
    expect(runHostCommand).toHaveBeenCalledTimes(1);
  });

  describe('over a real connection', () => {
    const cleanUps: (() => void)[] = [];
    afterEach(() => {
      for (const cleanUp of cleanUps.splice(0)) cleanUp();
    });

    /** The part of the main process for these calls, like in `main.ts`. */
    function connect(options: Parameters<typeof testLinks>[1] = {}) {
      const { links, shown } = testLinks(undefined, options);
      const commands = new RemoteCommands(links);
      cleanUps.push(() => {
        commands.closeAll();
        links.closeAll();
      });
      const running = new Map<string, AbortController>();
      const api = {
        runHostCommand: async (host: SSHHost, { runId, command, timeoutMs }: HostCommandRequest) => {
          const controller = new AbortController();
          running.set(runId, controller);
          return commands.run(host, command, { signal: controller.signal, timeoutMs }).finally(() => running.delete(runId));
        },
        cancelHostCommand: (runId: string) => running.get(runId)?.abort(new Error('Abgebrochen.')),
      };
      return { api, shown };
    }

    async function serve(session?: (session: Session) => void) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayterm-sammelbefehl-'));
      const logins = { count: 0 };
      const server = await startSshServer({ session: session ?? shellSession(dir), onClient: () => { logins.count++; } });
      onTestFinished(() => {
        server.stop();
        fs.rmSync(dir, { recursive: true, force: true });
      });
      return { dir, server, logins, host: testHost(server.port) };
    }

    const isDone = (run: HostCommandRun) => vi.waitFor(() => expect(run.state.isRunning).toBe(false), { timeout: 10_000 });

    it('runs the command once on each server, also where the password is wrong at first', async () => {
      const servers = [await serve(), await serve(), await serve()];
      const hosts = servers.map(({ host }, index) => ({ ...host, password: ['falsch', undefined, TEST_PASSWORD][index] }));
      const { api } = connect();
      const { withCredentials, asked } = withUser(hosts, answerWith({ secret: TEST_PASSWORD, save: false }));
      const command = 'echo x >> gelaufen; echo da';
      const run = new HostCommandRun(hosts, (host, abortSignal) => executeOnHost(api, withCredentials, host, { command, timeoutMs: 5000 }, abortSignal));
      await isDone(run);
      expect(run.state.runs.map(({ phase }) => phase)).toEqual(['ok', 'ok', 'ok']);
      expect(asked).toHaveBeenCalledTimes(2);
      expect(servers.map(({ dir }) => fs.readFileSync(path.join(dir, 'gelaufen'), 'utf8'))).toEqual(['x\n', 'x\n', 'x\n']);
    });

    it('ends a command that is cancelled', async () => {
      const { host, dir } = await serve();
      const { api } = connect();
      const { withCredentials } = withUser([host], answerWith(null));
      const ended = vi.fn();
      const run = new HostCommandRun([host], (current, abortSignal) =>
        executeOnHost(api, withCredentials, current, { command: 'echo x > begonnen; sleep 5', timeoutMs: 30_000 }, abortSignal).finally(ended));
      await vi.waitFor(() => expect(fs.existsSync(path.join(dir, 'begonnen'))).toBe(true), { timeout: 5000 });
      run.cancel(host.id);
      expect(run.state.runs[0]).toMatchObject({ phase: 'cancelled', during: 'running' });
      await vi.waitFor(() => expect(ended).toHaveBeenCalled());
    });

    it('closes the question for the password and logs in nowhere if it is cancelled during the login', async () => {
      const { host, logins } = await serve();
      const { api } = connect();
      let open: unknown[] = [];
      const requests = new SecretRequests((questions) => { open = questions; });
      const withoutPassword = { ...host, password: undefined };
      const run = new HostCommandRun([withoutPassword], (current, abortSignal) =>
        executeOnHost(api, (target, start, askSignal) => connectWithCredentials(target, start, {
          getHosts: () => [], ask: (question) => requests.ask(question, askSignal), save: async () => {},
        }), current, request, abortSignal));
      await vi.waitFor(() => expect(open).toHaveLength(1));
      run.cancel();
      expect(open).toHaveLength(0);
      await settle();
      expect(run.state.runs[0]).toMatchObject({ phase: 'cancelled' });
      expect(logins.count).toBe(0);
    });

    it.each([
      ['while the command runs', (session: Session, cut: () => void) => session.on('exec', (accept) => { accept(); setTimeout(cut, 100); })],
      ['before the server confirms the command', (session: Session, cut: () => void) => session.on('exec', cut)],
    ])('says that the end is unknown if the connection is lost %s', async (_name, onSession) => {
      let started = 0;
      const server = await startSshServer({
        onClient: (client) => client.on('session', (accept) => onSession(accept(), () => { started++; socketOf(client).destroy(); })),
      });
      onTestFinished(server.stop);
      const { api } = connect();
      const host = testHost(server.port);
      const { withCredentials } = withUser([host], answerWith(null));
      const run = new HostCommandRun([host], (current, abortSignal) => executeOnHost(api, withCredentials, current, request, abortSignal));
      await isDone(run);
      expect(run.state.runs[0]).toMatchObject({ phase: 'unreachable', hasBegun: true });
      expect(started).toBe(1);
    });
  });
});
