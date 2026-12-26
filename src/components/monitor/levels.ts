import type { LoadLevel } from '../../utils/monitorFormat';

/** Tailwind only finds class names that are written out. The shades are those that can be read in the light themes as well. */
export const LEVEL_TEXT: Readonly<Record<LoadLevel, string>> = {
  normal: 'text-zinc-300',
  high: 'text-amber-300',
  critical: 'text-red-300',
};

export const LEVEL_BAR: Readonly<Record<LoadLevel, string>> = {
  normal: 'bg-blue-500',
  high: 'bg-amber-500',
  critical: 'bg-red-500',
};
