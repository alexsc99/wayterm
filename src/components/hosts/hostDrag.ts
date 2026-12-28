import type { DragEvent } from 'react';

/** Of a type that nobody else takes: neither a text field nor another app. */
const DRAG_TYPE = 'application/x-wayterm-hosts';

/** Fills the drag. Its picture is a small label, because a whole card would cover the folders. */
export function startHostDrag(event: DragEvent<HTMLElement>, ids: readonly string[], text: string): void {
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData(DRAG_TYPE, JSON.stringify(ids));
  const label = document.createElement('div');
  label.textContent = text;
  label.className = 'fixed -left-[1000px] top-0 max-w-[16rem] truncate px-3 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-medium';
  document.body.append(label);
  event.dataTransfer.setDragImage(label, -12, -8);
  // The picture is taken right after this event.
  setTimeout(() => label.remove());
}

/** Where hosts can be dropped: on a folder (empty name: out of theirs) or on „Neuer Ordner“. */
export type DropTarget = { kind: 'folder'; name: string } | { kind: 'new' };

export const isSameTarget = (a: DropTarget | null, b: DropTarget): boolean =>
  a?.kind === b.kind && (a.kind !== 'folder' || b.kind !== 'folder' || a.name === b.name);

export interface DropProps {
  onDragOver?: (event: DragEvent<HTMLElement>) => void;
  onDragLeave?: (event: DragEvent<HTMLElement>) => void;
  onDrop?: (event: DragEvent<HTMLElement>) => void;
}
