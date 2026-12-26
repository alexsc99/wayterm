import React, { useId, useState } from 'react';
import type { LoadLevel } from '../../utils/monitorFormat';
import { LEVEL_BAR } from './levels';

/** Part of the server overview with a heading. */
export const MonitorSection: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="px-3 py-3 border-t border-zinc-800 space-y-2">
      <h4 id={headingId} className="text-[11px] font-semibold uppercase tracking-wide text-zinc-500">{title}</h4>
      {children}
    </section>
  );
};

export const UsageBar: React.FC<{ label: string; percent: number; level: LoadLevel }> = ({ label, percent, level }) => (
  <div
    role="meter"
    aria-label={label}
    aria-valuemin={0}
    aria-valuemax={100}
    aria-valuenow={Math.round(percent)}
    className="h-1.5 rounded-full bg-zinc-800 overflow-hidden"
  >
    <div className={`h-full rounded-full ${LEVEL_BAR[level]}`} style={{ width: `${percent}%` }} />
  </div>
);

interface CappedListProps<T> {
  items: readonly T[];
  limit: number;
  /** What the items are, e.g. `Container`. */
  noun: string;
  render: (item: T) => React.ReactNode;
}

/** The first items, and all of them on request. `render` returns the `<li>`. */
export function CappedList<T>({ items, limit, noun, render }: CappedListProps<T>): React.ReactElement {
  const [isComplete, setIsComplete] = useState(false);
  return (
    <>
      <ul className="space-y-2.5">{(isComplete ? items : items.slice(0, limit)).map(render)}</ul>
      {items.length > limit && (
        <button type="button" onClick={() => setIsComplete((prev) => !prev)} className="text-[11px] text-blue-400 hover:text-blue-300 transition-colors">
          {isComplete ? 'Weniger anzeigen' : `Alle ${items.length} ${noun} anzeigen`}
        </button>
      )}
    </>
  );
}
