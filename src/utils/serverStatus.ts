import type { SSHHost } from '../types';
import type { ContainerEngine, ContainerList, ServerContainer, ServerDisk, ServerProcess, ServerStatus, SystemLoad } from '../types/monitor';
import { isAuthError, isHostKeyError, isLoginRequired, serverAddress, splitServerText, withServerText } from './credentials';

// What servers answer to the scripts of `monitorScripts.ts`. Whatever a system does not tell becomes null.

/** By this text the app recognises that asking again is of no use. */
export const SERVER_UNSUPPORTED = 'Der Server gibt keine Auskunft, weil sich dort keine Unix-Shell meldet. Bei Netzwerkgeräten ist das üblich.';
/** Nobody looks at the window, so nothing was asked. The former values stay valid. */
export const NOBODY_WATCHES = 'Das Fenster ist gerade nicht zu sehen.';

/** Only the user can change something about these errors, so nothing may ask again on its own. */
export const isServerUnavailable = (message: string): boolean =>
  isLoginRequired(message) || isAuthError(message) || isHostKeyError(message) || splitServerText(message).message.includes(SERVER_UNSUPPORTED);

export const isNobodyWatching = (message: string): boolean => message === NOBODY_WATCHES;

/** Values of one server must not appear for another: a tab keeps the address and the way that its host had when it was opened. */
export const serverKey = (host: SSHHost): string =>
  JSON.stringify([host.id, serverAddress(host), host.jumpHostId || '', host.proxyCommand || '']);

const MAX_TEXT_LENGTH = 200;

/** One line of a server without characters that control the display or turn the writing direction. */
const plainText = (text: string): string => text.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, MAX_TEXT_LENGTH);

const linesOf = (text = ''): string[] => text.split('\n').map((line) => line.trim()).filter(Boolean);

/** Undefined for everything that is not a plain number. */
function numberOf(text: string | undefined): number | undefined {
  const value = text?.trim() ? Number(text) : NaN;
  return Number.isFinite(value) ? value : undefined;
}

const percentOf = (part: number, whole: number): number | null =>
  (whole > 0 ? Math.min(100, Math.max(0, (100 * part) / whole)) : null);

/**
 * Splits an answer at the lines `<token> <name>`. What the login shell has said before does not matter, and nobody on
 * the server can know the token. Without any section the script has not run.
 */
export function splitSections(output: string, token: string): Map<string, string> {
  const [, ...parts] = output.split(`\n${token} `);
  return new Map(parts.map((part) => {
    const end = part.indexOf('\n');
    return end < 0 ? [part, ''] : [part.slice(0, end), part.slice(end + 1)];
  }));
}

export type Sections = ReadonlyMap<string, string>;

/** CPU time since the start of a system, in units of its own. */
export interface CpuSample {
  total: number;
  idle: number;
}

/** Null if no time has passed between them, or if the counters began anew. */
export const cpuPercentBetween = (before: CpuSample, after: CpuSample): number | null => {
  const total = after.total - before.total;
  return percentOf(total - (after.idle - before.idle), total);
};

/** Lines `cpu …` of /proc/stat, the oldest first. */
function readCpuSamples(text: string | undefined): CpuSample[] {
  return linesOf(text).filter((line) => /^cpu\s/.test(line)).map((line) => {
    // The time of guests, which follows, is part of the first two numbers.
    const times = line.split(/\s+/).slice(1, 9).map((time) => numberOf(time) ?? 0);
    const [, , , idle = 0, waiting = 0] = times;
    return { total: times.reduce((sum, time) => sum + time, 0), idle: idle + waiting };
  });
}

/** Last line of `iostat`, the share of user, system and idle time. The first one covers the time since the start. */
function readIostat(text: string | undefined): number | null {
  const shares = linesOf(text).at(-1)?.split(/\s+/).slice(0, 3).map(numberOf);
  const [user, system, idle] = shares ?? [];
  return user === undefined || system === undefined || idle === undefined ? null : percentOf(user + system, user + system + idle);
}

export interface CpuReading {
  percent: number | null;
  /** To be compared with the next one. */
  sample?: CpuSample;
}

export function readCpu(sections: Sections, former?: CpuSample): CpuReading {
  const text = sections.get('cpu');
  if (readSystem(sections) === 'Darwin') return { percent: readIostat(text) };
  const samples = readCpuSamples(text);
  const sample = samples.at(-1);
  const before = samples.length > 1 ? samples[0] : former;
  return { percent: sample && before ? cpuPercentBetween(before, sample) : null, sample };
}

type Usage = ServerStatus['memory'];

/** Lines like `MemTotal:  8000000 kB`, in bytes. */
function readMeminfo(text: string | undefined): Map<string, number> {
  const values = new Map<string, number>();
  for (const line of linesOf(text)) {
    const [, name, size] = line.match(/^(\w+):\s+(\d+) kB$/) ?? [];
    if (name) values.set(name, Number(size) * 1024);
  }
  return values;
}

function readLinuxMemory(text: string | undefined): { memory: Usage; swap: Usage } {
  const info = readMeminfo(text);
  const value = (name: string): number => info.get(name) ?? 0;
  const [totalBytes, swapBytes] = [value('MemTotal'), value('SwapTotal')];
  // Kernels before 3.14 do not tell what is available.
  const availableBytes = info.get('MemAvailable') ?? value('MemFree') + value('Buffers') + value('Cached') + value('SReclaimable') - value('Shmem');
  return {
    memory: totalBytes > 0 && availableBytes > 0 ? { totalBytes, usedBytes: Math.max(0, totalBytes - availableBytes) } : null,
    swap: swapBytes > 0 ? { totalBytes: swapBytes, usedBytes: Math.max(0, swapBytes - value('SwapFree')) } : null,
  };
}

/** Used memory like in the Activity Monitor of macOS: of apps, wired and compressed. Null if it is not the output of `vm_stat`. */
export function readVmStat(text: string): number | null {
  const pageSize = numberOf(text.match(/page size of (\d+) bytes/)?.[1]);
  const pages = (name: string): number | undefined => numberOf(text.match(new RegExp(`^${name}: +(\\d+)\\.$`, 'm'))?.[1]);
  const [anonymous, purgeable, wired, compressed] =
    [pages('Anonymous pages'), pages('Pages purgeable'), pages('Pages wired down'), pages('Pages occupied by compressor')];
  if (pageSize === undefined || anonymous === undefined || wired === undefined) return null;
  return (Math.max(0, anonymous - (purgeable ?? 0)) + wired + (compressed ?? 0)) * pageSize;
}

/** `hw.memsize`, followed by `vm_stat` and `vm.swapusage`. */
function readMacMemory(text = ''): { memory: Usage; swap: Usage } {
  const totalBytes = numberOf(text.trimStart().split('\n')[0]);
  const usedBytes = readVmStat(text);
  const [, total, used] = text.match(/total = ([\d.]+)M +used = ([\d.]+)M/) ?? [];
  const megabytes = (size: string): number => Math.round(Number(size) * 1024 * 1024);
  return {
    memory: totalBytes && usedBytes !== null ? { totalBytes, usedBytes: Math.min(usedBytes, totalBytes) } : null,
    swap: Number(total) > 0 ? { totalBytes: megabytes(total), usedBytes: megabytes(used) } : null,
  };
}

function readMemory(sections: Sections): { memory: Usage; swap: Usage } {
  const text = sections.get('memory');
  return readSystem(sections) === 'Darwin' ? readMacMemory(text) : readLinuxMemory(text);
}

const readSystem = (sections: Sections): string => plainText(sections.get('system') ?? '');

/** `cpu` comes from `readCpu`, which needs the former answer. `fallbackUser`: in case the server knows no name. */
export function readLoad(sections: Sections, cpuPercent: number | null, fallbackUser: string): SystemLoad {
  const { memory } = readMemory(sections);
  return {
    user: plainText(sections.get('user') ?? '') || fallbackUser,
    cpuPercent,
    memoryPercent: memory && percentOf(memory.usedBytes, memory.totalBytes),
  };
}

/** `PRETTY_NAME` of /etc/os-release, or the only line of an older file like /etc/redhat-release. */
function readRelease(text: string | undefined): string | undefined {
  const lines = linesOf(text);
  const name = lines.find((line) => line.startsWith('PRETTY_NAME='))?.slice('PRETTY_NAME='.length).replace(/^(["'])(.*)\1$/, '$2')
    ?? lines.find((line) => !line.includes('='));
  return (name && plainText(name)) || undefined;
}

/** /proc/uptime, or the time of the start and the current time in seconds. */
function readUptime(text: string | undefined): number | null {
  const [first = '', now] = linesOf(text);
  const start = first.match(/\bsec = (\d+)/)?.[1];
  const seconds = start ? (numberOf(now) ?? NaN) - Number(start) : numberOf(first.split(' ')[0]) ?? NaN;
  return seconds >= 0 ? Math.floor(seconds) : null;
}

function readLoadAverage(text: string | undefined): ServerStatus['loadAverage'] {
  const [one, five, fifteen] = (text ?? '').replace(/[{}]/g, '').trim().split(/\s+/).map(numberOf);
  return one === undefined || five === undefined || fifteen === undefined ? null : [one, five, fifteen];
}

/** File systems without a disk behind them, and images that are always full. */
const PSEUDO_DEVICE = /^(?:none|udev|dev|run|shm|proc|sysfs|cgroup\w*|devfs|devtmpfs|tmpfs|ramfs|rootfs|overlay|efivarfs|squashfs|snapfuse|fuse-overlayfs|map .*|\/dev\/loop\d+)$/;
const MAC_DATA_VOLUME = '/System/Volumes/Data';
const MAC_SYSTEM_VOLUME = /^\/(?:System\/Volumes|private\/var)\//;
const MAX_DISKS = 200;

/** Output of `df -P -k`. */
export function readDisks(text: string | undefined, system: string): ServerDisk[] {
  const isMac = system === 'Darwin';
  const all = linesOf(text).flatMap((line): ServerDisk[] => {
    const [, device, total, used, available, mount] = line.match(/^(.+?)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(?:\d+%|-)\s+(\/.*)$/) ?? [];
    if (!device || Number(total) === 0) return [];
    // The root of a container is an overlay and yet the one that counts.
    if (PSEUDO_DEVICE.test(device) && (mount !== '/' || device === 'rootfs')) return [];
    const [totalBytes, usedBytes, availableBytes] = [total, used, available].map((size) => Math.max(0, Number(size)) * 1024);
    return [{ mount: plainText(mount), device: plainText(device), totalBytes, usedBytes, availableBytes }];
  });
  // On a Mac `/` only holds the system. The volume with the data is shown in its place, like in the Finder.
  const data = isMac && all.find(({ mount }) => mount === MAC_DATA_VOLUME);
  const disks = data
    ? [{ ...data, mount: '/' }, ...all.filter(({ mount }) => mount !== '/' && !MAC_SYSTEM_VOLUME.test(mount))]
    : all;
  const byDisk = new Map<string, ServerDisk>();
  for (const disk of disks) {
    // Folders of a disk can be mounted several times. The volumes of a Mac share the space of their container.
    const key = isMac ? `${disk.totalBytes}:${disk.availableBytes}` : disk.device;
    const known = byDisk.get(key);
    if (!known || disk.mount.length < known.mount.length) byDisk.set(key, disk);
  }
  return [...byDisk.values()].slice(0, MAX_DISKS);
}

/** What the script has measured for each process, with the lines of `stat` and /proc/<pid>/status about it. */
function readLinuxProcesses(sections: Sections, memoryBytes: number): ServerProcess[] {
  const owners = new Map(linesOf(sections.get('owners')).map((line) => {
    const [, pid = '', user = ''] = line.match(/^\/proc\/(\d+) (.*)$/) ?? [];
    return [pid, user];
  }));
  const details = new Map<string, string>();
  for (const line of linesOf(sections.get('details'))) {
    const [, pid, field, value] = line.match(/^\/proc\/(\d+)\/status:(\w+):\s*(.*)$/) ?? [];
    if (pid) details.set(`${pid}:${field}`, value);
  }
  return linesOf(sections.get('cpu')).flatMap((line): ServerProcess[] => {
    const [, pid, cpu] = line.match(/^(\d+) ([\d.]+)$/) ?? [];
    // Without a name it has ended in the meantime.
    const command = pid && plainText(details.get(`${pid}:Name`) ?? '');
    if (!command) return [];
    const residentBytes = parseInt(details.get(`${pid}:VmRSS`) ?? '0', 10) * 1024;
    return [{
      pid: Number(pid),
      user: plainText(owners.get(pid) ?? ''),
      cpuPercent: Number(cpu),
      memoryPercent: percentOf(residentBytes, memoryBytes) ?? 0,
      command,
    }];
  });
}

/** Columns pid, user, CPU, memory and command of `ps`. */
const readPsProcesses = (text: string | undefined): ServerProcess[] => linesOf(text).flatMap((line): ServerProcess[] => {
  const [, pid, user, cpu, memory, command] = line.match(/^(\d+)\s+(\S+)\s+([\d.]+)\s+([\d.]+)\s+(.+)$/) ?? [];
  if (!pid) return [];
  return [{
    pid: Number(pid),
    user: plainText(user),
    cpuPercent: Number(cpu),
    memoryPercent: Number(memory),
    // Some systems give the whole path, in which the name comes last.
    command: plainText(command.startsWith('/') ? command.slice(command.lastIndexOf('/') + 1) : command) || plainText(command),
  }];
});

export function readStatus(sections: Sections, cpuPercent: number | null, fallback: { user: string; hostname: string }, takenAt: number): ServerStatus {
  const system = readSystem(sections);
  const { memory, swap } = readMemory(sections);
  const cores = numberOf(sections.get('cores'));
  return {
    ...readLoad(sections, cpuPercent, fallback.user),
    hostname: plainText(sections.get('hostname') ?? '') || fallback.hostname,
    system: readRelease(sections.get('release')),
    kernel: plainText(sections.get('kernel') ?? '') || undefined,
    uptimeSeconds: readUptime(sections.get('uptime')),
    loadAverage: readLoadAverage(sections.get('average')),
    cpuCount: cores && cores > 0 ? cores : null,
    memory,
    swap,
    disks: readDisks(sections.get('disks'), system),
    processes: system === 'Linux' ? readLinuxProcesses(sections, memory?.totalBytes ?? 0) : readPsProcesses(sections.get('processes')),
    takenAt,
  };
}

export const ENGINE_NAMES: Readonly<Record<ContainerEngine, string>> = { docker: 'Docker', podman: 'Podman' };

export const isContainerId = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f]{12,64}$/.test(id);

/** Cannot be part of a name, an image, a status or a port. A tab would be turned into spaces by older versions of Podman. */
export const CONTAINER_FORMAT = '{{.ID}}|{{.Names}}|{{.Image}}|{{.Status}}|{{.Ports}}';

const collator = new Intl.Collator('de', { numeric: true, sensitivity: 'base' });

/** Lines in `CONTAINER_FORMAT`, sorted by name so that rows stay in their place. */
const readContainerLines = (text: string): ServerContainer[] => linesOf(text).flatMap((line): ServerContainer[] => {
  const fields = line.split('|').map(plainText);
  const [id, names, image, status, ports] = fields;
  if (fields.length !== 5 || !isContainerId(id)) return [];
  return [{
    id,
    // Further names are those that other containers know it by.
    name: names.split(',')[0] || id,
    image,
    // Older versions of Docker have no field for it.
    isRunning: /^(?:Up|Restarting)\b/.test(status),
    status,
    ports,
  }];
}).sort((a, b) => collator.compare(a.name, b.name));

/** Why an engine has refused something, from its own words. */
export function describeEngineError(engine: ContainerEngine, text: string, message = `${ENGINE_NAMES[engine]} meldet einen Fehler.`): string {
  if (/permission denied while trying to connect|dial unix \S+: connect: permission denied/i.test(text)) {
    return `Dein Benutzer darf ${ENGINE_NAMES[engine]} auf diesem Server nicht steuern${engine === 'docker' ? ' (Gruppe docker)' : ''}.`;
  }
  if (/cannot connect to the docker daemon|failed to connect to the docker api/i.test(text)) return 'Docker läuft auf diesem Server nicht.';
  return withServerText(message, text.replace(/[\p{Cc}\p{Cf}]+/gu, ' '));
}

/** The first engine that has containers, otherwise the first one that is there. */
export function readContainers(sections: Sections): ContainerList {
  const answers = (['docker', 'podman'] as const).filter((engine) => sections.has(`${engine}-messages`)).map((engine): ContainerList => {
    const code = sections.get(`${engine}-code`)?.trim();
    if (code === undefined) return { engine, containers: [], problem: `${ENGINE_NAMES[engine]} antwortet auf diesem Server nicht.` };
    if (code !== '0') return { engine, containers: [], problem: describeEngineError(engine, sections.get(`${engine}-messages`) ?? '') };
    return { engine, containers: readContainerLines(sections.get(`${engine}-list`) ?? '') };
  });
  return answers.find(({ containers }) => containers.length > 0) ?? answers[0] ?? { engine: null, containers: [] };
}

// eslint-disable-next-line no-control-regex
const ESCAPE_SEQUENCES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|[\]PX^_][^\x07\x1b\n]*(?:\x07|\x1b\\)|[ -/]*[0-~])/g;

/** Output of a program as plain text: without colours, and of a line that was overwritten only what is left of it. */
export const plainLog = (text: string): string => text
  .replace(ESCAPE_SEQUENCES, '')
  .split('\n')
  .map((line) => line.split('\r').filter(Boolean).at(-1) ?? '')
  .join('\n')
  .replace(/(?![\n\t])[\p{Cc}\p{Cf}]/gu, '');
