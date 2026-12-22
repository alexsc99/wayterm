import { useRef, useState, type ReactNode, type RefObject } from 'react';
import { CredentialPromptModal } from '../components/CredentialPromptModal';
import type { SSHHost } from '../types';
import { connectWithCredentials, type SecretAnswer, type SecretRequest } from '../utils/credentials';

interface OpenRequest {
  id: number;
  request: SecretRequest;
  answer: Promise<SecretAnswer | null>;
  resolve: (answer: SecretAnswer | null) => void;
}

/** Runs `connect`, asking for missing or rejected credentials; null if the user or `connect` gave up. */
export type WithCredentials = <T>(
  target: SSHHost,
  connect: (host: SSHHost) => Promise<T | null>
) => Promise<T | null>;

/** Password dialog shared by terminal and file transfer. `credentialPrompt` has to be rendered. */
export function useCredentialPrompt(
  hostsRef: RefObject<SSHHost[]>,
  saveHost: (host: SSHHost) => Promise<unknown>
): { withCredentials: WithCredentials; credentialPrompt: ReactNode } {
  const nextIdRef = useRef(0);
  // One dialog at a time, further requests wait behind it.
  const openRequestsRef = useRef<OpenRequest[]>([]);
  const [shown, setShown] = useState<OpenRequest | null>(null);

  const ask = (request: SecretRequest): Promise<SecretAnswer | null> => {
    // Several connections waiting for the same secret share one question.
    const same = openRequestsRef.current.find(
      (open) => open.request.host.id === request.host.id && open.request.kind === request.kind
    );
    if (same) return same.answer;
    const { promise: answer, resolve } = Promise.withResolvers<SecretAnswer | null>();
    openRequestsRef.current.push({ id: ++nextIdRef.current, request, answer, resolve });
    setShown(openRequestsRef.current[0]);
    return answer;
  };

  const handleAnswer = (answer: SecretAnswer | null) => {
    const answered = openRequestsRef.current.shift();
    setShown(openRequestsRef.current[0] ?? null);
    answered?.resolve(answer);
  };

  return {
    withCredentials: (target, connect) =>
      connectWithCredentials(target, connect, { getHosts: () => hostsRef.current ?? [], ask, save: saveHost }),
    credentialPrompt: shown && <CredentialPromptModal key={shown.id} request={shown.request} onAnswer={handleAnswer} />,
  };
}
