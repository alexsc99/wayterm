import React, { useState, useEffect } from 'react';
import { version as appVersion } from '../../package.json';
import { Server, Terminal, FolderGit2, Send, LayoutDashboard, ListChecks, Key, Plus, Cable, PanelLeftClose, Palette } from 'lucide-react';
import { IS_WINDOWS, SYSTEM_WORDS } from '../utils/platform';
import { shortcutName } from '../utils/shortcuts';
export type ActiveTab = 'dashboard' | 'hosts' | 'terminal' | 'sftp' | 'scp' | 'commands' | 'keys';

interface NavigationProps {
  currentTab: ActiveTab;
  onTabChange: (tab: ActiveTab) => void;
  activeSessionCount: number;
  onNewHost: () => void;
  onOpenSerialModal?: () => void;
  isCollapsed?: boolean;
  onCollapse?: () => void;
  onOpenAppearance?: () => void;
}

export const Navigation: React.FC<NavigationProps> = ({
  currentTab,
  onTabChange,
  activeSessionCount,
  onNewHost,
  onOpenSerialModal,
  isCollapsed = false,
  onCollapse,
  onOpenAppearance,
}) => {
  const [systemBadge, setSystemBadge] = useState(SYSTEM_WORDS.system);

  useEffect(() => {
    let mounted = true;
    if (window.electronAPI?.getSystemInfo) {
      window.electronAPI
        .getSystemInfo()
        .then((info) => {
          if (!mounted || !info) return;
          const platformMap: Record<string, string> = {
            darwin: 'macOS',
            win32: 'Windows',
            linux: 'Linux',
          };
          const osName = platformMap[info.platform] || info.platform || SYSTEM_WORDS.system;
          const archName = info.arch || '';
          setSystemBadge(`${osName} ${archName}`.trim());
        })
        .catch(() => {});
    }
    return () => {
      mounted = false;
    };
  }, []);
  const tabs = [
    {
      id: 'dashboard' as ActiveTab,
      label: 'Dashboard',
      description: 'Auslastung aller Server',
      icon: LayoutDashboard,
    },
    {
      id: 'hosts' as ActiveTab,
      label: 'Hosts',
      description: 'Server & SSH-Ziele',
      icon: Server,
    },
    {
      id: 'terminal' as ActiveTab,
      label: 'Terminal',
      description: 'Shell & Remote-Sessions',
      icon: Terminal,
      badge: activeSessionCount > 0 ? activeSessionCount : undefined,
    },
    {
      id: 'sftp' as ActiveTab,
      label: 'SFTP',
      description: 'Dateimanager',
      icon: FolderGit2,
    },
    {
      id: 'scp' as ActiveTab,
      label: 'SCP Builder',
      description: 'Befehlsgenerator',
      icon: Send,
    },
    {
      id: 'commands' as ActiveTab,
      label: 'Sammelbefehl',
      description: 'Ein Befehl, viele Server',
      icon: ListChecks,
    },
    {
      id: 'keys' as ActiveTab,
      label: 'SSH-Keys',
      description: '~/.ssh Schlüssel',
      icon: Key,
    },
  ];

  return (
    <aside
      style={{ gridArea: 'nav' }}
      className={`app-navigation min-h-0 border-r flex flex-col justify-between select-none z-20 transition-[width] duration-200 ${
        isCollapsed ? 'w-12' : 'w-64'
      }`}
    >
      <div>
        {/* Brand next to the window buttons of macOS. Collapsed these are in the header, which has the same toggle. */}
        {!isCollapsed && (
          <div className={`h-14 titlebar-drag-region flex justify-between border-b border-zinc-800/50 pr-3 ${IS_WINDOWS ? 'items-center pl-4' : 'items-start pt-2 pl-[84px]'}`}>
            <div className={`flex gap-2.5 no-drag ${IS_WINDOWS ? 'items-center' : 'items-start'}`}>
              <div className="w-6 h-6 shrink-0 rounded-lg bg-blue-600 flex items-center justify-center font-bold text-xs text-white shadow-sm">
                W
              </div>
              <div>
                <div className="font-bold text-xs tracking-wider uppercase text-zinc-100 flex items-center gap-1.5">
                  <span>Wayterm</span>
                </div>
                <div className="text-[10px] text-zinc-500 font-medium -mt-0.5">
                  SSH, SFTP und Seriell für {SYSTEM_WORDS.system}
                </div>
              </div>
            </div>
            {onCollapse && (
              <button
                onClick={onCollapse}
                aria-label="Seitenleiste einklappen"
                aria-expanded
                aria-controls="main-navigation"
                className="p-1 rounded-lg text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 transition-colors no-drag cursor-pointer"
                title={`Seitenleiste einklappen (${shortcutName('⌘B')})`}
              >
                <PanelLeftClose className="w-4 h-4" />
              </button>
            )}
          </div>
        )}
        <div className={isCollapsed ? 'pt-1.5' : 'px-3 pt-4'}>
          {!isCollapsed && (
            <div className="px-3 pb-2 text-[10px] uppercase font-bold tracking-wider text-zinc-500">
              Bereiche
            </div>
          )}
          <nav id="main-navigation" aria-label="Hauptnavigation" className="space-y-1 no-drag">
            {tabs.map((tab) => {
              const Icon = tab.icon;
              const isActive = currentTab === tab.id;
              return (
                <button
                  key={tab.id}
                  // The focus is free then, and the terminal takes it when its page appears.
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => onTabChange(tab.id)}
                  aria-current={isActive ? 'page' : undefined}
                  aria-label={`${tab.label}${tab.id === 'terminal' ? `, ${activeSessionCount} aktive ${activeSessionCount === 1 ? 'Sitzung' : 'Sitzungen'}` : ''}`}
                  title={isCollapsed ? `${tab.label} — ${tab.description}` : undefined}
                  className={`flex items-center text-xs transition-colors cursor-pointer group text-left ${
                    isCollapsed ? 'w-9 h-9 mx-auto rounded-lg justify-center' : 'w-full rounded-xl justify-between px-3 py-2.5 my-0.5'
                  } ${
                    isActive
                      ? 'app-navigation-current border shadow-sm font-semibold'
                      : 'text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800/60 border border-transparent font-medium'
                  }`}
                >
                  {isCollapsed ? (
                    <div className="relative">
                      <Icon className="w-4 h-4" />
                      {tab.badge !== undefined && (
                        <span className="absolute -top-1.5 -right-2 w-3.5 h-3.5 rounded-full text-[9px] font-bold bg-blue-600 text-white flex items-center justify-center">
                          {tab.badge}
                        </span>
                      )}
                    </div>
                  ) : (
                    <>
                      <div className="flex items-center gap-3 min-w-0">
                        <div
                          className={`w-7 h-7 rounded-lg flex items-center justify-center transition-colors ${
                            isActive
                              ? 'bg-blue-600 text-white'
                              : 'bg-zinc-800/80 text-zinc-400 group-hover:text-zinc-200 group-hover:bg-zinc-800'
                          }`}
                        >
                          <Icon className="w-3.5 h-3.5" />
                        </div>
                        <div className="truncate">
                          <div className="truncate">{tab.label}</div>
                          <div
                            className={`text-[10px] truncate font-normal ${
                              isActive ? 'text-blue-300' : 'text-zinc-500'
                            }`}
                          >
                            {tab.description}
                          </div>
                        </div>
                      </div>

                      {tab.badge !== undefined && (
                        <span className="ml-2 px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-blue-600 text-white shadow-sm shrink-0">
                          {tab.badge}
                        </span>
                      )}
                    </>
                  )}
                </button>
              );
            })}
          </nav>
        </div>
      </div>

      {/* Bottom Section: Action & Info */}
      <div className={`border-t border-zinc-800/80 no-drag ${isCollapsed ? 'py-2' : 'p-3 space-y-2.5'}`}>
        {isCollapsed ? (
          <div className="flex flex-col items-center gap-1.5">
            <button
              onClick={onNewHost}
              className="w-9 h-9 rounded-lg bg-blue-600 hover:bg-blue-500 text-white flex items-center justify-center shadow-sm transition-colors cursor-pointer"
              aria-label="Neuen SSH-Host anlegen"
              title="Neuen SSH-Host anlegen"
            >
              <Plus className="w-4 h-4" />
            </button>
            {onOpenSerialModal && (
              <button
                onClick={onOpenSerialModal}
                className="w-9 h-9 rounded-lg bg-amber-600/20 hover:bg-amber-600/30 border border-amber-500/40 text-amber-300 flex items-center justify-center transition-colors cursor-pointer"
                aria-label="Serielles Gerät verbinden"
                title="Serielles Gerät verbinden"
              >
                <Cable className="w-4 h-4 text-amber-400" />
              </button>
            )}
            {onOpenAppearance && (
              <button
                onMouseDown={(event) => event.preventDefault()}
                onClick={onOpenAppearance}
                className="w-9 h-9 rounded-lg bg-zinc-800/60 hover:bg-zinc-800 text-zinc-300 flex items-center justify-center transition-colors cursor-pointer"
                aria-label="Erscheinungsbild & Themes"
                title="Erscheinungsbild & Themes"
              >
                <Palette className="w-4 h-4" />
              </button>
            )}
          </div>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-2">
              <button
                onClick={onNewHost}
                className="flex items-center justify-center gap-1.5 py-2 px-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-medium shadow-sm transition-colors cursor-pointer truncate"
                title="Neuen SSH-Host anlegen"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>SSH-Host</span>
              </button>
              {onOpenSerialModal && (
                <button
                  onClick={onOpenSerialModal}
                  className="flex items-center justify-center gap-1.5 py-2 px-2 rounded-xl bg-amber-600/20 hover:bg-amber-600/30 border border-amber-500/40 text-amber-300 text-xs font-medium transition-colors cursor-pointer truncate"
                  title="Direkte serielle USB-Verbindung starten"
                >
                  <Cable className="w-3.5 h-3.5 text-amber-400" />
                  <span>Seriell</span>
                </button>
              )}
            </div>

            {onOpenAppearance && (
              <button
                onMouseDown={(event) => event.preventDefault()}
                onClick={onOpenAppearance}
                className="w-full flex items-center justify-between gap-2 px-3 py-2 rounded-xl text-xs text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800/60 transition-colors cursor-pointer"
                title={`Erscheinungsbild & Themes (${shortcutName('⌘,')})`}
              >
                <span className="flex items-center gap-2 min-w-0">
                  <Palette className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">Erscheinungsbild</span>
                </span>
                <span className="text-[10px] font-mono text-zinc-500 shrink-0">{shortcutName('⌘,')}</span>
              </button>
            )}

            <div className="flex items-center justify-between px-2 pt-1 text-[10px] text-zinc-500 font-mono">
              <span>v{appVersion}</span>
              <span>{systemBadge}</span>
            </div>
          </>
        )}
      </div>
    </aside>
  );
};
