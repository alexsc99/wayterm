import React from 'react';
import { Terminal } from 'lucide-react';
import type { SSHHost } from '../../types';
import type { ServerStatus } from '../../types/monitor';
import type { ServerReport, ServerState } from '../../utils/dashboard';
import { HOST_COLOR_CLASSES, hostName } from '../../utils/hostGroups';
import { diskLevel, diskPercent, formatPercent, formatUptime, fullestDisk, loadLevel, type LoadLevel } from '../../utils/monitorFormat';
import { ProductionBadge } from '../hosts/ProductionBadge';
import { LEVEL_TEXT } from '../monitor/levels';
import { UsageBar } from '../monitor/MonitorSection';

const STATES: Readonly<Record<ServerState, { label: string; dot: string; text: string }>> = {
  unknown: { label: 'Wird geprüft', dot: 'bg-zinc-500', text: 'text-zinc-400' },
  reachable: { label: 'Erreichbar', dot: 'bg-emerald-500', text: 'text-emerald-300' },
  unreachable: { label: 'Nicht erreichbar', dot: 'bg-red-500', text: 'text-red-300' },
  login: { label: 'Anmeldung nötig', dot: 'bg-amber-500', text: 'text-amber-300' },
  key: { label: 'Host-Schlüssel geändert', dot: 'bg-red-500', text: 'text-red-300' },
};

const hintOf = ({ state, refusedLoginId }: ServerReport): string | undefined => {
  if (refusedLoginId !== undefined) return 'Klicke, um es zu ändern.';
  if (state === 'login') return 'Klicke, um dich anzumelden.';
  return state === 'key' ? 'Klicke, um ihn zu prüfen.' : undefined;
};

interface ServerCardProps {
  host: SSHHost;
  report: ServerReport;
  /** Its details are shown next to the cards. */
  isOpen: boolean;
  /** Shows the details or, for a refused login, that. */
  onOpen: () => void;
  onConnectTerminal: () => void;
}

/** How one server is doing. */
export const ServerCard: React.FC<ServerCardProps> = ({ host, report, isOpen, onOpen, onConnectTerminal }) => {
  const name = hostName(host);
  const { label, dot, text } = STATES[report.state];
  return (
    <li
      className={`relative border rounded-xl p-4 space-y-3 transition-colors ${
        isOpen ? 'bg-blue-500/10 border-blue-500' : 'bg-zinc-900/70 hover:bg-zinc-900/90 border-zinc-800/80 hover:border-zinc-700'
      }`}
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            {/* The whole card is its target. */}
            <button
              type="button"
              onClick={onOpen}
              aria-expanded={report.refusedLoginId === undefined ? isOpen : undefined}
              aria-haspopup={report.refusedLoginId === undefined ? undefined : 'dialog'}
              title={`${host.username}@${host.hostname}:${host.port || 22}`}
              className="min-w-0 truncate text-left font-semibold text-sm text-zinc-100 cursor-pointer after:absolute after:inset-0 after:rounded-xl focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-blue-500"
            >
              {name}
            </button>
            {host.isProduction && <ProductionBadge />}
          </div>
          <div className={`mt-0.5 flex items-center gap-1.5 text-xs ${text}`}>
            <span aria-hidden="true" className={`w-2 h-2 rounded-full shrink-0 ${dot}`} />
            {label}
          </div>
        </div>
        <button
          type="button"
          onClick={onConnectTerminal}
          aria-label={`Terminal zu ${name} öffnen`}
          title="Terminal öffnen"
          className="relative shrink-0 p-1.5 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition-colors cursor-pointer"
        >
          <Terminal className="w-4 h-4" />
        </button>
      </div>
      {/* As high as the values, so that the cards of a row match. */}
      <div className="min-h-[3.25rem]">
        {report.status ? <Values status={report.status} /> : (
          <p className="text-xs text-zinc-400 break-words line-clamp-3" title={report.problem}>
            {report.problem ? [report.problem, hintOf(report)].filter(Boolean).join(' ') : 'Werte werden geladen …'}
          </p>
        )}
      </div>
      {/* Last, because the space between the parts counts from the first one. */}
      {host.color && (
        <span aria-hidden="true" className={`absolute left-0 inset-y-3 w-1 rounded-r-full ${HOST_COLOR_CLASSES[host.color].dot}`} />
      )}
    </li>
  );
};

const Values: React.FC<{ status: ServerStatus }> = ({ status: { cpuPercent, memoryPercent, disks, uptimeSeconds } }) => {
  const disk = fullestDisk(disks);
  const used = disk ? diskPercent(disk) : null;
  return (
    <>
      <div className="grid grid-cols-3 gap-3">
        <Value label="CPU" percent={cpuPercent} level={loadLevel(cpuPercent)} />
        <Value label="RAM" percent={memoryPercent} level={loadLevel(memoryPercent)} />
        {/* The name only matters if it is not the disk everybody expects. */}
        <Value label={!disk || disk.mount === '/' ? 'Platte' : disk.mount} percent={used} level={diskLevel(used ?? 0)} />
      </div>
      <p className="mt-2.5 text-[11px] text-zinc-500">
        {uptimeSeconds === null ? 'Laufzeit unbekannt' : `Laufzeit ${formatUptime(uptimeSeconds)}`}
      </p>
    </>
  );
};

const Value: React.FC<{ label: string; percent: number | null; level: LoadLevel }> = ({ label, percent, level }) => (
  <div className="min-w-0 space-y-1">
    <div className="flex items-baseline gap-1 text-xs">
      <span className="min-w-0 flex-1 truncate text-zinc-500" title={label}>{label}</span>
      <span className={`shrink-0 font-medium tabular-nums ${LEVEL_TEXT[level]}`}>{formatPercent(percent)}</span>
    </div>
    <UsageBar label={label} percent={percent ?? 0} level={level} />
  </div>
);
