import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { WithCredentials } from '../hooks/useLoginDialogs';
import type { SSHHost } from '../types';
import { countRuns, describeCounts, executeOnHost, HostCommandRun, isFailure, type ExecuteCommand } from '../utils/hostCommandRun';
import { groupHosts } from '../utils/hostGroups';
import { CommandForm, DEFAULT_TIME_LIMIT_MS } from './commands/CommandForm';
import { HostPicker } from './commands/HostPicker';
import { ProductionConfirmModal } from './commands/ProductionConfirmModal';
import { NoResults, RunResults } from './commands/RunResults';

interface HostCommandRunnerProps {
  hosts: SSHHost[];
  isActive: boolean;
  /** Hosts to choose, from the host list (new `nonce` = new request). */
  request: { hostIds: string[]; nonce: number } | null;
  withCredentials: WithCredentials;
  onShowToast: (message: string, type?: 'success' | 'error' | 'warning' | 'info', duration?: number) => void;
}

const subscribeToNothing = (): (() => void) => () => {};

/** Outside of the component: a run keeps this function, and inside with it the run before, so that no output would ever be freed. */
const executeWith = (
  withCredentials: WithCredentials, command: string, timeoutMs: number, isOneOfMany: boolean
): ExecuteCommand => async (host, signal) => {
  if (!window.electronAPI) throw new Error('Befehle auf Servern gibt es nur in der App.');
  return executeOnHost(window.electronAPI, withCredentials, host, { command, timeoutMs, isOneOfMany }, signal);
};

/** Runs one command on several servers and shows the result of each. */
export const HostCommandRunner: React.FC<HostCommandRunnerProps> = ({ hosts, isActive, request, withCredentials, onShowToast }) => {
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set());
  const [handledRequest, setHandledRequest] = useState<number>();
  const [command, setCommand] = useState('');
  const [timeoutMs, setTimeoutMs] = useState<number>(DEFAULT_TIME_LIMIT_MS);
  const [isGrouped, setIsGrouped] = useState(false);
  /** The command is only kept in memory, because it may contain a password. */
  const [current, setCurrent] = useState<{ run: HostCommandRun; command: string } | null>(null);
  /** Waits for the answer to the question about production servers. */
  const [pending, setPending] = useState<'start' | 'retry' | null>(null);
  const run = current?.run;
  const state = useSyncExternalStore(run?.subscribe ?? subscribeToNothing, () => run?.state);
  const isRunning = state?.isRunning ?? false;

  if (request && request.nonce !== handledRequest) {
    setHandledRequest(request.nonce);
    setSelectedIds(new Set(request.hostIds));
  }

  // Nobody could see or stop it any more.
  useEffect(() => () => run?.cancel(), [run]);
  useEffect(() => run?.cancelDeleted(hosts), [run, hosts]);

  const phase = state?.isPaused ? 'paused' : isRunning ? 'running' : 'done';
  const formerPhaseRef = useRef(phase);
  useEffect(() => {
    const former = formerPhaseRef.current;
    formerPhaseRef.current = phase;
    if (isActive || !state || former === phase || former === 'done') return;
    if (phase === 'paused') onShowToast('Der Sammelbefehl wartet, weil du mehrere Anmeldungen abgebrochen hast.', 'warning', 10000);
    if (phase !== 'done') return;
    const counts = countRuns(state.runs);
    onShowToast(`Sammelbefehl fertig: ${describeCounts(counts)}.`, counts.failed > 0 ? 'warning' : 'success');
  }, [phase, isActive, state, onShowToast]);

  const select = useCallback((hostIds: string[], isSelected: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const id of hostIds) {
        if (isSelected) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }, []);

  /** In the order in which they are offered. */
  const sortedHosts = useMemo(() => groupHosts(hosts).flatMap((group) => group.hosts), [hosts]);
  const chosen = sortedHosts.filter(({ id }) => selectedIds.has(id));
  const failedIds = new Set(state?.runs.filter(isFailure).map(({ host }) => host.id));
  const failed = sortedHosts.filter(({ id }) => failedIds.has(id));

  const start = () => {
    // The state of the run itself, because a second click may come before the next rendering.
    if (run?.state.isRunning || chosen.length === 0) return;
    setCurrent({ run: new HostCommandRun(chosen, executeWith(withCredentials, command, timeoutMs, chosen.length > 1)), command });
  };

  const retry = () => {
    if (current) current.run.retryFailed(hosts, executeWith(withCredentials, current.command, timeoutMs, failed.length > 1));
  };

  const actions = {
    start: { targets: chosen, command, proceed: start },
    retry: { targets: failed, command: current?.command ?? '', proceed: retry },
  };

  const askFirst = (action: 'start' | 'retry') => {
    if (actions[action].targets.some(({ isProduction }) => isProduction)) setPending(action);
    else actions[action].proceed();
  };

  return (
    <div className="h-full flex min-h-0">
      {/* A request starts without a search, so that all of its servers are visible. */}
      <HostPicker key={handledRequest} hosts={hosts} selectedIds={selectedIds} onSelect={select} />
      <div className="flex-1 min-w-0 min-h-0 flex flex-col overflow-y-auto">
        <CommandForm
          command={command}
          onCommandChange={setCommand}
          timeoutMs={timeoutMs}
          onTimeoutChange={setTimeoutMs}
          hostCount={chosen.length}
          isRunning={isRunning}
          focusRequest={handledRequest}
          onRun={() => askFirst('start')}
        />
        {current && state ? (
          <RunResults
            key={current.run.startedAt}
            run={current.run}
            state={state}
            command={current.command}
            retryCount={failed.length}
            isGrouped={isGrouped}
            onGroupedChange={setIsGrouped}
            onRetry={() => askFirst('retry')}
            onShowToast={onShowToast}
          />
        ) : (
          <NoResults />
        )}
      </div>
      {pending && (
        <ProductionConfirmModal
          hosts={actions[pending].targets}
          command={actions[pending].command}
          onCancel={() => setPending(null)}
          onConfirm={() => {
            setPending(null);
            actions[pending].proceed();
          }}
        />
      )}
    </div>
  );
};
