import type { KeyboardEvent, MouseEvent } from 'react';

/**
 * Handlers for a button that runs a command on servers. A command is often done before the second click of a double click
 * or the next repetition of a held Return, which would run it once more.
 */
export const pressOnce = (action: () => void) => ({
  onClick: ({ detail }: Pick<MouseEvent, 'detail'>): void => {
    if (detail < 2) action();
  },
  onKeyDown: (event: Pick<KeyboardEvent, 'key' | 'repeat' | 'preventDefault'>): void => {
    if (event.repeat && event.key === 'Enter') event.preventDefault();
  },
});
