import { serverAddress, type SecretAnswer, type SecretRequest } from './credentials';

/**
 * The dialog to show. One that needs an answer stays until it has got it: another one must not take its place
 * while a password or code is being typed.
 */
export function pickDialog<T extends { key: string; needsAnswer: boolean }>(shown: string | undefined, open: T[]): T | undefined {
  const unanswered = open.filter(({ needsAnswer }) => needsAnswer);
  const candidates = unanswered.length > 0 ? unanswered : open;
  return candidates.find(({ key }) => key === shown) ?? candidates[0];
}

interface OpenRequest {
  id: number;
  request: SecretRequest;
  waiting: Set<(answer: SecretAnswer | null) => void>;
}

const isSameSecret = (a: SecretRequest, b: SecretRequest): boolean =>
  a.kind === b.kind && a.host.id === b.host.id && serverAddress(a.host) === serverAddress(b.host);

/** Passwords and passphrases the user is being asked for. Connections that need the same one share the question. */
export class SecretRequests {
  private open: OpenRequest[] = [];
  private lastId = 0;

  constructor(private readonly onChange: (open: Pick<OpenRequest, 'id' | 'request'>[]) => void) {}

  /** Null if the user gives up, or as soon as `signal` tells that the connection is no longer wanted. */
  ask(request: SecretRequest, signal?: AbortSignal): Promise<SecretAnswer | null> {
    // A refusal may still be on its way when the user closes the tab.
    if (signal?.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      let question = this.open.find((other) => isSameSecret(other.request, request));
      if (!question) {
        question = { id: ++this.lastId, request, waiting: new Set() };
        this.update([...this.open, question]);
      }
      const { id, waiting } = question;
      waiting.add(resolve);
      signal?.addEventListener('abort', () => {
        waiting.delete(resolve);
        resolve(null);
        if (waiting.size === 0) this.answer(id, null);
      });
    });
  }

  answer(id: number, answer: SecretAnswer | null): void {
    const question = this.open.find((other) => other.id === id);
    if (!question) return;
    this.update(this.open.filter((other) => other !== question));
    question.waiting.forEach((resolve) => resolve(answer));
  }

  private update(open: OpenRequest[]): void {
    this.open = open;
    this.onChange(open);
  }
}
