import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { LocalLoad } from '../electron/services/LocalLoad';
import { NOBODY_WATCHES } from '../src/utils/serverStatus';

const watching = vi.hoisted(() => ({ isShown: true }));
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [{ isVisible: () => watching.isShown, isMinimized: () => false }] },
  powerMonitor: { getSystemIdleState: () => 'active' },
}));

beforeEach(() => {
  watching.isShown = true;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** Two cores that have been busy for `busy` and idle for `idle` in all. */
const cpus = (busy: number, idle: number) => [0, 1].map(() => ({
  model: '', speed: 0, times: { user: busy / 4, nice: 0, sys: busy / 4, irq: 0, idle: idle / 2 },
}));

it('reads the load of this Mac', async () => {
  const load = await new LocalLoad().read();
  expect(load.user).toBe(os.userInfo().username);
  expect(load.cpuPercent).toBeGreaterThanOrEqual(0);
  expect(load.cpuPercent).toBeLessThanOrEqual(100);
  expect(load.memoryPercent).toBeGreaterThan(5);
  expect(load.memoryPercent).toBeLessThanOrEqual(100);
});

it('measures for the first answer and compares with it for the next one', async () => {
  const spy = vi.spyOn(os, 'cpus').mockReturnValueOnce(cpus(100, 100)).mockReturnValueOnce(cpus(130, 170));
  const load = new LocalLoad();
  expect((await load.read()).cpuPercent).toBe(30);
  spy.mockReturnValueOnce(cpus(140, 260));
  vi.useFakeTimers({ now: Date.now() + 5000, toFake: ['Date'] });
  expect((await load.read()).cpuPercent).toBe(10);
  expect(spy).toHaveBeenCalledTimes(3);
  // Nobody has looked for an hour: the average of that time would say nothing about now.
  vi.setSystemTime(Date.now() + 3_600_000);
  spy.mockReturnValueOnce(cpus(1000, 1000)).mockReturnValueOnce(cpus(1050, 1050));
  expect((await load.read()).cpuPercent).toBe(50);
});

it('measures once for several who want to know at the same time', async () => {
  const spy = vi.spyOn(os, 'cpus');
  const load = new LocalLoad();
  const [first, second] = await Promise.all([load.read(), load.read()]);
  expect(first).toBe(second);
  expect(spy).toHaveBeenCalledTimes(2);
});

it('counts the memory like the Activity Monitor', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayterm-load-'));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const vmStat = path.join(dir, 'vm_stat');
  fs.writeFileSync(vmStat, `#!/bin/sh
cat <<END
Mach Virtual Memory Statistics: (page size of 1000 bytes)
Pages free:                       1.
Pages wired down:               100.
Pages purgeable:                 50.
Anonymous pages:                300.
Pages occupied by compressor:   150.
END
`, { mode: 0o755 });
  vi.spyOn(os, 'totalmem').mockReturnValue(1_000_000);
  expect((await new LocalLoad(vmStat).read()).memoryPercent).toBe(50);
});

it('makes do with the free memory if macOS does not tell more', async () => {
  vi.spyOn(os, 'totalmem').mockReturnValue(1000);
  vi.spyOn(os, 'freemem').mockReturnValue(250);
  expect((await new LocalLoad('/gibt/es/nicht').read()).memoryPercent).toBe(75);
});

it('does nothing while nobody can see the window', async () => {
  watching.isShown = false;
  const spy = vi.spyOn(os, 'cpus');
  await expect(new LocalLoad().read()).rejects.toThrow(NOBODY_WATCHES);
  expect(spy).not.toHaveBeenCalled();
});
