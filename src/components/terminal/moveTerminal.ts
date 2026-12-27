import type { TerminalInstance } from './model';

/** Puts a terminal as it is into another place, which may be in another window. */
export function moveTerminal(instance: TerminalInstance, surface: HTMLElement): void {
  const { term, host } = instance;
  if (host.parentElement === surface) return;
  const { viewportY, baseY } = term.buffer.active;
  const isAtEnd = viewportY === baseY;

  // While xterm still knows its former window. Otherwise it would cancel the timers and frames of the renderer in the new
  // one, where the same numbers belong to others: also to the frame it waits for itself, without which it never draws again.
  instance.disposeRenderer?.();
  surface.appendChild(host);
  // For an open terminal this does nothing but tell it which window it is in now.
  term.open(host);

  // An element that is moved is scrolled to its start, and xterm takes that for the wish of the user.
  const view = surface.ownerDocument.defaultView;
  const nextFrame = (action: () => void) => view?.requestAnimationFrame(() => {
    if (host.parentElement === surface) action();
  });
  nextFrame(() => {
    const viewport = host.querySelector('.xterm-viewport');
    const rowHeight = (host.querySelector('.xterm-screen')?.clientHeight ?? 0) / term.rows;
    if (viewport) viewport.scrollTop = isAtEnd ? viewport.scrollHeight : viewportY * rowHeight;
    // Output may have made the end move on in the meantime.
    if (isAtEnd) nextFrame(() => term.scrollToBottom());
  });
}
