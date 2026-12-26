import React, { useRef, useState } from 'react';
import { FileText, Play, RotateCw, Square, type LucideIcon } from 'lucide-react';
import { usePolling } from '../../hooks/usePolling';
import type { SSHHost } from '../../types';
import type { ContainerAction, ContainerList, ServerContainer } from '../../types/monitor';
import { hostName } from '../../utils/hostGroups';
import { ENGINE_NAMES, isNobodyWatching } from '../../utils/serverStatus';
import { ContainerConfirmDialog } from './ContainerConfirmDialog';
import { ContainerLogsDialog } from './ContainerLogsDialog';
import { CappedList, MonitorSection } from './MonitorSection';

const REFRESH_MS = 5000;
const MAX_REFRESH_MS = 60_000;
const MAX_ROWS = 12;
const LOG_LINES = 500;

const RUNNING_WORDS: Readonly<Record<ContainerAction, string>> = { start: 'startet …', stop: 'stoppt …', restart: 'startet neu …' };
const DONE_WORDS: Readonly<Record<ContainerAction, string>> = { start: 'gestartet', stop: 'gestoppt', restart: 'neu gestartet' };

interface ContainerSectionProps {
  host: SSHHost;
  /** The server answers, and somebody looks at it. */
  isActive: boolean;
  /** For questions that the app asks on its own. */
  askQuietly: <T>(ask: (host: SSHHost) => Promise<T>) => Promise<T>;
  /** For what the user wants, with a login if it takes one. Null if they have cancelled it. */
  askWithLogin: <T>(ask: (host: SSHHost) => Promise<T>) => Promise<T | null>;
  onShowToast?: (message: string, type?: 'success' | 'error' | 'warning' | 'info', duration?: number) => void;
}

/** Containers of a server with their controls. */
export const ContainerSection: React.FC<ContainerSectionProps> = ({ host, isActive, askQuietly, askWithLogin, onShowToast }) => {
  const [list, setList] = useState<ContainerList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<ReadonlyMap<string, ContainerAction>>(new Map());
  /** Actions that are over, but whose result is not in the list yet. */
  const finishedRef = useRef(new Set<string>());
  const [question, setQuestion] = useState<{ container: ServerContainer; action: 'stop' | 'restart' } | null>(null);
  const [logsOf, setLogsOf] = useState<ServerContainer | null>(null);

  const release = (ids: ReadonlySet<string>) => {
    if (ids.size === 0) return;
    for (const id of ids) finishedRef.current.delete(id);
    setBusy((prev) => new Map([...prev].filter(([id]) => !ids.has(id))));
  };

  const refresh = usePolling<{ list: ContainerList; finished: ReadonlySet<string> }>({
    ask: async () => {
      // A question that was asked before the end of an action may still get the former state.
      const finished = new Set(finishedRef.current);
      return { list: await askQuietly((current) => window.electronAPI!.listContainers(current, { automatic: true })), finished };
    },
    onAnswer: ({ list: next, finished }) => {
      setList(next);
      setError(null);
      release(finished);
      // Nothing gets installed on its own, but an engine that does not run at the moment may start again.
      return next.engine === null ? 'stop' : undefined;
    },
    onFailure: ({ message }) => {
      if (isNobodyWatching(message)) return 'as usual';
      setError(message);
      release(new Set(finishedRef.current));
      return 'slower';
    },
    intervalMs: REFRESH_MS,
    maxIntervalMs: MAX_REFRESH_MS,
  }, isActive);

  const run = async (container: ServerContainer, action: ContainerAction) => {
    const engine = list?.engine;
    if (!engine || busy.has(container.id)) return;
    setQuestion(null);
    setBusy((prev) => new Map(prev).set(container.id, action));
    const subject = `Container „${container.name}“ auf „${hostName(host)}“`;
    try {
      const isDone = await askWithLogin(async (current) => {
        await window.electronAPI!.runContainerAction(current, engine, container.id, action);
        return true;
      });
      if (isDone) onShowToast?.(`${subject} ${DONE_WORDS[action]}.`, 'success');
    } catch (reason) {
      onShowToast?.(`${subject}: ${reason instanceof Error ? reason.message : String(reason)}`, 'error', 10000);
    } finally {
      finishedRef.current.add(container.id);
      refresh();
    }
  };

  const engine = list?.engine;
  const note = error ?? list?.problem;
  return (
    <MonitorSection title={engine ? `Container (${ENGINE_NAMES[engine]})` : 'Container'}>
      {!list && !error && <p className="text-zinc-500">Werden gesucht …</p>}
      {note && <p role="status" className="text-amber-300 break-words">{list && error ? `Die Liste ist nicht mehr aktuell: ${note}` : note}</p>}
      {list && !engine && <p className="text-zinc-500">Weder Docker noch Podman gefunden.</p>}
      {(note || (list && !engine)) && (
        <button type="button" onClick={refresh} className="px-2 py-0.5 rounded border border-zinc-700 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 transition-colors">
          Erneut versuchen
        </button>
      )}
      {engine && !list.problem && list.containers.length === 0 && <p className="text-zinc-500">Es gibt keine Container.</p>}
      {list && list.containers.length > 0 && (
        <CappedList
          items={list.containers}
          limit={MAX_ROWS}
          noun="Container"
          render={(container) => (
            <ContainerRow
              key={container.id}
              container={container}
              busyWith={busy.get(container.id)}
              onStart={() => void run(container, 'start')}
              onStop={() => setQuestion({ container, action: 'stop' })}
              onRestart={() => setQuestion({ container, action: 'restart' })}
              onShowLogs={() => setLogsOf(container)}
            />
          )}
        />
      )}
      {question && (
        <ContainerConfirmDialog
          host={host}
          container={question.container}
          action={question.action}
          onCancel={() => setQuestion(null)}
          onConfirm={() => void run(question.container, question.action)}
        />
      )}
      {logsOf && engine && (
        <ContainerLogsDialog
          host={host}
          container={logsOf}
          lineCount={LOG_LINES}
          loadLogs={() => askWithLogin((current) => window.electronAPI!.getContainerLogs(current, engine, logsOf.id, LOG_LINES))}
          onClose={() => setLogsOf(null)}
        />
      )}
    </MonitorSection>
  );
};

/** Colour of the state in the words of the engine. */
function dotColor({ isRunning, status }: ServerContainer): string {
  if (!isRunning) return 'bg-zinc-600';
  return /^Up\b/.test(status) && !/unhealthy|paused/i.test(status) ? 'bg-emerald-500' : 'bg-amber-400';
}

interface ContainerRowProps {
  container: ServerContainer;
  busyWith?: ContainerAction;
  onStart: () => void;
  onStop: () => void;
  onRestart: () => void;
  onShowLogs: () => void;
}

const ContainerRow: React.FC<ContainerRowProps> = ({ container, busyWith, onStart, onStop, onRestart, onShowLogs }) => {
  const { name, image, isRunning, status, ports } = container;
  return (
    <li className="space-y-0.5">
      <div className="flex items-center gap-1.5 h-5">
        <span className={`w-2 h-2 rounded-full shrink-0 ${dotColor(container)}`} aria-hidden />
        <span className="min-w-0 flex-1 truncate font-medium text-zinc-200" title={name}>{name}</span>
        {busyWith ? (
          <span role="status" className="shrink-0 text-[11px] text-amber-300">{RUNNING_WORDS[busyWith]}</span>
        ) : isRunning ? (
          <>
            <RowButton icon={RotateCw} label={`${name} neu starten`} onClick={onRestart} />
            <RowButton icon={Square} label={`${name} stoppen`} onClick={onStop} />
          </>
        ) : (
          <RowButton icon={Play} label={`${name} starten`} onClick={onStart} />
        )}
        <RowButton icon={FileText} label={`Logs von ${name}`} onClick={onShowLogs} />
      </div>
      <p className="pl-3.5 truncate text-[11px] text-zinc-400" title={status}>{status}</p>
      <p className="pl-3.5 truncate font-mono text-[10px] text-zinc-500" title={[image, ports].filter(Boolean).join('\n')}>{[image, ports].filter(Boolean).join(' · ')}</p>
    </li>
  );
};

const RowButton: React.FC<{ icon: LucideIcon; label: string; onClick: () => void }> = ({ icon: Icon, label, onClick }) => (
  <button
    type="button"
    onClick={onClick}
    aria-label={label}
    title={label}
    className="shrink-0 p-1 rounded text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 transition-colors"
  >
    <Icon className="w-3 h-3" />
  </button>
);
