import { expect, it } from 'vitest';
import { describeLoad, diskLevel, diskPercent, formatBytes, formatLoadAverage, formatPercent, formatUptime, loadLevel } from '../src/utils/monitorFormat';

/** With ordinary spaces, which are easier to read here. */
const plain = (text: string) => text.replaceAll('\u00a0', ' ');

it('formats percentages without decimals', () => {
  expect([0, 12.4, 99.6, null].map((value) => plain(formatPercent(value)))).toEqual(['0 %', '12 %', '100 %', '–']);
});

it('judges values like they are shown', () => {
  expect([null, 0, 89.4, 89.5, 94.4, 95].map(loadLevel)).toEqual(['normal', 'normal', 'normal', 'high', 'high', 'critical']);
  expect([79, 80, 90].map(diskLevel)).toEqual(['normal', 'high', 'critical']);
});

it('counts a disk as full when nobody can write any more', () => {
  expect(diskPercent({ usedBytes: 95, availableBytes: 0 })).toBe(100);
  expect(diskPercent({ usedBytes: 30, availableBytes: 90 })).toBe(25);
  expect(diskPercent({ usedBytes: 0, availableBytes: 0 })).toBe(0);
});

it('formats sizes', () => {
  const gb = 1024 ** 3;
  expect([0, 1024 * 1023, 5.13 * gb, 15.6 * gb, 1000 * gb, 5000 * 1024 * gb].map((size) => plain(formatBytes(size))))
    .toEqual(['0 KB', '1 MB', '5,1 GB', '16 GB', '1 TB', '4,9 PB']);
});

it('formats the time since the start', () => {
  expect([20, 60, 3700, 86400 + 7200, 12 * 86400 + 3 * 3600].map((seconds) => plain(formatUptime(seconds))))
    .toEqual(['unter 1 Min.', '1 Min.', '1 Std., 1 Min.', '1 Tag, 2 Std.', '12 Tage, 3 Std.']);
});

it('formats the load average', () => {
  expect(formatLoadAverage([0.5, 12, 1.239])).toBe('0,50 · 12,00 · 1,24');
});

it('describes the load in words', () => {
  expect(plain(describeLoad({ cpuPercent: 12, memoryPercent: null, user: 'root' }))).toBe('CPU 12 %, Arbeitsspeicher –, Benutzer root');
});
