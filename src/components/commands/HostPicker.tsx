import React, { memo, useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import type { SSHHost } from '../../types';
import { filterHosts } from '../../utils/hostFilter';
import { groupHosts, type HostGroup } from '../../utils/hostGroups';
import { HostName } from './HostName';

type OnSelect = (hostIds: string[], isSelected: boolean) => void;

interface HostPickerProps {
  hosts: SSHHost[];
  selectedIds: ReadonlySet<string>;
  onSelect: OnSelect;
}

const HostRow = memo<{ host: SSHHost; isSelected: boolean; onSelect: OnSelect }>(({ host, isSelected, onSelect }) => (
  <label className="flex items-start gap-2 px-2 py-1 rounded-lg hover:bg-zinc-800/70 cursor-pointer">
    <input
      type="checkbox"
      checked={isSelected}
      onChange={(e) => onSelect([host.id], e.target.checked)}
      className="mt-0.5 shrink-0 accent-blue-500"
    />
    <span className="min-w-0 flex-1 text-xs text-zinc-200">
      <HostName host={host} />
      <span className="block truncate font-mono text-[11px] text-zinc-500">{host.username}@{host.hostname}</span>
    </span>
  </label>
));
HostRow.displayName = 'HostRow';

const GroupHeading: React.FC<{ group: HostGroup; selectedIds: ReadonlySet<string>; onSelect: OnSelect }> = ({ group, selectedIds, onSelect }) => {
  const count = group.hosts.filter(({ id }) => selectedIds.has(id)).length;
  const isComplete = count === group.hosts.length;
  return (
    <label className="sticky top-0 z-10 flex items-center gap-2 px-2 py-1 bg-zinc-900 text-[11px] font-semibold text-zinc-400 cursor-pointer">
      <input
        type="checkbox"
        checked={isComplete}
        ref={(box) => {
          if (box) box.indeterminate = count > 0 && !isComplete;
        }}
        onChange={() => onSelect(group.hosts.map(({ id }) => id), !isComplete)}
        className="shrink-0 accent-blue-500"
      />
      <span className="min-w-0 flex-1 truncate" title={group.name || undefined}>{group.name || 'Ohne Ordner'}</span>
      <span className="shrink-0 font-normal tabular-nums">{count}/{group.hosts.length}</span>
    </label>
  );
};

/** Servers to choose from. The search only narrows down what is shown, not what is chosen. */
export const HostPicker = memo<HostPickerProps>(({ hosts, selectedIds, onSelect }) => {
  const [query, setQuery] = useState('');
  const shown = useMemo(() => filterHosts(hosts, 'all', query), [hosts, query]);
  const groups = useMemo(() => groupHosts(shown), [shown]);
  const chosenCount = hosts.filter(({ id }) => selectedIds.has(id)).length;
  const hiddenCount = chosenCount - shown.filter(({ id }) => selectedIds.has(id)).length;
  const hasGroups = groups.some(({ name }) => name !== '');

  return (
    <section aria-label="Server auswählen" className="w-60 xl:w-72 shrink-0 min-h-0 flex flex-col bg-zinc-900 border-r border-zinc-800">
      <div className="shrink-0 p-3 space-y-2 border-b border-zinc-800">
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setQuery('');
            }}
            placeholder="Server suchen …"
            aria-label="Server suchen"
            spellCheck={false}
            autoComplete="off"
            className="w-full bg-zinc-950 border border-zinc-800 rounded-lg pl-8 pr-2 py-1.5 text-xs text-zinc-200 outline-none focus:border-blue-500"
          />
        </div>
        <div className="flex items-center justify-between gap-2 text-[11px] text-zinc-400">
          <span className="tabular-nums">{chosenCount} von {hosts.length} ausgewählt</span>
          <span className="shrink-0 flex items-center gap-1">
            <button
              type="button"
              onClick={() => onSelect(shown.map(({ id }) => id), true)}
              disabled={shown.length === 0}
              title={query ? 'Alle gefundenen Server auswählen' : 'Alle Server auswählen'}
              className="px-1.5 py-0.5 rounded text-blue-400 hover:bg-zinc-800 disabled:opacity-50 disabled:hover:bg-transparent"
            >
              Alle
            </button>
            <button
              type="button"
              onClick={() => onSelect(hosts.map(({ id }) => id), false)}
              disabled={chosenCount === 0}
              title="Auswahl aufheben"
              className="px-1.5 py-0.5 rounded text-blue-400 hover:bg-zinc-800 disabled:opacity-50 disabled:hover:bg-transparent"
            >
              Keine
            </button>
          </span>
        </div>
        {hiddenCount > 0 && (
          <p className="text-[11px] text-amber-400">
            {hiddenCount === 1 ? 'Ein ausgewählter Server ist' : `${hiddenCount} ausgewählte Server sind`} durch die Suche ausgeblendet.
          </p>
        )}
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto px-1 pb-2">
        {shown.length === 0 && (
          <p className="px-2 py-6 text-center text-xs text-zinc-500 break-words">
            {hosts.length === 0 ? 'Du hast noch keine Hosts gespeichert.' : `Kein Server passt zu „${query.trim()}“.`}
          </p>
        )}
        {groups.map((group) => (
          <div key={group.name} role="group" aria-label={group.name || 'Ohne Ordner'} className="pt-1">
            {hasGroups && <GroupHeading group={group} selectedIds={selectedIds} onSelect={onSelect} />}
            {group.hosts.map((host) => (
              <HostRow key={host.id} host={host} isSelected={selectedIds.has(host.id)} onSelect={onSelect} />
            ))}
          </div>
        ))}
      </div>
    </section>
  );
});
HostPicker.displayName = 'HostPicker';
