import type { SSHConfigHost, SSHHost } from '../types';

/**
 * Entries of ~/.ssh/config that are not saved yet, jump hosts before the hosts that use them.
 * An entry counts as saved if a host has the same name or makes the same connection. References to
 * jump hosts point to the saved host in that case.
 */
export function selectNewHosts(entries: SSHConfigHost[], savedHosts: SSHHost[]): SSHConfigHost[] {
  const selected: SSHConfigHost[] = [];
  /** Entry id → id of the host that stands for it after the import. */
  const finalIds = new Map<string, string>();

  const select = ({ host, unsupportedProxy }: SSHConfigHost): string => {
    const done = finalIds.get(host.id);
    if (done) return done;
    finalIds.set(host.id, host.id);
    const jump = entries.find((entry) => entry.host.id === host.jumpHostId);
    const jumpHostId = jump && select(jump);
    const same = [...savedHosts, ...selected.map((entry) => entry.host)].find(
      (other) =>
        other.label === host.label ||
        (other.hostname === host.hostname &&
          other.port === host.port &&
          other.username === host.username &&
          other.jumpHostId === jumpHostId &&
          other.proxyCommand === host.proxyCommand)
    );
    if (same) finalIds.set(host.id, same.id);
    else selected.push({ host: { ...host, jumpHostId }, unsupportedProxy });
    return same?.id ?? host.id;
  };

  entries.forEach(select);
  return selected;
}

/** Saved hosts that an earlier version imported without their ProxyCommand, completed by it. */
export function completeProxyCommands(entries: SSHConfigHost[], savedHosts: SSHHost[]): SSHHost[] {
  return entries.flatMap(({ host: { label, hostname, proxyCommand } }) => {
    const saved = savedHosts.find((host) => host.label === label && host.hostname === hostname);
    return proxyCommand && saved && !saved.proxyCommand && !saved.jumpHostId ? [{ ...saved, proxyCommand }] : [];
  });
}

/** Result of the import for the user; names the hosts whose proxy setting could not be taken over. */
export function describeImport(imported: SSHConfigHost[], completed: SSHHost[] = []): string {
  const completion = completed.length > 0 ? `Proxy-Befehl ergänzt bei: ${completed.map((host) => host.label).join(', ')}.` : '';
  if (imported.length === 0) return completion || 'Alle Hosts aus ~/.ssh/config sind bereits vorhanden.';
  const count = imported.length === 1 ? '1 neuer Host' : `${imported.length} neue Hosts`;
  const summary = [`${count} aus ~/.ssh/config importiert.`, completion].filter(Boolean).join(' ');
  const withoutProxy = imported.filter((entry) => entry.unsupportedProxy);
  if (withoutProxy.length === 0) return summary;
  return [
    summary,
    '',
    'Diese Proxy-Einstellungen unterstützt Wayterm nicht. Die Hosts wurden ohne sie angelegt:',
    ...withoutProxy.map((entry) => `• ${entry.host.label}: ${entry.unsupportedProxy}`),
    '',
    'Trage bei Bedarf einen Jump-Host oder einen Proxy-Befehl ein.',
  ].join('\n');
}
