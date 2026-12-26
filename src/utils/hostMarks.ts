import type { SSHHost, SSHSession } from '../types';
import { hostName } from './hostGroups';

/** The host of a tab as it is saved now. A deleted one is still what it was when the tab was opened. */
export const currentHost = ({ host }: Pick<SSHSession, 'host'>, hosts: readonly SSHHost[]): SSHHost | undefined =>
  host && (hosts.find(({ id }) => id === host.id) ?? host);

/** Names of the production servers among the hosts of these tabs. */
export function productionNames(sessions: readonly Pick<SSHSession, 'host'>[], hosts: readonly SSHHost[]): string[] {
  const names = new Set<string>();
  for (const session of sessions) {
    const host = currentHost(session, hosts);
    if (host?.isProduction) names.add(hostName(host));
  }
  return Array.from(names);
}

const MAX_QUOTED_NAMES = 5;

/** For a sentence: `„web1“, „web2“ und „db1“`. Of a long list only the first ones are named. */
export function quoteNames(names: readonly string[]): string {
  const shown = names.length > MAX_QUOTED_NAMES ? names.slice(0, MAX_QUOTED_NAMES - 1) : names;
  const parts = shown.map((name) => `„${name}“`);
  if (shown.length < names.length) parts.push(`${names.length - shown.length} weitere`);
  const last = parts.pop() ?? '';
  return parts.length > 0 ? `${parts.join(', ')} und ${last}` : last;
}
