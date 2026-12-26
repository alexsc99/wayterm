import type { HostColor, SSHHost } from '../types';

export const HOST_COLORS: readonly HostColor[] = ['blue', 'cyan', 'emerald', 'lime', 'amber', 'orange', 'rose', 'violet'];

export const HOST_COLOR_NAMES: Readonly<Record<HostColor, string>> = {
  blue: 'Blau',
  cyan: 'Türkis',
  emerald: 'Grün',
  lime: 'Hellgrün',
  amber: 'Gelb',
  orange: 'Orange',
  rose: 'Rosa',
  violet: 'Violett',
};

/** Tailwind only finds class names that are written out. Blue is a fixed value, because the palette `blue` follows the accent colour. */
export const HOST_COLOR_CLASSES: Readonly<Record<HostColor, { dot: string; text: string; border: string }>> = {
  blue: { dot: 'bg-[#3b82f6]', text: 'text-[#3b82f6]', border: 'border-[#3b82f6]' },
  cyan: { dot: 'bg-cyan-500', text: 'text-cyan-400', border: 'border-cyan-500' },
  emerald: { dot: 'bg-emerald-500', text: 'text-emerald-400', border: 'border-emerald-500' },
  lime: { dot: 'bg-lime-500', text: 'text-lime-400', border: 'border-lime-500' },
  amber: { dot: 'bg-amber-500', text: 'text-amber-400', border: 'border-amber-500' },
  orange: { dot: 'bg-orange-500', text: 'text-orange-400', border: 'border-orange-500' },
  rose: { dot: 'bg-rose-500', text: 'text-rose-400', border: 'border-rose-500' },
  violet: { dot: 'bg-violet-500', text: 'text-violet-400', border: 'border-violet-500' },
};

export const hostName = ({ label, hostname }: Pick<SSHHost, 'label' | 'hostname'>): string => label || hostname;

const collator = new Intl.Collator('de', { numeric: true, sensitivity: 'base' });

/** Favourites first, then by name (`web2` before `web10`). */
export const compareHosts = (a: SSHHost, b: SSHHost): number =>
  Number(b.favorite === true) - Number(a.favorite === true) || collator.compare(hostName(a), hostName(b));

export interface HostGroup {
  /** Empty for the hosts without a group. */
  name: string;
  hosts: SSHHost[];
}

/** Groups by name, the hosts without one at the end. Every group is sorted with `compareHosts`. */
export function groupHosts(hosts: readonly SSHHost[]): HostGroup[] {
  const groups = new Map<string, SSHHost[]>();
  for (const host of hosts) {
    const name = host.group ?? '';
    groups.set(name, [...(groups.get(name) ?? []), host]);
  }
  return Array.from(groups, ([name, members]) => ({ name, hosts: members.sort(compareHosts) }))
    .sort((a, b) => Number(a.name === '') - Number(b.name === '') || collator.compare(a.name, b.name));
}

/** Removes the names of groups that no host belongs to. The empty one stands for the hosts without a group. */
export function forgetMissingGroups(names: Set<string>, hosts: readonly SSHHost[]): void {
  const existing = new Set(hosts.map(({ group }) => group ?? ''));
  for (const name of [...names]) if (!existing.has(name)) names.delete(name);
}

/** Names of all groups, sorted. */
export const groupNames = (hosts: readonly SSHHost[]): string[] =>
  groupHosts(hosts).map(({ name }) => name).filter((name) => name !== '');
