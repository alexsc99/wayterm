import type { SSHHost } from '../types';

export type HostFilter = 'all' | 'production' | 'key' | 'password' | 'port22' | 'customPort';

const portOf = ({ port }: SSHHost): number => port || 22;

const FILTERS: Readonly<Record<HostFilter, (host: SSHHost) => boolean>> = {
  all: () => true,
  production: ({ isProduction }) => isProduction === true,
  key: ({ authType }) => authType === 'key',
  password: ({ authType }) => authType === 'password',
  port22: (host) => portOf(host) === 22,
  customPort: (host) => portOf(host) !== 22,
};

const LABELS: readonly { id: HostFilter; label: string; isHiddenWhenEmpty?: boolean }[] = [
  { id: 'all', label: 'Alle' },
  { id: 'production', label: 'Produktiv', isHiddenWhenEmpty: true },
  { id: 'key', label: 'Mit SSH-Key' },
  { id: 'password', label: 'Mit Passwort' },
  { id: 'port22', label: 'Port 22' },
  { id: 'customPort', label: 'Andere Ports' },
];

/** The filters to choose from, with the number of hosts each of them shows. */
export const filterChoices = (hosts: readonly SSHHost[]): { id: HostFilter; label: string; count: number }[] =>
  LABELS.map(({ id, label, isHiddenWhenEmpty }) => ({ id, label, isHiddenWhenEmpty, count: hosts.filter(FILTERS[id]).length }))
    .filter(({ isHiddenWhenEmpty, count }) => count > 0 || !isHiddenWhenEmpty)
    .map(({ id, label, count }) => ({ id, label, count }));

/**
 * Hosts that match the filter and have the searched text in their name, address, user, port or folder. `loginNames`: names
 * of the saved logins by id, where they can be searched as well.
 */
export function filterHosts(
  hosts: readonly SSHHost[], filter: HostFilter, query: string, loginNames?: ReadonlyMap<string, string>
): SSHHost[] {
  const text = query.toLowerCase().trim();
  return hosts.filter(
    (host) =>
      FILTERS[filter](host) &&
      [host.label, host.hostname, host.username, String(portOf(host)), host.group, loginNames?.get(host.loginId ?? '')]
        .some((value) => value?.toLowerCase().includes(text))
  );
}
