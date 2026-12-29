import { useEffect, useState, type ReactNode, type RefObject } from 'react';
import { CredentialPromptModal } from '../components/CredentialPromptModal';
import { LoginPromptModal } from '../components/LoginPromptModal';
import type { LoginDialogState, SavedLogin, SSHHost } from '../types';
import { connectWithCredentials, type CredentialOptions, type SecretRequest } from '../utils/credentials';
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
export function useLoginDialogs({ hostsRef, loginsRef, saveHost, saveLoginSecret, ...options }: {
  hostsRef: RefObject<SSHHost[]>;
  loginsRef: RefObject<SavedLogin[]>;
  saveHost: (host: SSHHost) => Promise<unknown>;
  saveLoginSecret: NonNullable<CredentialOptions['saveLogin']>;
} & Required<Pick<CredentialOptions, 'isLoginWrong' | 'getLoginProof' | 'onLogin'>>): {
  withCredentials: WithCredentials;
  loginDialog: ReactNode;
  /** Has to be told whenever hosts or logins were saved, and when a password is not held back any more. */
  secretRequests: Pick<SecretRequests, 'hostsChanged' | 'loginReleased'>;
} {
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
      modal: (
        <CredentialPromptModal
          request={request}
          isLoginWrong={secrets.some((other) => other.request.isLoginWrong && other.request.login?.id === request.login?.id)}
          onType={() => secretRequests.touch(id)}
          onAnswer={(answer) => secretRequests.answer(id, answer)}
        />
      ),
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
        findLogin: (id) => loginsRef.current?.find((login) => login.id === id),
        saveLogin: saveLoginSecret,
        hold: (id) => secretRequests.hold(id),
        ...options,
      }),
    secretRequests,
    loginDialog: dialog && <div key={dialog.key} ref={dialogRef}>{dialog.modal}</div>,
  };
}
