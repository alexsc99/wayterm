import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Gauge, RefreshCw, X } from 'lucide-react';
import type { WithCredentials } from '../../hooks/useLoginDialogs';
import { usePolling } from '../../hooks/usePolling';
import type { SSHHost } from '../../types';
import type { ServerDisk, ServerProcess, ServerStatus } from '../../types/monitor';
import { isAuthError, isLoginCancelled, isLoginRequired, LOGIN_CANCELLED } from '../../utils/credentials';
import { hostName } from '../../utils/hostGroups';
import {
  diskLevel, diskPercent, formatBytes, formatLoadAverage, formatPercent, formatTime, formatUptime, loadLevel, type LoadLevel,
} from '../../utils/monitorFormat';
import { isNobodyWatching, isServerUnavailable, serverKey } from '../../utils/serverStatus';
import { ProductionBadge } from '../hosts/ProductionBadge';
import { ContainerSection } from './ContainerSection';
import { LEVEL_TEXT } from './levels';
import { CappedList, MonitorSection, UsageBar } from './MonitorSection';

const REFRESH_MS = 5000;
const MAX_REFRESH_MS = 60_000;
const MAX_DISKS = 6;

interface ServerMonitorPanelProps {
  /** Host of the active terminal, with the secrets the user has entered there. */
  host: SSHHost;
  isVisible: boolean;
  /** Without a connection of the terminal the panel does not open a login on its own. */
  isConnected?: boolean;
  withCredentials: WithCredentials;
  /** Every new answer, with the host and the secrets that have worked. */
  onStatus?: (host: SSHHost, status: ServerStatus) => void;
  onClose: () => void;
  onShowToast?: (message: string, type?: 'success' | 'error' | 'warning' | 'info', duration?: number) => void;
}

/** Load, disks, processes and containers of a server, next to its terminal. */
export const ServerMonitorPanel: React.FC<ServerMonitorPanelProps> = (props) => <PanelOfHost key={serverKey(props.host)} {...props} />;

const PanelOfHost: React.FC<ServerMonitorPanelProps> = ({ host, isVisible, isConnected = true, withCredentials, onStatus, onClose, onShowToast }) => {
  const [status, setStatus] = useState<ServerStatus | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [isRetrying, setIsRetrying] = useState(false);
  /** With the secrets that have worked. */
  const accessRef = useRef(host);
  /** Closes a password dialog that belongs to this panel. */
  const closingRef = useRef<AbortSignal>();
  /** The next question may ask the user for a login. */
  const mayAskUserRef = useRef(isConnected);

  useEffect(() => {
    accessRef.current = host;
  }, [host]);

  useEffect(() => {
    const controller = new AbortController();
    closingRef.current = controller.signal;
    return () => controller.abort();
  }, []);

  const askQuietly = <T,>(ask: (current: SSHHost) => Promise<T>): Promise<T> => ask(accessRef.current);

  const askWithLogin = <T,>(ask: (current: SSHHost) => Promise<T>): Promise<T | null> =>
    withCredentials(accessRef.current, async (current) => {
      const answer = await ask(current);
      accessRef.current = current;
      return answer;
    }, closingRef.current);

  const refresh = usePolling<ServerStatus>({
    ask: async () => {
      const api = window.electronAPI;
      if (!api) throw new Error('Wayterm läuft nicht als App.');
      const mayAskUser = mayAskUserRef.current;
      mayAskUserRef.current = false;
      if (!mayAskUser) return askQuietly((current) => api.getServerStatus(current, { automatic: true }));
      const answer = await askWithLogin((current) => api.getServerStatus(current, { automatic: false }));
      if (!answer) throw new Error(LOGIN_CANCELLED);
      return answer;
    },
    onAnswer: (answer) => {
      setStatus(answer);
      setProblem(null);
      setIsRetrying(false);
      onStatus?.(accessRef.current, answer);
    },
    onFailure: ({ message }) => {
      if (isNobodyWatching(message)) return 'as usual';
      setProblem(message);
      setIsRetrying(false);
      return isServerUnavailable(message) || isLoginCancelled(message) ? 'stop' : 'slower';
    },
    intervalMs: REFRESH_MS,
    maxIntervalMs: MAX_REFRESH_MS,
  }, isVisible);

  // The terminal is back, so the login that was missing may exist by now.
  const wasConnectedRef = useRef(isConnected);
  useEffect(() => {
    if (isConnected && !wasConnectedRef.current) refresh();
    wasConnectedRef.current = isConnected;
  }, [isConnected, refresh]);

  const retry = () => {
    if (isRetrying) return;
    mayAskUserRef.current = true;
    setIsRetrying(true);
    refresh();
  };

  const needsLogin = problem !== null && (isLoginRequired(problem) || isAuthError(problem) || isLoginCancelled(problem));
  return (
    <aside
      data-server-monitor
      tabIndex={-1}
      aria-label={`Überblick über ${hostName(host)}`}
      className="w-80 shrink-0 min-h-0 flex flex-col border-l border-zinc-800 surface-chrome text-xs text-zinc-300 focus-visible:outline-none"
    >
      <header className="shrink-0 h-10 px-3 flex items-center gap-2 border-b border-zinc-800">
        <Gauge className="w-4 h-4 shrink-0 text-blue-400" aria-hidden />
        <h3 className="min-w-0 truncate font-semibold text-zinc-100" title={hostName(host)}>{hostName(host)}</h3>
        {host.isProduction && <ProductionBadge />}
        <button
          type="button"
          // The terminal keeps the focus.
          onMouseDown={(event) => event.preventDefault()}
          onClick={onClose}
          aria-label="Server-Überblick schließen"
          title="Schließen"
          className="ml-auto shrink-0 p-1 rounded text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 transition-colors"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto">
        {problem !== null && (
          <div role="status" className="m-3 p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/20 space-y-2 text-amber-300">
            <div className="flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 text-amber-400" aria-hidden />
              <p className="min-w-0 break-words">
                {status && `Die Werte sind von ${formatTime(status.takenAt)}. `}
                {problem}
              </p>
            </div>
            <button
              type="button"
              onClick={retry}
              aria-disabled={isRetrying}
              className="flex items-center gap-1.5 px-2 py-0.5 rounded bg-blue-600 hover:bg-blue-500 text-white transition-colors"
            >
              {isRetrying && <RefreshCw className="w-3 h-3 animate-spin" aria-hidden />}
              {needsLogin ? 'Anmelden' : 'Erneut versuchen'}
            </button>
          </div>
        )}
        {!status && problem === null && (
          <p role="status" className="p-3 flex items-center gap-2 text-zinc-400">
            <RefreshCw className="w-3.5 h-3.5 animate-spin" aria-hidden />
            Der Server wird abgefragt …
          </p>
        )}
        {status && (
          <div className={problem === null ? '' : 'opacity-60'}>
            <LoadSection status={status} />
            <MonitorSection title="Festplatten">
              {status.disks.length === 0 ? <NoInformation /> : (
                <CappedList items={status.disks} limit={MAX_DISKS} noun="Festplatten" render={(disk) => <DiskRow key={disk.mount} disk={disk} />} />
              )}
            </MonitorSection>
            <MonitorSection title="Prozesse">
              {status.processes.length === 0 ? <NoInformation /> : <ProcessTable processes={status.processes} />}
            </MonitorSection>
            <ContainerSection
              host={host}
              isActive={isVisible && problem === null}
              askQuietly={askQuietly}
              askWithLogin={askWithLogin}
              onShowToast={onShowToast}
            />
          </div>
        )}
      </div>
    </aside>
  );
};

const NoInformation: React.FC = () => <p className="text-zinc-500">Der Server gibt dazu keine Auskunft.</p>;

const LoadSection: React.FC<{ status: ServerStatus }> = ({ status }) => {
  const { user, cpuPercent, memoryPercent, memory, swap, loadAverage, cpuCount, uptimeSeconds, hostname, system, kernel } = status;
  const facts: [string, string | undefined][] = [
    ['Systemlast', loadAverage ? formatLoadAverage(loadAverage) : undefined],
    ['Läuft seit', uptimeSeconds === null ? undefined : formatUptime(uptimeSeconds)],
    ['Benutzer', user],
    ['Name', hostname],
    ['System', system],
    ['Kernel', kernel],
  ];
  return (
    <div className="p-3 space-y-3">
      <Usage label="CPU" percent={cpuPercent} level={loadLevel(cpuPercent)} detail={cpuCount === null ? '' : `${cpuCount} ${cpuCount === 1 ? 'Kern' : 'Kerne'}`} />
      <Usage
        label="Arbeitsspeicher"
        percent={memoryPercent}
        level={loadLevel(memoryPercent)}
        detail={memory ? `${formatBytes(memory.usedBytes)} von ${formatBytes(memory.totalBytes)}` : ''}
      />
      {swap && (
        <Usage
          label="Swap"
          percent={(100 * swap.usedBytes) / swap.totalBytes}
          level="normal"
          detail={`${formatBytes(swap.usedBytes)} von ${formatBytes(swap.totalBytes)}`}
        />
      )}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
        {facts.map(([name, value]) => value && (
          <React.Fragment key={name}>
            <dt className="text-zinc-500" title={name === 'Systemlast' ? 'Mittel der letzten 1, 5 und 15 Minuten' : undefined}>{name}</dt>
            <dd className="truncate text-right text-zinc-200 tabular-nums" title={value}>{value}</dd>
          </React.Fragment>
        ))}
      </dl>
    </div>
  );
};

const Usage: React.FC<{ label: string; percent: number | null; level: LoadLevel; detail: string }> = ({ label, percent, level, detail }) => (
  <div className="space-y-1">
    <div className="flex items-baseline gap-2">
      <span className="text-zinc-400">{label}</span>
      <span className="ml-auto min-w-0 truncate text-[11px] text-zinc-500 tabular-nums">{detail}</span>
      <span className={`shrink-0 w-11 text-right font-medium tabular-nums ${LEVEL_TEXT[level]}`}>{formatPercent(percent)}</span>
    </div>
    {percent !== null && <UsageBar label={label} percent={percent} level={level} />}
  </div>
);

const DiskRow: React.FC<{ disk: ServerDisk }> = ({ disk }) => {
  const percent = diskPercent(disk);
  const level = diskLevel(percent);
  return (
    <li className="space-y-1">
      <div className="flex items-baseline gap-2">
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-zinc-200" title={`${disk.mount}\n${disk.device}`}>{disk.mount}</span>
        <span className="shrink-0 text-[11px] text-zinc-500 tabular-nums">{formatBytes(disk.availableBytes)} frei von {formatBytes(disk.totalBytes)}</span>
        <span className={`shrink-0 w-10 text-right font-medium tabular-nums ${LEVEL_TEXT[level]}`}>{formatPercent(percent)}</span>
      </div>
      <UsageBar label={`Belegung von ${disk.mount}`} percent={percent} level={level} />
    </li>
  );
};

const ProcessTable: React.FC<{ processes: readonly ServerProcess[] }> = ({ processes }) => (
  <table className="w-full table-fixed text-[11px]">
    <thead className="text-left text-zinc-500">
      <tr>
        <th className="font-normal">Name</th>
        <th className="w-20 font-normal">Benutzer</th>
        <th className="w-12 text-right font-normal" title="100 % sind ein ganzer Kern">CPU</th>
        <th className="w-12 text-right font-normal">RAM</th>
      </tr>
    </thead>
    <tbody>
      {processes.map(({ pid, user, cpuPercent, memoryPercent, command }) => (
        <tr key={pid}>
          <td className="truncate pr-2 text-zinc-200" title={`${command} (PID ${pid})`}>{command}</td>
          <td className="truncate pr-2 text-zinc-400" title={user}>{user}</td>
          <td className="text-right text-zinc-300 tabular-nums">{formatPercent(cpuPercent)}</td>
          <td className="text-right text-zinc-300 tabular-nums">{formatPercent(memoryPercent)}</td>
        </tr>
      ))}
    </tbody>
  </table>
);
