import React, { type ReactNode } from 'react';
import { ArrowUp, RefreshCw, type LucideIcon } from 'lucide-react';
import { SFTPPathBar } from '../SFTPPathBar';
import type { PaneAccent } from './FileRow';
import { IconButton } from './IconButton';
import { shortcutName } from '../../utils/shortcuts';
import { type PathStyle } from '../../utils/localPath';

interface PaneHeaderProps {
  icon: LucideIcon;
  title: string;
  accent: PaneAccent;
  path: string;
  /** How paths are written on this side; as on Linux if left out. */
  paths?: PathStyle;
  disabled?: boolean;
  isLoading: boolean;
  onNavigate: (path: string) => void;
  /** A path was typed, absolute or not. */
  onSubmitPath: (input: string) => void;
  /** Goes on in the list after a path was typed. */
  onLeavePath: () => void;
  onGoUp: () => void;
  onReload: () => void;
  /** Between the title and the path. */
  badge?: ReactNode;
  /** In front of the other buttons. */
  actions?: ReactNode;
}

export const PaneHeader: React.FC<PaneHeaderProps> = ({
  icon: Icon,
  title,
  accent,
  path,
  paths,
  disabled = false,
  isLoading,
  onNavigate,
  onSubmitPath,
  onLeavePath,
  onGoUp,
  onReload,
  badge,
  actions,
}) => (
  <div className="shrink-0 px-3 py-2.5 border-b border-zinc-800 flex items-center gap-2 bg-zinc-900">
    <Icon aria-hidden className={`w-4 h-4 shrink-0 ${accent === 'blue' ? 'text-blue-400' : 'text-emerald-400'}`} />
    <span className="text-xs font-semibold text-zinc-300 shrink-0">{title}</span>
    {badge}
    <SFTPPathBar path={path} paths={paths} accent={accent} disabled={disabled} onNavigate={onNavigate} onSubmitPath={onSubmitPath} onLeave={onLeavePath} />
    <div className="flex items-center gap-1 shrink-0">
      {actions}
      <IconButton icon={ArrowUp} label="Übergeordneter Ordner" shortcut={shortcutName('⌘↑')} disabled={disabled} onClick={onGoUp} />
      <IconButton icon={RefreshCw} label="Aktualisieren" disabled={disabled} isSpinning={isLoading} onClick={onReload} />
    </div>
  </div>
);
