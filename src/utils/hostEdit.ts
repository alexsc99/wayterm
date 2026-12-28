import type { SSHHost } from '../types';

/** The hosts file cuts longer names off. */
export const MAX_GROUP_LENGTH = 60;

const sameName = (a: string, b: string): boolean =>
  a.normalize('NFC').toLocaleLowerCase('de') === b.normalize('NFC').toLocaleLowerCase('de');

/** The name as it is saved. */
export const cleanGroupName = (typed: string): string => typed.replace(/\s+/g, ' ').trim();

/** The group that is meant by a typed name, also if it is written in other letters: `web` and `Web` are one group. */
export function findGroup(typed: string, groups: readonly string[]): string | undefined {
  const name = cleanGroupName(typed);
  return groups.find((group) => group === name) ?? groups.find((group) => sameName(group, name));
}

/** Groups to choose from while a name is being typed. */
export function suggestGroups(typed: string, groups: readonly string[]): string[] {
  const needle = cleanGroupName(typed).toLocaleLowerCase('de');
  if (!needle || findGroup(typed, groups) !== undefined) return [...groups];
  return groups.filter((group) => group.toLocaleLowerCase('de').includes(needle));
}

/** The host with other values in some fields. Empty if it does not exist any more. */
export const patchHost = (
  hosts: readonly SSHHost[],
  id: string,
  patch: (host: SSHHost) => Partial<SSHHost>
): SSHHost[] => hosts.filter((host) => host.id === id).map((host) => ({ ...host, ...patch(host) }));

/** The hosts of a group, moved to another one or, without a name, out of it. */
export const moveGroup = (hosts: readonly SSHHost[], from: string, to: string | undefined): SSHHost[] =>
  hosts.filter((host) => host.group === from).map((host) => ({ ...host, group: to }));

/** Hosts moved to a folder or, without a name, out of theirs. Those that are there already are left out. */
export const moveHosts = (hosts: readonly SSHHost[], ids: readonly string[], to: string | undefined): SSHHost[] =>
  hosts.filter(({ id, group }) => ids.includes(id) && (group ?? '') !== (to ?? '')).map((host) => ({ ...host, group: to }));

/** Empty fields of a form are missing in the saved host. */
const comparable = (value: unknown): string => {
  const isEmpty = !value || (Array.isArray(value) && value.length === 0);
  return isEmpty ? '' : JSON.stringify(value);
};

/**
 * The host as it is saved now with everything that was changed in the form. Fields the form does not show stay,
 * and so do those that were changed elsewhere since it was opened, e.g. a password that was saved at a login.
 */
export function applyHostEdit(saved: SSHHost, opened: SSHHost, edited: SSHHost): SSHHost {
  const fields = Object.keys({ ...opened, ...edited }) as (keyof SSHHost)[];
  const changed = fields.filter((field) => comparable(opened[field]) !== comparable(edited[field]));
  return { ...saved, ...Object.fromEntries(changed.map((field) => [field, edited[field]])) };
}
