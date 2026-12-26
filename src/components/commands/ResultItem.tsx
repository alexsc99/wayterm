import React, { Fragment, memo, useId } from 'react';
import {
  Ban, CheckCircle2, ChevronRight, Clock, Copy, Loader2, Timer, Unplug, X, XCircle, type LucideIcon,
} from 'lucide-react';
import { splitServerText } from '../../utils/credentials';
import {
  describeDuration, describeStatus, explainStatus, isOpen, TRUNCATED_NOTE, type CommandOutput, type HostRun, type ResultRow,
} from '../../utils/hostCommandRun';
import { hostName } from '../../utils/hostGroups';
import { ProductionBadge } from '../hosts/ProductionBadge';
import { ServerText } from '../LoginDialogFrame';
import { HostName } from './HostName';
import { OutputText } from './OutputText';

const LOOKS: Readonly<Record<HostRun['phase'], { icon: LucideIcon; color: string }>> = {
  waiting: { icon: Clock, color: 'text-zinc-500' },
  running: { icon: Loader2, color: 'text-blue-400' },
  ok: { icon: CheckCircle2, color: 'text-emerald-400' },
  failed: { icon: XCircle, color: 'text-red-400' },
  timeout: { icon: Timer, color: 'text-amber-400' },
  unreachable: { icon: Unplug, color: 'text-red-400' },
  cancelled: { icon: Ban, color: 'text-zinc-400' },
};

/** More would not fit into the row of a group anyway; all of them are there when it is open. */
const MAX_NAMES = 8;

interface ResultItemProps {
  row: ResultRow;
  isExpanded: boolean;
  onToggle: (key: string, isExpanded: boolean) => void;
  onCancel: (hostId: string) => void;
  onCopy: (output: CommandOutput) => void;
}

const Details: React.FC<{ row: ResultRow }> = ({ row: { runs } }) => {
  const [run] = runs;
  const explanation = explainStatus(run);
  const reason = run.phase === 'unreachable' ? splitServerText(run.reason) : undefined;
  const output = 'output' in run ? run.output : undefined;
  return (
    <>
      {runs.length > 1 && (
        <ul aria-label="Server mit dieser Ausgabe" className="max-h-24 overflow-y-auto flex flex-wrap gap-x-3 gap-y-1 text-xs text-zinc-200">
          {runs.map(({ host }) => <li key={host.id} className="min-w-0 max-w-full"><HostName host={host} /></li>)}
        </ul>
      )}
      {reason && <p className="text-xs text-red-300 break-words select-text">{reason.message}</p>}
      {reason?.serverText && <ServerText text={reason.serverText} />}
      {explanation && <p className="text-xs text-zinc-400">{explanation}</p>}
      {output?.stdout && <OutputText text={output.stdout} isError={false} />}
      {output?.stderr && <OutputText text={output.stderr} isError />}
      {output && !output.stdout && !output.stderr && <p className="text-xs text-zinc-500">Keine Ausgabe.</p>}
      {output?.isTruncated && <p className="text-xs text-amber-400">{TRUNCATED_NOTE}</p>}
    </>
  );
};

/** Result of one server, or of several with the same one. */
export const ResultItem = memo<ResultItemProps>(({ row, isExpanded, onToggle, onCancel, onCopy }) => {
  const detailsId = useId();
  const { key, runs } = row;
  const [run] = runs;
  const { icon: Icon, color } = LOOKS[run.phase];
  const isPending = isOpen(run);
  const output = 'output' in run ? run.output : undefined;
  const preview = run.phase === 'unreachable' ? run.reason : output?.preview;
  const name = runs.length === 1 ? hostName(run.host) : `${runs.length} Servern`;

  return (
    <li>
      <div className="flex items-center gap-1 pr-2 hover:bg-zinc-900/70">
        <button
          type="button"
          onClick={() => onToggle(key, !isExpanded)}
          disabled={isPending}
          aria-expanded={isPending ? undefined : isExpanded}
          aria-controls={isExpanded ? detailsId : undefined}
          className="flex-1 min-w-0 flex items-center gap-2 pl-2 pr-1 py-1.5 text-left text-xs"
        >
          <ChevronRight className={`w-3.5 h-3.5 shrink-0 text-zinc-500 transition-transform ${isExpanded ? 'rotate-90' : ''} ${isPending ? 'invisible' : ''}`} />
          <Icon className={`w-4 h-4 shrink-0 ${color} ${run.phase === 'running' ? 'animate-spin' : ''}`} />
          {runs.length === 1 ? (
            <span className="min-w-0 max-w-[45%] shrink-0 font-medium text-zinc-100"><HostName host={run.host} /></span>
          ) : (
            <span className="min-w-0 max-w-[60%] shrink-0 flex items-center gap-2">
              <span className="shrink-0 font-medium text-zinc-100">Gleich auf {name}</span>
              <span className="min-w-0 truncate text-zinc-400">
                {runs.slice(0, MAX_NAMES).map(({ host }, index) => (
                  <Fragment key={host.id}>
                    {index > 0 && ', '}
                    {hostName(host)}
                    {host.isProduction && <> <ProductionBadge /></>}
                  </Fragment>
                ))}
                {runs.length > MAX_NAMES && ' …'}
              </span>
            </span>
          )}
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-zinc-500">{preview}</span>
          <span className={`shrink-0 text-[11px] ${color}`}>{describeStatus(run)}</span>
          {runs.length === 1 && 'durationMs' in run && (
            <span className="shrink-0 text-[11px] text-zinc-500 tabular-nums">{describeDuration(run.durationMs)}</span>
          )}
        </button>
        {isPending && (
          <button
            type="button"
            onClick={() => onCancel(run.host.id)}
            aria-label={`${name}: abbrechen`}
            title="Abbrechen"
            className="shrink-0 p-1 rounded text-zinc-400 hover:text-red-400 hover:bg-red-500/10"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
        {output && (output.stdout || output.stderr) && (
          <button
            type="button"
            onClick={() => onCopy(output)}
            aria-label={runs.length === 1 ? `${name}: Ausgabe kopieren` : `Ausgabe von ${name} kopieren`}
            title="Ausgabe kopieren"
            className="shrink-0 p-1 rounded text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800"
          >
            <Copy className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
      {isExpanded && !isPending && <div id={detailsId} className="pl-8 pr-3 pb-3 pt-1 space-y-2"><Details row={row} /></div>}
    </li>
  );
}, (before, after) =>
  // The rows are made anew with every change, but most of them show the same servers with the same results.
  before.isExpanded === after.isExpanded && before.onToggle === after.onToggle && before.onCancel === after.onCancel && before.onCopy === after.onCopy &&
  before.row.key === after.row.key && before.row.runs.length === after.row.runs.length && before.row.runs.every((run, index) => run === after.row.runs[index]));
ResultItem.displayName = 'ResultItem';
