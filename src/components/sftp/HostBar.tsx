import React from 'react';
import { FolderGit2 } from 'lucide-react';
import type { SSHHost } from '../../types';
import { groupHosts, hostName } from '../../utils/hostGroups';
import { ProductionBadge } from '../hosts/ProductionBadge';

interface HostBarProps {
  hosts: SSHHost[];
  selectedHost: SSHHost | null;
  onSelectHost: (host: SSHHost) => void;
}

/** Choice of the server whose files are shown. */
export const HostBar: React.FC<HostBarProps> = ({ hosts, selectedHost, onSelectHost }) => {
  const groups = groupHosts(hosts);
  const options = (members: SSHHost[]) =>
    members.map((host) => (
      <option key={host.id} value={host.id}>
        {hostName(host)} ({host.username}@{host.hostname})
      </option>
    ));
  return (
    <div className="shrink-0 flex items-center gap-3 bg-zinc-900 border border-zinc-800 rounded-xl px-4 py-2">
      <FolderGit2 aria-hidden className="w-5 h-5 shrink-0 text-emerald-400" />
      <label htmlFor="sftp-host" className="shrink-0 text-xs font-semibold text-zinc-200">Server</label>
      <select
        id="sftp-host"
        value={selectedHost?.id ?? ''}
        onChange={(event) => {
          const host = hosts.find(({ id }) => id === event.target.value);
          if (host) onSelectHost(host);
        }}
        className="min-w-0 max-w-md bg-zinc-950 border border-zinc-700 text-xs text-zinc-200 rounded-lg px-2.5 py-1.5 focus:outline-none focus:border-emerald-500"
      >
        <option value="" disabled>Server auswählen</option>
        {groups.map(({ name, hosts: members }) =>
          groups.length === 1 && !name ? options(members) : <optgroup key={name} label={name || 'Ohne Ordner'}>{options(members)}</optgroup>
        )}
      </select>
      {selectedHost?.isProduction && <ProductionBadge />}
    </div>
  );
};
