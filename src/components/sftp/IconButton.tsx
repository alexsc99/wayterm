import React from 'react';
import type { LucideIcon } from 'lucide-react';

interface IconButtonProps {
  icon: LucideIcon;
  /** For screen readers, and as the tooltip. */
  label: string;
  /** Key that does the same. */
  shortcut?: string;
  disabled?: boolean;
  isDangerous?: boolean;
  isSpinning?: boolean;
  /** State of a button that switches something on and off. */
  isPressed?: boolean;
  onClick: () => void;
}

export const IconButton: React.FC<IconButtonProps> = ({
  icon: Icon,
  label,
  shortcut,
  disabled,
  isDangerous = false,
  isSpinning = false,
  isPressed,
  onClick,
}) => (
  <button
    type="button"
    onClick={onClick}
    disabled={disabled}
    aria-label={label}
    aria-pressed={isPressed}
    title={shortcut ? `${label} (${shortcut})` : label}
    className={`p-1 shrink-0 rounded text-zinc-400 transition-colors disabled:opacity-30 disabled:pointer-events-none ${
      isDangerous ? 'hover:bg-red-500/10 hover:text-red-400' : 'hover:bg-zinc-800 hover:text-zinc-200'
    }`}
  >
    <Icon aria-hidden className={`w-3.5 h-3.5 ${isSpinning ? 'animate-spin' : ''}`} />
  </button>
);
