import type { ServerDisk, SystemLoad } from '../types/monitor';

const NO_VALUE = '–';

/** `12 %`, with a space that does not break the line. */
export const formatPercent = (percent: number | null): string => (percent === null ? NO_VALUE : `${Math.round(percent)}\u00a0%`);

export type LoadLevel = 'normal' | 'high' | 'critical';

const levelOf = (percent: number | null, high: number, critical: number): LoadLevel => {
  // Judged like it is shown.
  const shown = Math.round(percent ?? 0);
  if (shown >= critical) return 'critical';
  return shown >= high ? 'high' : 'normal';
};

/** For CPU and memory. */
export const loadLevel = (percent: number | null): LoadLevel => levelOf(percent, 90, 95);

/** Like `df`: 100 % as soon as an ordinary user cannot write any more. */
export const diskPercent = ({ usedBytes, availableBytes }: Pick<ServerDisk, 'usedBytes' | 'availableBytes'>): number =>
  (usedBytes + availableBytes > 0 ? (100 * usedBytes) / (usedBytes + availableBytes) : 0);

/** The disk that needs attention first; the one with the system if several are equally full. */
export const fullestDisk = (disks: readonly ServerDisk[]): ServerDisk | undefined =>
  [...disks].sort((a, b) => diskPercent(b) - diskPercent(a) || Number(b.mount === '/') - Number(a.mount === '/'))[0];

export const diskLevel = (percent: number): LoadLevel => levelOf(percent, 80, 90);

const UNITS = ['KB', 'MB', 'GB', 'TB', 'PB'];

/** `1,5 GB`, in steps of 1024 like the tools on servers. */
export function formatBytes(bytes: number): string {
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 999.5 && unit < UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toLocaleString('de-DE', { maximumFractionDigits: value < 10 ? 1 : 0 })}\u00a0${UNITS[unit]}`;
}

const amount = (count: number, one: string, many: string): string => `${count}\u00a0${count === 1 ? one : many}`;

/** The two largest units, e.g. `12 Tage, 3 Std.` */
export function formatUptime(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days > 0) return `${amount(days, 'Tag', 'Tage')}, ${hours % 24}\u00a0Std.`;
  if (hours > 0) return `${hours}\u00a0Std., ${minutes % 60}\u00a0Min.`;
  return minutes > 0 ? `${minutes}\u00a0Min.` : 'unter 1\u00a0Min.';
}

export const formatLoadAverage = (averages: readonly number[]): string =>
  averages.map((average) => average.toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })).join(' · ');

export const formatTime = (time: number): string => new Date(time).toLocaleTimeString('de-DE');

/** What the status bar says to somebody who cannot see it. */
export const describeLoad = ({ cpuPercent, memoryPercent, user }: SystemLoad): string =>
  `CPU ${formatPercent(cpuPercent)}, Arbeitsspeicher ${formatPercent(memoryPercent)}, Benutzer ${user}`;
