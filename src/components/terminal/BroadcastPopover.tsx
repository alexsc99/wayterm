import React from 'react';
import { AlertTriangle, Radio, X } from 'lucide-react';
import type { SSHHost, SSHSession } from '../../types';
import { hostName } from '../../utils/hostGroups';
import { quoteNames } from '../../utils/hostMarks';
import { ProductionBadge } from '../hosts/ProductionBadge';

interface BroadcastPopoverProps {
  sessions: SSHSession[];
  /** Host of every SSH tab as it is saved now, by session id. */
  hostsBySession: ReadonlyMap<string, SSHHost>;
  /** Sessions whose input is mirrored to each other. */
  selectedIds: ReadonlySet<string>;
  visibleIds: readonly string[];
  onChange: (ids: Set<string>) => void;
  onClose: () => void;
}

/** Chooses the sessions that receive each other's keyboard input. */
export const BroadcastPopover: React.FC<BroadcastPopoverProps> = ({
  sessions,
  hostsBySession,
  selectedIds,
  visibleIds,
  onChange,
  onClose,
}) => {
  const toggle = (id: string) => {
    const next = new Set(selectedIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange(next);
  };
  const active = selectedIds.size > 1;
  const production = new Set(
    sessions.flatMap(({ id }) => {
      const host = selectedIds.has(id) ? hostsBySession.get(id) : undefined;
      return host?.isProduction ? [hostName(host)] : [];
    })
  );

  return (
    <div
      role="dialog"
      aria-label="Broadcast-Eingabe"
      className="absolute top-12 right-24 z-50 w-80 bg-zinc-900 border border-zinc-700/80 rounded-xl shadow-2xl p-3 text-xs text-zinc-200 space-y-2.5"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === 'Escape') onClose();
      }}
    >
      <div className="flex items-center justify-between border-b border-zinc-800 pb-2">
        <span className="flex items-center gap-1.5 font-semibold text-zinc-100">
          <Radio className="w-3.5 h-3.5 text-amber-400" />
          Broadcast-Eingabe
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label="Schließen"
          className="p-1 rounded text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 transition-colors"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
      <p className="text-[11px] leading-snug text-zinc-400">
        Tastatureingaben in einer markierten Sitzung gehen gleichzeitig an alle markierten Sitzungen. Eingaben in
        anderen Sitzungen bleiben lokal.
      </p>
      <div className="flex flex-wrap gap-1.5">
        <button
          type="button"
          onClick={() => onChange(new Set(visibleIds))}
          disabled={visibleIds.length < 2}
          className="px-2 py-1 rounded-lg border border-zinc-700 bg-zinc-950 text-zinc-300 hover:text-zinc-100 disabled:opacity-40 disabled:pointer-events-none"
        >
          Sichtbare Bereiche
        </button>
        <button
          type="button"
          onClick={() => onChange(new Set(sessions.filter((s) => s.connected).map((s) => s.id)))}
          className="px-2 py-1 rounded-lg border border-zinc-700 bg-zinc-950 text-zinc-300 hover:text-zinc-100"
        >
          Alle verbundenen
        </button>
        <button
          type="button"
          onClick={() => onChange(new Set())}
          disabled={selectedIds.size === 0}
          className="px-2 py-1 rounded-lg border border-zinc-700 bg-zinc-950 text-zinc-300 hover:text-zinc-100 disabled:opacity-40 disabled:pointer-events-none"
        >
          Aus
        </button>
      </div>
      <ul className="max-h-64 overflow-y-auto space-y-1">
        {sessions.map((session) => (
          <li key={session.id}>
            <label className="flex items-center gap-2 px-2 py-1.5 rounded-lg hover:bg-zinc-800/70 cursor-pointer">
              <input
                type="checkbox"
                checked={selectedIds.has(session.id)}
                onChange={() => toggle(session.id)}
                className="accent-amber-500"
              />
              <span className="flex-1 truncate" title={session.title}>{session.title}</span>
              {hostsBySession.get(session.id)?.isProduction && <ProductionBadge />}
              {!session.connected && <span className="text-[10px] text-red-400">getrennt</span>}
            </label>
          </li>
        ))}
      </ul>
      {production.size > 0 && (
        <p role="status" className="flex items-start gap-1.5 rounded-lg border border-red-500/30 bg-red-500/10 px-2 py-1.5 text-[11px] leading-snug text-red-300">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span className="min-w-0 break-words">
            {production.size === 1 ? 'Produktivserver' : `${production.size} Produktivserver`} in der Gruppe: {quoteNames([...production])}.
            Jede Eingabe kommt auch dort an.
          </span>
        </p>
      )}
      <p className={`text-[11px] ${active ? 'text-amber-300' : 'text-zinc-500'}`}>
        {active ? `Aktiv für ${selectedIds.size} Sitzungen` : 'Mindestens zwei Sitzungen markieren, um Broadcast zu aktivieren.'}
      </p>
    </div>
  );
};
