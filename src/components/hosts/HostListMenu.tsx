import React from 'react';
import { createPortal } from 'react-dom';
import { Check, type LucideIcon } from 'lucide-react';
import type { MenuPosition } from '../../hooks/useAnchoredMenu';

interface HostListMenuProps {
  menuRef: React.RefObject<HTMLDivElement>;
  position: MenuPosition;
  label: string;
  onClose: () => void;
  children: React.ReactNode;
}

/** Menu of a host or a group (arrow-key navigable), for `useAnchoredMenu`. */
export const HostListMenu: React.FC<HostListMenuProps> = ({ menuRef, position, label, onClose, children }) => createPortal(
  <div
    ref={menuRef}
    role="menu"
    aria-label={label}
    style={{ position: 'fixed', ...position, zIndex: 1000 }}
    className="overflow-y-auto overscroll-contain bg-zinc-900 border border-zinc-700 rounded-xl shadow-2xl py-1 text-xs text-zinc-200"
    onKeyDown={(event) => {
      event.stopPropagation();
      if (event.key === 'Tab') {
        event.preventDefault();
        onClose();
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role^="menuitem"]'));
      const index = items.indexOf(document.activeElement as HTMLElement);
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + step + items.length) % items.length;
      items[next]?.focus();
    }}
  >
    {children}
  </div>,
  document.body
);

interface HostListMenuItemProps {
  icon?: LucideIcon;
  label: string;
  /** For a choice: whether this one is the current one. */
  isChecked?: boolean;
  onClick: () => void;
}

export const HostListMenuItem: React.FC<HostListMenuItemProps> = ({ icon, label, isChecked, onClick }) => {
  const Icon = isChecked ? Check : icon;
  return (
    <button
      type="button"
      role={isChecked === undefined ? 'menuitem' : 'menuitemradio'}
      aria-checked={isChecked}
      onClick={onClick}
      className="w-full px-3 py-2 flex items-center gap-2 text-left hover:bg-zinc-800"
    >
      {Icon ? <Icon className="w-4 h-4 text-zinc-400 shrink-0" /> : <span className="w-4 shrink-0" />}
      <span className="min-w-0 break-words">{label}</span>
    </button>
  );
};
