import React, { useEffect, useRef } from 'react';
import {
  Clipboard,
  Copy,
  Download,
  RefreshCw,
  Search,
  SplitSquareHorizontal,
  SplitSquareVertical,
  Trash2,
  CopyPlus,
  Grid2x2,
  SquareArrowOutDownLeft,
  SquareArrowOutUpRight,
  KeyRound,
  SquareTerminal,
  TextSelect,
} from 'lucide-react';
import { shortcutName } from '../utils/shortcuts';

interface TerminalContextMenuProps {
  /** Window the menu is in. */
  view: Window;
  /** That window has nothing but this terminal. */
  isDetached: boolean;
  x: number;
  y: number;
  hasSelection: boolean;
  isConnected: boolean;
  hasShellIntegration: boolean;
  canSendPassword: boolean;
  onCopyLastOutput: () => void;
  onSendPassword: () => void;
  onOpenCommandEditor: () => void;
  onCopy: () => void;
  onPaste: () => void;
  onSelectAll: () => void;
  onSearch: () => void;
  onClear: () => void;
  onSaveLog: () => void;
  onReconnect: () => void;
  onDuplicate: () => void;
  onSplitColumns: () => void;
  onSplitRows: () => void;
  onSplitGrid: () => void;
  onToggleWindow: () => void;
  onClose: () => void;
}

export const TerminalContextMenu: React.FC<TerminalContextMenuProps> = ({
  view,
  isDetached,
  x,
  y,
  hasSelection,
  isConnected,
  hasShellIntegration,
  canSendPassword,
  onCopyLastOutput,
  onSendPassword,
  onOpenCommandEditor,
  onCopy,
  onPaste,
  onSelectAll,
  onSearch,
  onClear,
  onSaveLog,
  onReconnect,
  onDuplicate,
  onSplitColumns,
  onSplitRows,
  onSplitGrid,
  onToggleWindow,
  onClose,
}) => {
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    view.addEventListener('mousedown', handleOutside);
    view.addEventListener('keydown', handleEsc);
    return () => {
      view.removeEventListener('mousedown', handleOutside);
      view.removeEventListener('keydown', handleEsc);
    };
  }, [view, onClose]);

  // A window with a single terminal can be smaller than the menu.
  const left = Math.max(4, Math.min(x, view.innerWidth - 260));
  const top = Math.max(4, Math.min(y, view.innerHeight - (isDetached ? 390 : 470)));

  const Item: React.FC<{
    icon: React.ComponentType<{ className?: string }>;
    label: string;
    shortcut?: string;
    disabled?: boolean;
    onClick: () => void;
  }> = ({ icon: Icon, label, shortcut, disabled, onClick }) => (
    <button
      type="button"
      disabled={disabled}
      onClick={() => {
        onClick();
        onClose();
      }}
      className="w-full flex items-center justify-between px-3 py-1.5 text-left text-xs text-zinc-200 hover:bg-blue-600/20 hover:text-blue-200 disabled:opacity-40 disabled:pointer-events-none transition-colors"
    >
      <span className="flex items-center gap-2">
        <Icon className="w-3.5 h-3.5 text-zinc-400" />
        <span>{label}</span>
      </span>
      {shortcut && <span className="text-[10px] font-mono text-zinc-500">{shortcut}</span>}
    </button>
  );

  return (
    <div
      ref={menuRef}
      role="menu"
      style={{ position: 'fixed', left, top, zIndex: 1100, maxHeight: view.innerHeight - 8 }}
      className="w-60 bg-zinc-900 border border-zinc-700 rounded-xl shadow-2xl py-1 overflow-x-hidden overflow-y-auto"
    >
      <Item icon={Copy} label="Kopieren" shortcut={shortcutName('⌘C', 'shell')} disabled={!hasSelection} onClick={onCopy} />
      <Item icon={Clipboard} label="Einfügen" shortcut={shortcutName('⌘V', 'shell')} onClick={onPaste} />
      <Item icon={Copy} label="Alles markieren" onClick={onSelectAll} />
      <Item
        icon={TextSelect}
        label="Ausgabe des letzten Befehls kopieren"
        shortcut={shortcutName('⌘⇧A', 'shell')}
        disabled={!hasShellIntegration}
        onClick={onCopyLastOutput}
      />
      <div className="my-1 border-t border-zinc-800" />
      <Item icon={SquareTerminal} label="Befehlseditor" shortcut={shortcutName('⌘E', 'shell')} onClick={onOpenCommandEditor} />
      {canSendPassword && (
        <Item icon={KeyRound} label="Passwort senden" shortcut={shortcutName('⌘⌥P', 'shell')} disabled={!isConnected} onClick={onSendPassword} />
      )}
      <div className="my-1 border-t border-zinc-800" />
      <Item icon={Search} label="Suchen" shortcut={shortcutName('⌘F', 'shell')} onClick={onSearch} />
      <Item icon={Trash2} label="Terminal leeren" shortcut={shortcutName('⌘K', 'shell')} onClick={onClear} />
      <Item icon={Download} label="Verlauf speichern …" onClick={onSaveLog} />
      <div className="my-1 border-t border-zinc-800" />
      {!isConnected && <Item icon={RefreshCw} label="Neu verbinden" onClick={onReconnect} />}
      <Item icon={CopyPlus} label="Sitzung duplizieren" onClick={onDuplicate} />
      <Item
        icon={isDetached ? SquareArrowOutDownLeft : SquareArrowOutUpRight}
        label={isDetached ? 'Zurück ins Hauptfenster' : 'In eigenes Fenster'}
        shortcut={shortcutName('⌘⇧N', 'shell')}
        onClick={onToggleWindow}
      />
      {!isDetached && (
        <>
          <Item icon={SplitSquareHorizontal} label="Vertikal teilen" shortcut={shortcutName('⌘D', 'shell')} onClick={onSplitColumns} />
          <Item icon={SplitSquareVertical} label="Horizontal teilen" shortcut={shortcutName('⌘⇧D', 'shell')} onClick={onSplitRows} />
          <Item icon={Grid2x2} label="Raster 2×2" shortcut={shortcutName('⌘⌥G', 'shell')} onClick={onSplitGrid} />
        </>
      )}
    </div>
  );
};
