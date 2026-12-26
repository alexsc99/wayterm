import { useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { OverwriteConfirmModal, type OverwriteChoice } from '../components/OverwriteConfirmModal';

type OverwritePrompt = ComponentProps<typeof OverwriteConfirmModal>;

/**
 * Asks before a transfer replaces something at the target. Aborting `signal` closes the question like
 * „Abbrechen“. `overwritePrompt` has to be rendered; it is visible even if its place is hidden.
 */
export function useOverwritePrompt(): {
  askOverwrite: (question: Omit<OverwritePrompt, 'onChoose'>, signal?: AbortSignal) => Promise<OverwriteChoice>;
  overwritePrompt: ReactNode;
} {
  const [shown, setShown] = useState<{ id: number; prompt: OverwritePrompt } | null>(null);
  const lastIdRef = useRef(0);
  return {
    askOverwrite: async (question, signal) => {
      if (signal?.aborted) return 'cancel';
      const formerFocus = document.activeElement;
      const id = ++lastIdRef.current;
      const choice = await new Promise<OverwriteChoice>((onChoose) => {
        signal?.addEventListener('abort', () => onChoose('cancel'), { once: true });
        setShown({ id, prompt: { ...question, onChoose } });
      });
      setShown((current) => (current?.id === id ? null : current));
      // After the dialog is gone. Whoever is typing somewhere else by now stays there.
      setTimeout(() => {
        if (document.activeElement === document.body && formerFocus instanceof HTMLElement) formerFocus.focus();
      });
      return choice;
    },
    // A new question is a new dialog: a second Return must not answer it with the button that has the focus.
    overwritePrompt: shown && createPortal(<OverwriteConfirmModal key={shown.id} {...shown.prompt} />, document.body),
  };
}
