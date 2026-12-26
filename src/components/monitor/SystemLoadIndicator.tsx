import React, { useEffect, useRef, useState } from 'react';
import { Laptop, Server } from 'lucide-react';
import { usePolling } from '../../hooks/usePolling';
import type { SSHHost, SSHSession } from '../../types';
import type { SystemLoad } from '../../types/monitor';
import { hostName } from '../../utils/hostGroups';
import { describeLoad, formatPercent, loadLevel } from '../../utils/monitorFormat';
import { isNobodyWatching, isServerUnavailable } from '../../utils/serverStatus';
import { loadTerminalSettings } from '../../utils/terminalSettings';
import { LEVEL_TEXT } from './levels';
import { SYSTEM_WORDS } from '../../utils/platform';

const REFRESH_MS = 5000;
const MAX_REFRESH_MS = 60_000;

interface SystemLoadIndicatorProps {
  /** Tab on the screen: the values are those of its server. Without one, or if it is not an SSH tab, those of this Mac. */
  session: SSHSession | null;
  /** Opens or closes the overview of the server; undefined where there is none. */
  onToggleMonitor?: () => void;
}

/** Why a server is not asked any more, by session. It counts for the connection that existed at that time. */
type Refusals = Map<string, { host: SSHHost; message: string }>;

/** CPU, memory and user in the status bar. */
export const SystemLoadIndicator: React.FC<SystemLoadIndicatorProps> = ({ session, onToggleMonitor }) => {
  const refusalsRef = useRef<Refusals>(new Map());
  const isOnServer = session?.type === 'ssh' && session.connected && session.host !== undefined;

  useEffect(() => {
    if (session && !session.connected) refusalsRef.current.delete(session.id);
  }, [session]);

  // Every source has a display of its own, so values of a former tab cannot appear in another one.
  return isOnServer ? (
    <LoadDisplay key={session.id} sessionId={session.id} server={session.host} refusals={refusalsRef} onToggleMonitor={onToggleMonitor} />
  ) : (
    <LoadDisplay key="local" refusals={refusalsRef} onToggleMonitor={onToggleMonitor} />
  );
};

interface LoadDisplayProps {
  sessionId?: string;
  /** Without it the values are those of this Mac. */
  server?: SSHHost;
  refusals: React.RefObject<Refusals>;
  onToggleMonitor?: () => void;
}

interface Shown {
  /** The user does not want servers to be asked. */
  isServerIgnored: boolean;
  load: SystemLoad | null;
  /** Why there are no values. */
  problem?: string;
  /** There will be none until the session connects again. */
  isGivenUp?: boolean;
}

const LoadDisplay: React.FC<LoadDisplayProps> = ({ sessionId = '', server, refusals, onToggleMonitor }) => {
  // Read every time, because the setting can change at any moment.
  const readIsServerIgnored = () => server !== undefined && !loadTerminalSettings().showServerLoad;
  const [shown, setShown] = useState<Shown>(() => ({ isServerIgnored: readIsServerIgnored(), load: null }));

  usePolling<Shown>({
    ask: async () => {
      const api = window.electronAPI;
      if (!api) throw new Error('Wayterm läuft nicht als App.');
      const isServerIgnored = readIsServerIgnored();
      if (!server || isServerIgnored) return { isServerIgnored, load: await api.getLocalLoad() };
      const refusal = refusals.current?.get(sessionId);
      if (refusal?.host === server) throw new Error(refusal.message);
      return { isServerIgnored: false, load: await api.getServerLoad(server) };
    },
    onAnswer: setShown,
    onFailure: ({ message }) => {
      if (isNobodyWatching(message)) return 'as usual';
      const isGivenUp = server !== undefined && isServerUnavailable(message);
      if (isGivenUp) refusals.current?.set(sessionId, { host: server, message });
      setShown({ isServerIgnored: readIsServerIgnored(), load: null, problem: message, isGivenUp });
      // The server is not asked again (`refusals`), but the setting may change.
      return isGivenUp ? 'as usual' : 'slower';
    },
    intervalMs: REFRESH_MS,
    maxIntervalMs: MAX_REFRESH_MS,
  }, true);

  const { load, isServerIgnored, problem, isGivenUp } = shown;
  const isLocal = !server || isServerIgnored;
  const Icon = isLocal ? Laptop : Server;
  const user = load?.user ?? (isLocal ? '' : server.username);
  const name = isLocal ? SYSTEM_WORDS.ofThisComputer : `von ${hostName(server)}`;
  const title = [
    problem ? `Auslastung ${name} unbekannt: ${problem}` : `Auslastung ${name}`,
    isServerIgnored && 'Die Anzeige für Server ist in den Terminal-Einstellungen ausgeschaltet.',
    onToggleMonitor && 'Klicken öffnet oder schließt den Server-Überblick.',
  ].filter(Boolean).join('\n');

  const content = (
    <>
      <Icon className="w-3 h-3 shrink-0" aria-hidden />
      {!isGivenUp && (
        <>
          <LoadValue label="CPU" percent={load?.cpuPercent ?? null} />
          <span className="text-zinc-600">·</span>
          <LoadValue label="RAM" percent={load?.memoryPercent ?? null} />
          {user && <span className="text-zinc-600">·</span>}
        </>
      )}
      {user && <span className="max-w-[16ch] truncate text-zinc-300">{user}</span>}
    </>
  );

  if (!onToggleMonitor) {
    return (
      <div role="group" aria-label={`Auslastung ${name}`} title={title} className="flex items-center gap-1.5 text-zinc-400">
        {content}
      </div>
    );
  }
  return (
    <button
      type="button"
      // The terminal keeps the focus.
      onMouseDown={(event) => event.preventDefault()}
      onClick={onToggleMonitor}
      title={title}
      aria-label={`${load ? describeLoad(load) : `Benutzer ${user}`}. ${title}`}
      className="flex items-center gap-1.5 px-1.5 rounded text-zinc-400 hover:bg-zinc-800 transition-colors"
    >
      {content}
    </button>
  );
};

/** As wide as the longest value, so that nothing next to it moves. */
const LoadValue: React.FC<{ label: string; percent: number | null }> = ({ label, percent }) => (
  <span className="whitespace-nowrap">
    {label}
    <span className={`inline-block w-[6ch] text-right tabular-nums ${LEVEL_TEXT[loadLevel(percent)]}`}>{formatPercent(percent)}</span>
  </span>
);
