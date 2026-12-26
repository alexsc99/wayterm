import React from 'react';
import { createPortal } from 'react-dom';
import { Layers, Pencil, Replace, Save, Trash2, type LucideIcon } from 'lucide-react';
import type { SSHHost } from '../../types';
import { summarizeWorkspace, type SavedWorkspace } from '../../utils/savedWorkspaces';
import type { MenuPosition } from '../../hooks/useAnchoredMenu';

/** What the user wants to do with a tab group. All but opening it is confirmed in a dialog. */
export type SavedWorkspaceRequest =
  | { action: 'save' }
  | { action: 'rename' | 'replace' | 'delete'; workspace: SavedWorkspace };

interface SavedWorkspacesMenuProps {
  menuRef: React.RefObject<HTMLDivElement>;
  position: MenuPosition;
  workspaces: SavedWorkspace[];
  /** For the names of the tabs. */
  hosts: SSHHost[];
  hasOpenTabs: boolean;
  /** Closes the menu without a choice. */
  onLeave: () => void;
  onOpen: (workspace: SavedWorkspace) => void;
  onRequest: (request: SavedWorkspaceRequest) => void;
}

interface RowButtonProps {
  icon: LucideIcon;
  label: string;
  title: string;
  disabled?: boolean;
  onClick: () => void;
}

const RowButton: React.FC<RowButtonProps> = ({ icon: Icon, label, title, disabled, onClick }) => (
  <button
    type="button"
    role="menuitem"
    aria-label={label}
    title={title}
    disabled={disabled}
    onClick={onClick}
    className="shrink-0 p-1.5 rounded text-zinc-400 hover:text-zinc-100 hover:bg-zinc-700 disabled:opacity-40 disabled:pointer-events-none"
  >
    <Icon className="w-3.5 h-3.5" />
  </button>
);

/** Up and down change the row, left and right go through the buttons of one. */
function moveFocus(event: React.KeyboardEvent<HTMLElement>): void {
  const buttonsOf = (row: Element) => Array.from(row.querySelectorAll<HTMLButtonElement>('button:enabled'));
  const rows = Array.from(event.currentTarget.querySelectorAll('[data-menu-row]')).filter((row) => buttonsOf(row).length > 0);
  if (rows.length === 0) return;
  const focused = document.activeElement as HTMLButtonElement;
  const rowIndex = rows.findIndex((row) => row.contains(focused));
  const step = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1;
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    const buttons = rowIndex >= 0 ? buttonsOf(rows[rowIndex]) : [];
    buttons[(buttons.indexOf(focused) + step + buttons.length) % buttons.length]?.focus();
  } else if (event.key === 'Home' || event.key === 'End') {
    buttonsOf(rows[event.key === 'Home' ? 0 : rows.length - 1])[0].focus();
  } else {
    buttonsOf(rows[(Math.max(rowIndex, step < 0 ? 0 : -1) + step + rows.length) % rows.length])[0].focus();
  }
}

const NAVIGATION_KEYS = ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'];

/** Portal menu of the tab bar: saves the open tabs as a group and opens, changes or deletes groups. */
export const SavedWorkspacesMenu: React.FC<SavedWorkspacesMenuProps> = ({
  menuRef,
  position,
  workspaces,
  hosts,
  hasOpenTabs,
  onLeave,
  onOpen,
  onRequest,
}) => createPortal(
  <div
    ref={menuRef}
    role="menu"
    aria-label="Tab-Gruppen"
    style={{ position: 'fixed', ...position, zIndex: 1000, overflowY: 'auto', overscrollBehavior: 'contain' }}
    className="bg-zinc-900 border border-zinc-700 rounded-xl shadow-2xl py-1 text-xs text-zinc-200"
    onKeyDown={(event) => {
      event.stopPropagation();
      if (NAVIGATION_KEYS.includes(event.key)) {
        event.preventDefault();
        moveFocus(event);
      }
      if (event.key === 'Tab') {
        event.preventDefault();
        onLeave();
      }
    }}
  >
    <div data-menu-row role="none">
      <button
        type="button"
        role="menuitem"
        disabled={!hasOpenTabs}
        onClick={() => onRequest({ action: 'save' })}
        className="w-full px-3 py-2 flex items-center gap-2 text-left hover:bg-zinc-800 disabled:opacity-40 disabled:pointer-events-none"
      >
        <Save className="w-4 h-4 text-blue-400 shrink-0" />Offene Tabs als Tab-Gruppe speichern …
      </button>
    </div>
    <div role="none" className="px-3 pt-2 pb-1 border-t border-zinc-800 text-zinc-500">Gespeicherte Tab-Gruppen</div>
    {workspaces.length === 0 && (
      <p role="none" className="px-3 pb-2 text-zinc-400 leading-relaxed">
        Noch keine. Eine Tab-Gruppe öffnet alle ihre Tabs auf einmal, in derselben Aufteilung.
      </p>
    )}
    {workspaces.map((workspace) => {
      const summary = summarizeWorkspace(workspace, hosts);
      return (
        <div key={workspace.id} data-menu-row role="none" className="flex items-center gap-0.5 pr-2 hover:bg-zinc-800">
          <button
            type="button"
            role="menuitem"
            aria-label={`Tab-Gruppe öffnen: ${workspace.name}`}
            title={`${workspace.name} – ${summary}`}
            onClick={() => onOpen(workspace)}
            className="flex-1 min-w-0 pl-3 pr-1 py-2 flex items-center gap-2 text-left"
          >
            <Layers className="w-4 h-4 shrink-0" />
            <span className="min-w-0">
              <span className="block truncate">{workspace.name}</span>
              <span className="block truncate text-[11px] text-zinc-400">{summary}</span>
            </span>
          </button>
          <RowButton
            icon={Pencil}
            label={`Tab-Gruppe umbenennen: ${workspace.name}`}
            title="Umbenennen"
            onClick={() => onRequest({ action: 'rename', workspace })}
          />
          <RowButton
            icon={Replace}
            label={`Tab-Gruppe durch die offenen Tabs ersetzen: ${workspace.name}`}
            title="Durch die offenen Tabs ersetzen"
            disabled={!hasOpenTabs}
            onClick={() => onRequest({ action: 'replace', workspace })}
          />
          <RowButton
            icon={Trash2}
            label={`Tab-Gruppe löschen: ${workspace.name}`}
            title="Löschen"
            onClick={() => onRequest({ action: 'delete', workspace })}
          />
        </div>
      );
    })}
  </div>,
  document.body
);
