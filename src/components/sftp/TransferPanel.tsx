import React, { memo, useState, useSyncExternalStore } from 'react';
import {
  AlertCircle,
  Ban,
  CheckCircle,
  ChevronDown,
  ChevronUp,
  CircleDashed,
  Download,
  FolderOutput,
  RotateCcw,
  Upload,
  X,
  type LucideIcon,
} from 'lucide-react';
import { formatFileSize, listPaths } from '../../utils/fileList';
import { hostName } from '../../utils/hostGroups';
import { describeSkipped } from '../../utils/transferNotice';
import {
  isUnfinished,
  orderForDisplay,
  summarize,
  type TransferJob,
  type TransferKind,
  type TransferQueue,
  type TransferSummary,
} from '../../utils/transferQueue';
import { ProductionBadge } from '../hosts/ProductionBadge';
import { IconButton } from './IconButton';
import { SYSTEM_WORDS } from '../../utils/platform';

/** Of thousands of transfers the list only shows the ones that matter now. */
const MAX_SHOWN = 100;

const numberFormat = new Intl.NumberFormat('de-DE');

const KINDS: Readonly<Record<TransferKind, { icon: LucideIcon; name: string }>> = {
  upload: { icon: Upload, name: 'Hochladen' },
  download: { icon: Download, name: 'Herunterladen' },
  prepare: { icon: FolderOutput, name: `Für den ${SYSTEM_WORDS.fileManager} bereitstellen` },
};

const STATES: Readonly<Record<Exclude<TransferJob['state'], 'running'>, { icon: LucideIcon; name: string; color: string }>> = {
  waiting: { icon: CircleDashed, name: 'Wartet', color: 'text-zinc-400' },
  done: { icon: CheckCircle, name: 'Fertig', color: 'text-emerald-400' },
  failed: { icon: AlertCircle, name: 'Fehlgeschlagen', color: 'text-red-400' },
  cancelled: { icon: Ban, name: 'Abgebrochen', color: 'text-zinc-400' },
};

const Progress: React.FC<{ job: TransferJob }> = ({ job: { name, percent, bytesPerSecond } }) => (
  <div className="shrink-0 flex items-center gap-2 text-[11px] text-zinc-300 tabular-nums">
    <div
      role="progressbar"
      aria-label={name}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      className="w-20 h-1.5 bg-zinc-800 rounded-full overflow-hidden"
    >
      <div className="bg-emerald-500 h-full transition-all duration-200" style={{ width: `${percent}%` }} />
    </div>
    <span className="w-9 text-right">{percent} %</span>
    <span className="w-20 text-right text-emerald-400">{bytesPerSecond > 0 && `${formatFileSize(bytesPerSecond)}/s`}</span>
  </div>
);

/** Where the files come from or go to, whatever the lists show by now. */
const Place: React.FC<{ job: TransferJob }> = ({ job: { target: { kind, host, folder } } }) => {
  const place = kind === 'upload' ? `nach ${folder === '.' ? '~' : folder} auf ${hostName(host)}` : `von ${hostName(host)}${folder && ` nach ${folder}`}`;
  return (
    <span className="min-w-0 flex items-center gap-1.5 text-zinc-500">
      <span className="truncate" title={place}>{place}</span>
      {host.isProduction && <ProductionBadge />}
    </span>
  );
};

const TransferRow = memo(function TransferRow({ job, queue }: { job: TransferJob; queue: TransferQueue }) {
  const { id, name, state, currentFile, skipped, target: { kind } } = job;
  const Kind = KINDS[kind].icon;
  const status = state === 'running' ? null : STATES[state];
  const note = skipped.length > 0 ? describeSkipped(skipped) : job.note;
  const noteColor = state === 'failed' ? 'text-red-400' : skipped.length > 0 ? 'text-amber-300' : 'text-zinc-400';
  return (
    <li className="px-3 py-1.5 text-xs">
      <div className="flex items-center gap-2">
        <Kind role="img" aria-label={KINDS[kind].name} className="w-3.5 h-3.5 shrink-0 text-zinc-400" />
        <span className="min-w-0 max-w-[45%] shrink-0 truncate text-zinc-200" title={listPaths(job.sourcePaths)}>{name}</span>
        <Place job={job} />
        <span className="flex-1" />
        {status ? (
          <span className={`shrink-0 flex items-center gap-1 text-[11px] ${status.color}`}>
            <status.icon aria-hidden className="w-3 h-3" />
            {status.name}
          </span>
        ) : (
          <Progress job={job} />
        )}
        {(state === 'failed' || state === 'cancelled') && (
          <IconButton icon={RotateCcw} label={`${name}: noch einmal versuchen`} onClick={() => queue.retry([id])} />
        )}
        {isUnfinished(job) ? (
          <IconButton icon={X} label={`${name}: abbrechen`} isDangerous onClick={() => queue.cancel(id)} />
        ) : (
          <IconButton icon={X} label={`${name}: aus der Liste entfernen`} onClick={() => queue.remove([id])} />
        )}
      </div>
      {note && <p className={`pl-[22px] break-words ${noteColor}`}>{note}</p>}
      {!note && currentFile && currentFile !== name && <p className="pl-[22px] truncate text-zinc-500">{currentFile}</p>}
    </li>
  );
});

function summaryText({ running, waiting, failed, incomplete, finished }: TransferSummary): string {
  const parts: string[] = [];
  if (running) parts.push(`${KINDS[running.target.kind].name}: ${running.name}`);
  if (waiting.length > 0) parts.push(`${numberFormat.format(waiting.length)} ${waiting.length === 1 ? 'wartet' : 'warten'}`);
  if (failed.length > 0) parts.push(`${numberFormat.format(failed.length)} fehlgeschlagen`);
  if (incomplete.length > 0) parts.push(`${numberFormat.format(incomplete.length)} unvollständig`);
  const done = finished.filter(({ state }) => state === 'done').length - incomplete.length;
  if (!running && waiting.length === 0) {
    if (done > 0) parts.push(`${numberFormat.format(done)} fertig`);
    if (finished.length > done + incomplete.length) parts.push(`${numberFormat.format(finished.length - done - incomplete.length)} abgebrochen`);
  }
  return parts.join(' · ');
}

const TextButton: React.FC<{ isDangerous?: boolean; onClick: () => void; children: string }> = ({ isDangerous, onClick, children }) => (
  <button
    type="button"
    onClick={onClick}
    className={`shrink-0 px-2 py-0.5 rounded border text-[11px] font-medium transition-colors ${
      isDangerous
        ? 'bg-red-500/15 hover:bg-red-500/25 text-red-300 border-red-500/30'
        : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border-zinc-700'
    }`}
  >
    {children}
  </button>
);

/** Transfers of the file manager in one line, or as a list. It opens by itself when something has gone wrong. */
export const TransferPanel: React.FC<{ queue: TransferQueue }> = ({ queue }) => {
  // The third argument is for rendering without a browser, as the tests do.
  const jobs = useSyncExternalStore(queue.subscribe, queue.getJobs, queue.getJobs);
  const [isOpen, setIsOpen] = useState(false);
  const summary = summarize(jobs);
  const { running, waiting, failed, incomplete, finished } = summary;
  const problems = failed.length + incomplete.length;
  const [formerProblems, setFormerProblems] = useState(0);
  if (problems !== formerProblems) {
    setFormerProblems(problems);
    if (problems > formerProblems) setIsOpen(true);
  }
  if (jobs.length === 0) {
    // The next transfers start with one line again.
    if (isOpen) setIsOpen(false);
    return null;
  }

  const idsOf = (selected: TransferJob[]) => selected.map(({ id }) => id);
  const shown = isOpen ? orderForDisplay(jobs).slice(0, MAX_SHOWN) : [];
  return (
    <section aria-label="Übertragungen" className="min-h-[2.4rem] flex flex-col bg-zinc-900 border border-zinc-800 rounded-xl overflow-hidden">
      <div className="shrink-0 flex items-center gap-2 px-3 py-1.5">
        <button
          type="button"
          aria-expanded={isOpen}
          aria-controls="transfer-list"
          onClick={() => setIsOpen(!isOpen)}
          title={isOpen ? 'Übertragungen einklappen' : 'Übertragungen ausklappen'}
          className="min-w-0 flex-1 flex items-center gap-2 text-left text-xs rounded"
        >
          {isOpen ? <ChevronDown aria-hidden className="w-3.5 h-3.5 shrink-0 text-zinc-400" /> : <ChevronUp aria-hidden className="w-3.5 h-3.5 shrink-0 text-zinc-400" />}
          <span className="shrink-0 font-semibold text-zinc-200">Übertragungen</span>
          <span className={`min-w-0 truncate ${failed.length > 0 ? 'text-red-400' : 'text-zinc-400'}`}>{summaryText(summary)}</span>
        </button>
        {running && !isOpen ? (
          <Progress job={running} />
        ) : (
          <>
            {failed.length > 0 && <TextButton onClick={() => queue.retry(idsOf(failed))}>Wiederholen</TextButton>}
            {finished.length > 0 && <TextButton onClick={() => queue.remove(idsOf(finished))}>Fertige entfernen</TextButton>}
            {finished.length === 0 && failed.length > 0 && <TextButton onClick={() => queue.remove(idsOf(failed))}>Liste leeren</TextButton>}
          </>
        )}
        {(running || waiting.length > 0) && <TextButton isDangerous onClick={() => queue.cancelAll()}>Alle abbrechen</TextButton>}
      </div>
      <ul id="transfer-list" hidden={!isOpen} className="min-h-0 max-h-40 overflow-y-auto border-t border-zinc-800 divide-y divide-zinc-800">
        {shown.map((job) => <TransferRow key={job.id} job={job} queue={queue} />)}
        {jobs.length > shown.length && (
          <li className="px-3 py-1.5 text-[11px] text-zinc-500">… und {numberFormat.format(jobs.length - shown.length)} weitere</li>
        )}
      </ul>
    </section>
  );
};
