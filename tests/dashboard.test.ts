import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SSHHost } from '../src/types';
import type { ServerDisk, ServerStatus, StatusRequest } from '../src/types/monitor';
import {
  HOST_KEY_UNCONFIRMED, LOGIN_REJECTED, LOGIN_REQUIRED, PASSWORD_MISSING, withServerText,
} from '../src/utils/credentials';
import { reportOf, ServerDashboard, storedLoginMemory, type LoginMemory } from '../src/utils/dashboard';
import { fullestDisk } from '../src/utils/monitorFormat';
import { NOBODY_WATCHES, SERVER_UNSUPPORTED } from '../src/utils/serverStatus';

const host = (id: string, changes: Partial<SSHHost> = {}): SSHHost =>
  ({ id, label: id, hostname: `${id}.test`, port: 22, username: 'demo', authType: 'password', password: 'geheim', ...changes }) as SSHHost;

const status = (changes: Partial<ServerStatus> = {}): ServerStatus => ({
  user: 'demo', cpuPercent: 10, memoryPercent: 20, hostname: 'x', uptimeSeconds: 1, loadAverage: null, cpuCount: 1,
  memory: null, swap: null, disks: [], processes: [], takenAt: 1, ...changes,
});

const forgetful: LoginMemory = { has: () => false, set: () => {} };

/** A dashboard whose servers answer with what `answers` holds for their id. */
function start(hosts: SSHHost[], answers: Record<string, () => Promise<ServerStatus>>, options: { parallel?: number; memory?: LoginMemory } = {}) {
  const ask = vi.fn((asked: SSHHost, _request: StatusRequest) => answers[asked.id]());
  const dashboard = new ServerDashboard({ ask, memory: forgetful, ...options });
  dashboard.setHosts(hosts);
  dashboard.setActive(true);
  const stateOf = (id: string) => dashboard.getReports().get(id)?.state;
  const askedIds = () => ask.mock.calls.map(([asked]) => asked.id);
  return { dashboard, ask, stateOf, askedIds };
}

const ok = () => Promise.resolve(status());
const fail = (message: string) => () => Promise.reject(new Error(message));
const never = () => new Promise<ServerStatus>(() => {});
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe('ServerDashboard', () => {
  it('asks all hosts without the user, again and again', async () => {
    const { dashboard, ask, stateOf } = start([host('a'), host('b')], { a: ok, b: ok });
    await pass(0);
    expect([stateOf('a'), stateOf('b')]).toEqual(['reachable', 'reachable']);
    expect(ask.mock.calls.every(([, request]) => request.automatic && request.loginTimeoutMs! > 0)).toBe(true);
    await pass(15_000);
    expect(ask).toHaveBeenCalledTimes(4);
    dashboard.setActive(false);
    await pass(120_000);
    expect(ask).toHaveBeenCalledTimes(4);
    dashboard.setActive(true);
    await pass(0);
    expect(ask).toHaveBeenCalledTimes(6);
  });

  it('is not held up by servers that do not answer', async () => {
    const { stateOf, askedIds } = start([host('stumm1'), host('stumm2'), host('wach')], { stumm1: never, stumm2: never, wach: ok }, { parallel: 3 });
    await pass(0);
    expect(stateOf('wach')).toBe('reachable');
    expect(stateOf('stumm1')).toBe('unknown');
    await pass(60_000);
    // Never twice at the same time.
    expect(askedIds().filter((id) => id === 'stumm1')).toHaveLength(1);
  });

  it('gives the places of servers that take long to others, and no place twice', async () => {
    let most = 0;
    let running = 0;
    const quick = async () => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 100));
      running--;
      return status();
    };
    const [silent, awake] = [['s1', 's2'], ['w1', 'w2', 'w3', 'w4', 'w5']];
    const { stateOf } = start([...silent, ...awake].map((id) => host(id)), {
      ...Object.fromEntries(silent.map((id) => [id, () => new Promise<ServerStatus>((resolve) => setTimeout(() => resolve(status()), 5000))])),
      ...Object.fromEntries(awake.map((id) => [id, quick])),
    }, { parallel: 2 });
    await pass(1999);
    expect(awake.map(stateOf)).toEqual(awake.map(() => 'unknown'));
    await pass(400);
    expect(awake.map(stateOf)).toEqual(awake.map(() => 'reachable'));
    await pass(3000);
    expect(silent.map(stateOf)).toEqual(['reachable', 'reachable']);
    await pass(20_000);
    expect(most).toBe(2);
  });

  it('asks only a few servers at the same time', async () => {
    let running = 0;
    let most = 0;
    const slow = async () => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      running--;
      return status();
    };
    const hosts = Array.from({ length: 7 }, (_, index) => host(`h${index}`));
    const { dashboard } = start(hosts, Object.fromEntries(hosts.map(({ id }) => [id, slow])), { parallel: 2 });
    await pass(4000);
    expect(most).toBe(2);
    expect([...dashboard.getReports().values()].every(({ state }) => state === 'reachable')).toBe(true);
  });

  it('does not repeat a refused login on its own', async () => {
    const { dashboard, ask, stateOf } = start([host('a')], { a: fail(LOGIN_REJECTED) });
    await pass(600_000);
    expect(stateOf('a')).toBe('login');
    expect(ask).toHaveBeenCalledTimes(1);
    // What has nothing to do with the login changes nothing.
    dashboard.setHosts([host('a', { favorite: true, label: 'anders' })]);
    await pass(600_000);
    expect(ask).toHaveBeenCalledTimes(1);
    dashboard.refresh();
    await pass(0);
    expect(ask).toHaveBeenCalledTimes(2);
    dashboard.setHosts([host('a', { password: 'neu' })]);
    await pass(0);
    expect(ask).toHaveBeenCalledTimes(3);
    expect(ask.mock.lastCall![0].password).toBe('neu');
  });

  it('asks again when the jump host has got another login', async () => {
    const jump = host('tor', { password: 'alt' });
    const target = host('ziel', { jumpHostId: 'tor' });
    const { dashboard, askedIds } = start([jump, target], { tor: ok, ziel: fail(LOGIN_REQUIRED) });
    await pass(1000);
    dashboard.setHosts([{ ...jump, password: 'neu' }, target]);
    await pass(0);
    expect(askedIds().filter((id) => id === 'ziel')).toHaveLength(2);
  });

  it('uses a login of the user, also with a password that is not saved', async () => {
    const saved = host('a', { password: undefined });
    const answers = { a: fail(LOGIN_REQUIRED) as () => Promise<ServerStatus> };
    const { dashboard, ask, stateOf } = start([saved], answers);
    await pass(0);
    expect(dashboard.getReports().get('a')).toEqual({ state: 'login', problem: 'Es ist kein Passwort gespeichert.' });
    answers.a = ok;
    dashboard.accept({ ...saved, password: 'getippt' }, status({ cpuPercent: 77 }));
    expect(dashboard.getReports().get('a')?.status?.cpuPercent).toBe(77);
    await pass(15_000);
    expect(stateOf('a')).toBe('reachable');
    expect(ask.mock.lastCall![0].password).toBe('getippt');
    // Nobody else gets it.
    dashboard.setHosts([host('a', { password: undefined, hostname: 'fremd.test' })]);
    await pass(0);
    expect(ask.mock.lastCall![0].password).toBeUndefined();
  });

  it('asks again as soon as a terminal is connected', async () => {
    const { dashboard, ask } = start([host('a'), host('b')], { a: fail(HOST_KEY_UNCONFIRMED), b: ok });
    await pass(0);
    dashboard.loggedIn(['a', 'b', 'gelöscht']);
    await pass(0);
    expect(ask.mock.calls.map(([{ id }]) => id)).toEqual(['a', 'b', 'a']);
  });

  it('keeps the values while nobody looks at the window', async () => {
    const answers = { a: ok };
    const { stateOf } = start([host('a')], answers);
    await pass(0);
    answers.a = fail(NOBODY_WATCHES);
    await pass(15_000);
    expect(stateOf('a')).toBe('reachable');
    answers.a = fail('Zeitüberschreitung');
    await pass(15_000);
    expect(stateOf('a')).toBe('unreachable');
  });

  it('forgets deleted hosts, also with an answer on its way', async () => {
    let answer = (_status: ServerStatus): void => {};
    const { dashboard } = start([host('a')], { a: () => new Promise((resolve) => (answer = resolve)) });
    await pass(0);
    dashboard.setHosts([]);
    answer(status());
    await pass(0);
    expect(dashboard.getReports().size).toBe(0);
  });

  it('remembers whose login needs the user', async () => {
    const values = new Map<string, string>();
    const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => void values.set(key, value) };
    start([host('a'), host('b')], { a: () => Promise.resolve(status({ neededUser: true })), b: ok }, { memory: storedLoginMemory(storage) });
    await pass(0);
    expect([...values.values()].join()).not.toContain('geheim');
    // The next start of the app.
    const { ask } = start([host('a'), host('b')], { a: ok, b: ok }, { memory: storedLoginMemory(storage) });
    await pass(0);
    expect(ask.mock.calls.map(([, { neededUserBefore }]) => neededUserBefore)).toEqual([true, false]);
    expect(storedLoginMemory(storage).has(host('a'))).toBe(false);
    values.set('putty_plus_dashboard_logins', '{kaputt');
    expect(storedLoginMemory(storage).has(host('a'))).toBe(false);
  });
});

describe('reportOf', () => {
  const state = (message: string) => reportOf(message, host('a')).state;

  it('tells what is missing', () => {
    expect(state(HOST_KEY_UNCONFIRMED)).toBe('login');
    expect(state(`Der Host-Schlüssel von a.test:22 hat sich geändert. ${HOST_KEY_UNCONFIRMED}`)).toBe('key');
    expect(state(PASSWORD_MISSING)).toBe('login');
    expect(state(LOGIN_REJECTED)).toBe('login');
    expect(state('Verbindung zu a.test:22 wurde abgelehnt.')).toBe('unreachable');
    expect(reportOf(SERVER_UNSUPPORTED, host('a'))).toEqual({ state: 'reachable', problem: SERVER_UNSUPPORTED });
  });

  it('does not believe the server its words about the host key', () => {
    expect(state(withServerText(LOGIN_REJECTED, 'Der Host-Schlüssel hat sich geändert.'))).toBe('login');
  });
});

describe('fullestDisk', () => {
  const disk = (mount: string, usedBytes: number): ServerDisk => ({ mount, device: mount, totalBytes: 100, usedBytes, availableBytes: 100 - usedBytes });

  it('prefers the one with the system', () => {
    expect(fullestDisk([])).toBeUndefined();
    expect(fullestDisk([disk('/', 40), disk('/data', 91)])?.mount).toBe('/data');
    expect(fullestDisk([disk('/boot', 40), disk('/', 40)])?.mount).toBe('/');
  });
});
