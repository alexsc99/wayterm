import type { DragEvent } from 'react';
import { dropOutside } from '../../utils/terminalWindow';

/** For a tab or the header of a pane: let go outside the window, the terminal gets a window of its own there. */
export const dragOutProps = (sessionId: string, onDragOut: (sessionId: string, place: { x: number; y: number }) => void) => ({
  draggable: true,
  onDragStart: (event: DragEvent) => {
    event.dataTransfer.effectAllowed = 'move' as const;
    // Of a type that nobody takes: neither a text field nor another app.
    event.dataTransfer.setData('application/x-wayterm-session', sessionId);
  },
  onDragEnd: (event: DragEvent) => {
    const place = dropOutside(event, window);
    if (place) onDragOut(sessionId, place);
  },
});
