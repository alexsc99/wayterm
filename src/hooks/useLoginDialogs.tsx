import { useEffect, useState, type ReactNode, type RefObject } from 'react';
import { CredentialPromptModal } from '../components/CredentialPromptModal';
import { LoginPromptModal } from '../components/LoginPromptModal';
import type { LoginDialogState, SSHHost } from '../types';
import { connectWithCredentials, type SecretRequest } from '../utils/credentials';
import { pickDialog, SecretRequests } from '../utils/loginDialogs';
import { useDialogFocus } from './useDialogFocus';

/**
 * Runs `connect`, asking for missing or rejected credentials; null if the user or `connect` gave up.
 * Aborting `signal` closes a question that nobody else waits for.
 */
export type WithCredentials = <T>(
  target: SSHHost,
  connect: (host: SSHHost) => Promise<T | null>,
  signal?: AbortSignal
) => Promise<T | null>;

/**
 * The dialogs of all logins, one at a time: passwords for `withCredentials` and what servers ask the user.
 * `loginDialog` has to be rendered.
 */
export function useLoginDialogs(
  hostsRef: RefObject<SSHHost[]>,
  saveHost: (host: SSHHost) => Promise<unknown>
): { withCredentials: WithCredentials; loginDialog: ReactNode } {
  const [secrets, setSecrets] = useState<{ id: number; request: SecretRequest }[]>([]);
  const [secretRequests] = useState(() => new SecretRequests(setSecrets));
  const [logins, setLogins] = useState<LoginDialogState[]>([]);
  const [shownKey, setShownKey] = useState<string>();

  useEffect(() => window.electronAPI?.onLoginDialogs(setLogins), []);

  const dialog = pickDialog(shownKey, [
    ...secrets.map(({ id, request }) => ({
      key: `secret-${id}`,
      needsAnswer: true,
      step: 0,
      modal: <CredentialPromptModal request={request} onAnswer={(answer) => secretRequests.answer(id, answer)} />,
    })),
    ...logins.map((login) => ({
      key: `login-${login.id}`,
      needsAnswer: login.phase !== 'waiting',
      step: login.step,
      modal: <LoginPromptModal login={login} onReply={(reply) => window.electronAPI?.answerLogin(login.id, login.step, reply)} />,
    })),
  ]);
  if (dialog?.key !== shownKey) setShownKey(dialog?.key);
  // Hints that come while a dialog waits do not move the focus.
  const dialogRef = useDialogFocus(dialog?.needsAnswer ? `${dialog.key}:${dialog.step}` : dialog?.key);

  return {
    withCredentials: (target, connect, signal) =>
      connectWithCredentials(target, connect, {
        getHosts: () => hostsRef.current ?? [],
        ask: (request) => secretRequests.ask(request, signal),
        save: saveHost,
      }),
    loginDialog: dialog && <div key={dialog.key} ref={dialogRef}>{dialog.modal}</div>,
  };
}
