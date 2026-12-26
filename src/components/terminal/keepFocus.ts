import type { MouseEvent } from 'react';

/** For bars with buttons next to the terminal: after a click on one of them the keys still go to the terminal. */
export function keepTerminalFocus(event: MouseEvent): void {
  if ((event.target as HTMLElement).closest('button:not([data-opens-popover])')) event.preventDefault();
}
