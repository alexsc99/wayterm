import type { DragEvent } from 'react';
import { dropOutside } from '../../utils/terminalWindow';

/** For a tab or the header of a pane: let go outside the window, the terminal gets a window of its own there. */
export const dragOutProps = (
  sessionId: string,
  onDragOut: (sessionId: string, place: { x: number; y: number }) => void,
  /**
   * For a click with a slip of the hand: two pixels are enough for a drag, and then there is no click. Called at once,
   * because the end of a drag is reported late, and again at an end inside the window.
   */
  onClick?: () => void,
) => ({
  draggable: true,
  onDragStart: (event: DragEvent) => {
    event.dataTransfer.effectAllowed = 'move' as const;
    // Of a type that nobody takes: neither a text field nor another app.
    event.dataTransfer.setData('application/x-wayterm-session', sessionId);
    onClick?.();
  },
  onDragEnd: (event: DragEvent) => {
    const place = dropOutside(event, window);
    if (place) onDragOut(sessionId, place);
    else onClick?.();
  },
});
