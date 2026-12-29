import type { HostColor, SSHHost } from '../types';
import { findGroup } from './hostEdit';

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

export const compareNames = (a: string, b: string): number => collator.compare(a, b);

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

/**
 * Names of all folders, sorted: those the hosts are in and the remembered ones, which may be empty. `web` and `Web` are
 * one folder, and the hosts decide how it is written.
 */
export function folderNames(hosts: readonly SSHHost[], remembered: readonly string[]): string[] {
  const names = groupNames(hosts);
  for (const name of remembered) if (findGroup(name, names) === undefined) names.push(name);
  return names.sort(collator.compare);
}

/** What the host page shows. The empty name stands for the hosts without a folder. */
export type HostView = { kind: 'all' } | { kind: 'favorites' } | { kind: 'folder'; name: string };

export const ALL_HOSTS: HostView = { kind: 'all' };

export const isSameView = (a: HostView, b: HostView): boolean =>
  a.kind === b.kind && (a.kind !== 'folder' || b.kind !== 'folder' || a.name === b.name);

/** False for a folder that is gone. Hosts without a folder are only something of their own beside folders. */
export const isExistingView = (view: HostView, folders: readonly string[]): boolean =>
  view.kind !== 'folder' || (view.name === '' ? folders.length > 0 : folders.includes(view.name));

export const hostsInView = (hosts: readonly SSHHost[], view: HostView): SSHHost[] =>
  hosts.filter((host) => {
    if (view.kind === 'folder') return (host.group ?? '') === view.name;
    return view.kind === 'all' || host.favorite === true;
  });
