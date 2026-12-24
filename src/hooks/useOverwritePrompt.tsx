import { useState, type ComponentProps, type ReactNode } from 'react';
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
  const [shown, setShown] = useState<OverwritePrompt | null>(null);
  return {
    askOverwrite: async (question, signal) => {
      const choice = await new Promise<OverwriteChoice>((onChoose) => {
        signal?.addEventListener('abort', () => onChoose('cancel'));
        setShown({ ...question, onChoose });
      });
      setShown(null);
      return choice;
    },
    overwritePrompt: shown && createPortal(<OverwriteConfirmModal {...shown} />, document.body),
  };
}
