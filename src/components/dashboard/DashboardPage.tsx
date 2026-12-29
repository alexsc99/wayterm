import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { LayoutDashboard, RefreshCw } from 'lucide-react';
import type { WithCredentials } from '../../hooks/useLoginDialogs';
import type { SSHHost } from '../../types';
import { ServerDashboard, storedLoginMemory, type ServerReport } from '../../utils/dashboard';
import { groupHosts } from '../../utils/hostGroups';
import { formatTime } from '../../utils/monitorFormat';
import { ServerMonitorPanel } from '../monitor/ServerMonitorPanel';
import { ServerCard } from './ServerCard';

interface DashboardPageProps {
  hosts: SSHHost[];
  isActive: boolean;
  /** Ids of the hosts that a terminal is connected to. */
  connectedHostIds: readonly string[];
  withCredentials: WithCredentials;
  onConnectTerminal: (host: SSHHost) => void;
  onNewHost: () => void;
  /** Several servers have refused the password of this saved login. */
  onShowRefusedLogin: (loginId: string) => void;
  onShowToast?: (message: string, type?: 'success' | 'error' | 'warning' | 'info', duration?: number) => void;
}

const NOT_ASKED: ServerReport = { state: 'unknown' };

const createDashboard = (): ServerDashboard => new ServerDashboard({
  ask: async (host, request) => {
    if (!window.electronAPI) throw new Error('Wayterm läuft nicht als App.');
    return window.electronAPI.getServerStatus(host, request);
  },
  memory: storedLoginMemory(localStorage),
});

/** How all servers are doing, without connecting to them first. */
export const DashboardPage: React.FC<DashboardPageProps> = ({
  hosts, isActive, connectedHostIds, withCredentials, onConnectTerminal, onNewHost, onShowRefusedLogin, onShowToast,
}) => {
  const [dashboard] = useState(createDashboard);
  const reports = useSyncExternalStore(dashboard.subscribe, dashboard.getReports);
  const [openId, setOpenId] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const groups = useMemo(() => groupHosts(hosts), [hosts]);

  useEffect(() => dashboard.setHosts(hosts), [dashboard, hosts]);
  useEffect(() => {
    dashboard.setActive(isActive);
    return () => dashboard.setActive(false);
  }, [dashboard, isActive]);

  useEffect(() => window.electronAPI?.onLoginSucceeded((isReleased) => {
    if (isReleased) dashboard.loginReleased();
  }), [dashboard]);

  const connectedRef = useRef<readonly string[]>([]);
  useEffect(() => {
    const former = connectedRef.current;
    connectedRef.current = connectedHostIds;
    dashboard.loggedIn(connectedHostIds.filter((id) => !former.includes(id)));
  }, [dashboard, connectedHostIds]);

  // Servers that do not answer should not keep it turning.
  useEffect(() => {
    if (!isRefreshing) return;
    const timer = setTimeout(() => setIsRefreshing(false), 1000);
    return () => clearTimeout(timer);
  }, [isRefreshing]);

  const openHost = hosts.find(({ id }) => id === openId);
  const reachable = hosts.filter(({ id }) => reports.get(id)?.state === 'reachable').length;
  const newest = Math.max(0, ...hosts.map(({ id }) => reports.get(id)?.status?.takenAt ?? 0));
  return (
    <div className="h-full flex">
      <div className="flex-1 min-w-0 overflow-y-auto">
        <div className="p-6 space-y-6">
          <div className="flex items-center justify-between gap-3 border-b border-zinc-800 pb-4">
            <div className="min-w-0">
              <h2 className="text-lg font-semibold text-zinc-100 flex items-center gap-2">
                <LayoutDashboard className="w-5 h-5 text-blue-400" />
                Dashboard
              </h2>
              <p className="text-xs text-zinc-400 mt-1 tabular-nums">
                {hosts.length === 0 ? 'Auslastung aller Server auf einen Blick.' : `${reachable} von ${hosts.length} erreichbar${newest > 0 ? ` · Stand ${formatTime(newest)}` : ''}`}
              </p>
            </div>
            {hosts.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setIsRefreshing(true);
                  dashboard.refresh();
                }}
                className="shrink-0 flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-zinc-700 bg-zinc-900 hover:bg-zinc-800 text-zinc-300 text-xs font-medium transition-colors"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
                <span>Aktualisieren</span>
              </button>
            )}
          </div>
          {hosts.length === 0 && (
            <div className="text-center py-16 bg-zinc-900/50 border border-dashed border-zinc-800 rounded-xl">
              <LayoutDashboard className="w-10 h-10 text-zinc-600 mx-auto mb-3" />
              <h3 className="text-sm font-medium text-zinc-300">Noch keine Server</h3>
              <p className="text-xs text-zinc-500 max-w-md mx-auto mt-1 mb-4">Sobald du Hosts angelegt hast, siehst du hier ihre Auslastung.</p>
              <button
                type="button"
                onClick={onNewHost}
                className="px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white text-xs font-medium rounded-lg transition-colors"
              >
                Host hinzufügen
              </button>
            </div>
          )}
          {groups.map((group) => (
            <section key={group.name} aria-label={group.name || 'Ohne Ordner'} className="space-y-2.5">
              {(group.name !== '' || groups.length > 1) && (
                <h3 className="text-xs font-semibold text-zinc-400">{group.name || 'Ohne Ordner'}</h3>
              )}
              <ul className="grid gap-3 grid-cols-[repeat(auto-fill,minmax(min(100%,16.5rem),1fr))]">
                {group.hosts.map((host) => {
                  const report = reports.get(host.id) ?? NOT_ASKED;
                  const { refusedLoginId } = report;
                  return (
                    <ServerCard
                      key={host.id}
                      host={host}
                      report={report}
                      isOpen={host.id === openId}
                      onOpen={() => {
                        if (refusedLoginId !== undefined) onShowRefusedLogin(refusedLoginId);
                        else setOpenId(host.id === openId ? null : host.id);
                      }}
                      onConnectTerminal={() => onConnectTerminal(host)}
                    />
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      </div>
      {openHost && (
        <ServerMonitorPanel
          host={dashboard.hostOf(openHost.id) ?? openHost}
          isVisible={isActive}
          withCredentials={withCredentials}
          onStatus={(host, status) => dashboard.accept(host, status)}
          onClose={() => setOpenId(null)}
          onShowToast={onShowToast}
        />
      )}
    </div>
  );
};
