import type { SSHHost } from '../types';
import { isSameServer, serverAddress, type SecretAnswer, type SecretRequest } from './credentials';

/**
 * The dialog to show. One that needs an answer stays until it has got it: another one must not take its place
 * while a password or code is being typed.
 */
export function pickDialog<T extends { key: string; needsAnswer: boolean }>(shown: string | undefined, open: T[]): T | undefined {
  const unanswered = open.filter(({ needsAnswer }) => needsAnswer);
  const candidates = unanswered.length > 0 ? unanswered : open;
  return candidates.find(({ key }) => key === shown) ?? candidates[0];
}

const MAX_HOLD_MS = 8000;

interface OpenRequest {
  id: number;
  request: SecretRequest;
  waiting: Set<(answer: Answer) => void>;
  /** The user has begun to type. */
  isTouched?: boolean;
}

/** `'stored'`: the login of the host has got another secret meanwhile, which is worth a try. */
type Answer = SecretAnswer | 'stored' | null;

const isSameSecret = (a: SecretRequest, b: SecretRequest): boolean =>
  a.kind === b.kind && a.host.id === b.host.id && serverAddress(a.host) === serverAddress(b.host);

/** Passwords and passphrases the user is being asked for. Connections that need the same one share the question. */
export class SecretRequests {
  private open: OpenRequest[] = [];
  private lastId = 0;
  /** Logins for which an answer is being tried, once for each of the connections that do that. */
  private tried: string[] = [];

  /** `onChange` gets the questions to show, in their order. */
  constructor(private readonly onChange: (open: Pick<OpenRequest, 'id' | 'request'>[]) => void) {}

  /** Null if the user gives up, or as soon as `signal` tells that the connection is no longer wanted. */
  ask(request: SecretRequest, signal?: AbortSignal): Promise<Answer> {
    // A refusal may still be on its way when the user closes the tab.
    if (signal?.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      let question = this.open.find((other) => isSameSecret(other.request, request));
      if (!question) {
        question = { id: ++this.lastId, request, waiting: new Set() };
        // Whoever has mistyped something wants to correct that before they are asked for others.
        this.update(request.isRepeated ? [question, ...this.open] : [...this.open, question]);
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

  /**
   * Shows no other question about the login until the returned function is called, because one answer may do for all. But a
   * server that takes long does not keep the user from the others.
   */
  hold(loginId: string): () => void {
    this.tried = [...this.tried, loginId];
    this.update(this.open);
    let isHeld = true;
    const release = (): void => {
      clearTimeout(timer);
      if (!isHeld) return;
      isHeld = false;
      const index = this.tried.indexOf(loginId);
      this.tried = this.tried.filter((_, other) => other !== index);
      this.update(this.open);
    };
    const timer = setTimeout(release, MAX_HOLD_MS);
    return release;
  }

  /** From now on only the user answers: if the dialog vanished, the rest of what they type would go to whatever is behind it. */
  touch(id: number): void {
    const question = this.open.find((other) => other.id === id);
    if (question) question.isTouched = true;
  }

  /**
   * One answer is enough for all hosts with the same login. `hosts`: as they are saved by now. `provenLoginId`: the login
   * whose secret has just worked, so that it may be right after all if it was held back.
   */
  hostsChanged(hosts: readonly SSHHost[], provenLoginId?: string): void {
    this.answerStored(({ host, kind, login, isHeldBack, storedSecret }) => {
      const saved = login && hosts.find((other) => other.id === host.id && isSameServer(other, host, hosts));
      if (!saved?.[kind] || saved.loginId !== login?.id) return false;
      return saved[kind] !== storedSecret || (isHeldBack === true && login?.id === provenLoginId);
    });
    // Some may have left the login meanwhile.
    const countUsers = (loginId: string): number => hosts.filter((host) => host.loginId === loginId).length;
    this.update(this.open.map((question) => {
      const { request } = question;
      return request.login ? { ...question, request: { ...request, loginHostCount: countUsers(request.login.id) } } : question;
    }));
  }

  /**
   * A password that was held back has turned out to be right. Whoever is still held back asks again. Nobody knows here which
   * login it was, so the others do not suggest any more to replace theirs.
   */
  loginReleased(): void {
    this.answerStored(({ isHeldBack }) => isHeldBack === true);
    this.update(this.open.map((question) => ({ ...question, request: { ...question.request, isLoginWrong: false } })));
  }

  answer(id: number, answer: Answer): void {
    const question = this.open.find((other) => other.id === id);
    if (!question) return;
    this.update(this.open.filter((other) => other !== question));
    question.waiting.forEach((resolve) => resolve(answer));
  }

  private answerStored(isWorthATry: (request: SecretRequest) => boolean): void {
    for (const { id, request, isTouched } of [...this.open]) if (!isTouched && isWorthATry(request)) this.answer(id, 'stored');
  }

  private update(open: OpenRequest[]): void {
    this.open = open;
    this.onChange(open.filter(({ request: { login } }) => !login || !this.tried.includes(login.id)));
  }
}
