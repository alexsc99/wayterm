import { useEffect, useRef, type KeyboardEvent, type MouseEvent, type RefObject } from 'react';

/**
 * Focus for dialogs the user opens: it goes to the element marked with `data-initial-focus` (`select`: with its text
 * selected), and at the end back to where it was. The ref belongs around the dialog, which must not use `autoFocus`:
 * the former place would be lost. The dialog may be in another window than the page, whose elements are of other classes.
 */
export function useModalFocus(isOpen: boolean): RefObject<HTMLDivElement> {
  const wrapperRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    const page = wrapperRef.current?.ownerDocument ?? document;
    const formerFocus = page.activeElement as HTMLElement | null;
    const first = wrapperRef.current?.querySelector<HTMLElement>('[data-initial-focus]');
    first?.focus();
    if (first?.matches('input') && first.dataset.initialFocus === 'select') (first as HTMLInputElement).select();
    return () => {
      // Somewhere else by now, e.g. in the terminal that was opened for a new host or in a login dialog.
      if (page.activeElement !== page.body) return;
      if (formerFocus?.isConnected) formerFocus.focus();
    };
  }, [isOpen]);

  return wrapperRef;
}

/**
 * For `onClickCapture` of a dialog whose content changes with a click: the second one of a double click would hit something
 * that has just come there, and that the user has not even seen.
 */
export function ignoreSecondClick(event: MouseEvent<HTMLElement>): void {
  if (event.detail < 2) return;
  event.preventDefault();
  event.stopPropagation();
}

/** Keys of a dialog: Escape closes it, Tab goes round in it, and no shortcut of the window behind it works. */
export function handleModalKeys(event: KeyboardEvent<HTMLElement>, onClose: () => void): void {
  event.stopPropagation();
  if (event.key === 'Escape') {
    event.preventDefault();
    onClose();
  }
  if (event.key !== 'Tab') return;
  const controls = event.currentTarget.querySelectorAll<HTMLElement>('button:enabled, input:enabled, select:enabled, textarea:enabled');
  const [first, last] = [controls[0], controls[controls.length - 1]];
  const isLeaving = event.shiftKey ? event.target === first || event.target === event.currentTarget : event.target === last;
  // While a dialog works all its controls can be disabled. Tab stays in it even then.
  if (!isLeaving && first) return;
  event.preventDefault();
  (event.shiftKey ? last : first)?.focus();
}
