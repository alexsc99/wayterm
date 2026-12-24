import { useEffect, useRef, type RefObject } from 'react';

/** Somebody who has typed something within this time is still typing. */
const TYPING_MS = 1000;

/**
 * Focus for dialogs that open on their own: it goes to their first field, and at the end back to where it was.
 * While somebody types in a terminal the dialog waits for a pause, so that nothing meant for the terminal lands in it.
 * `question` identifies what the dialog asks for and is undefined without a dialog. The ref belongs around the dialog.
 */
export function useDialogFocus(question: string | undefined): RefObject<HTMLDivElement> {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const formerWrapperRef = useRef<HTMLDivElement | null>(null);
  const formerFocusRef = useRef<Element | null>(null);
  const typedAtRef = useRef(0);

  useEffect(() => {
    const onTyping = () => {
      typedAtRef.current = Date.now();
    };
    window.addEventListener('keydown', onTyping, true);
    // Dictated text comes without keys.
    window.addEventListener('input', onTyping, true);
    return () => {
      window.removeEventListener('keydown', onTyping, true);
      window.removeEventListener('input', onTyping, true);
    };
  }, []);

  useEffect(() => {
    const wrapper = wrapperRef.current;
    // In the place of another dialog: whoever has just answered that one may go on typing for its server.
    const isReplacement = formerWrapperRef.current !== null && formerWrapperRef.current !== wrapper;
    formerWrapperRef.current = wrapper;
    if (!wrapper) {
      if (formerFocusRef.current instanceof HTMLElement) formerFocusRef.current.focus();
      formerFocusRef.current = null;
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const afterTyping = (action: () => void) => {
      const pauseIn = typedAtRef.current + TYPING_MS - Date.now();
      if (pauseIn > 0) timer = setTimeout(() => afterTyping(action), pauseIn);
      else action();
    };
    const dialog = wrapper.querySelector<HTMLElement>('[role="dialog"]');
    const takeFocus = () => {
      formerFocusRef.current ??= document.activeElement;
      const field = isReplacement ? null : wrapper.querySelector<HTMLElement>('input');
      (field ?? dialog)?.focus();
      if (field || isReplacement) return;
      // To try again with Return, but not with the one that was meant for the last answer.
      afterTyping(() => {
        if (document.activeElement === dialog) wrapper.querySelector<HTMLElement>('[type="submit"]:enabled')?.focus();
      });
    };
    const focused = document.activeElement;
    if (focused?.matches('input, textarea') && !wrapper.contains(focused)) afterTyping(takeFocus);
    else takeFocus();
    return () => clearTimeout(timer);
  }, [question]);

  return wrapperRef;
}
