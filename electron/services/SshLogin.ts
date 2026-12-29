import { AnyAuthMethod, Client, Prompt } from 'ssh2';
import { LoginQuestion, SSHHost } from '../../src/types';
import { isLoginRejected, LOGIN_REJECTED, LOGIN_REQUIRED, PASSWORD_MISSING, withServerText } from '../../src/utils/credentials';
import { asksForPassword } from '../../src/utils/passwordPrompt';
import { LoginKeys } from './keyLogin';
import { describeQuestion, MAX_TEXT_LENGTH, plain } from './serverText';
import type { ReportVerdict } from './SharedPasswords';

/** The user may mistype this often per factor, as in OpenSSH. */
const MAX_ROUNDS = 3;
const MAX_PROMPTS = 16;

export const CONFIRM_HINT = 'Falls du die Anmeldung auf dem Handy bestätigen musst, tu das jetzt.';

export const LOGIN_TIMING = {
  /** Texts without a question are shown if the server is still waiting after this time. */
  textMs: 1000,
  /** An answer that takes longer has probably waited for a person: for a push message or the confirmation of a key. */
  personMs: 5000,
  /** Longest wait for an answer. sshd itself gives up after two minutes. */
  answerMs: 120_000,
  /** The same if nobody has asked for the login. */
  automaticAnswerMs: 30_000,
};

/**
 * How a login went. `user`: not without the user, so it is shared and does not come back by itself.
 * `slow`: perhaps the same, but it needed nothing more than the password; it is shared as well.
 */
export type LoginOutcome = 'plain' | 'slow' | 'user';

/** The server has not answered an attempt, perhaps because it has waited for the user. */
export class NoAnswer extends Error {}

/** Whoever answers for the user. Errors end the login. */
export interface LoginUser {
  ask: (question: LoginQuestion) => Promise<string[]>;
  /** The server waits for something that has to be done elsewhere, as `text` says. */
  inform: (text: string) => void;
  /** The same, but nobody knows for sure. */
  hint: (text: string) => void;
}

interface LoginOptions {
  host: SSHHost;
  keys: LoginKeys;
  user: LoginUser;
  /** How the last login went. */
  formerOutcome?: LoginOutcome;
  automatic: boolean;
  /** Resolves when the server may have the stored password, which others may get as well, or fails with a `veto`. */
  waitForTurn?: () => Promise<ReportVerdict | undefined>;
  /** Why it may not have it. A key may do instead. */
  veto?: () => Error | undefined;
  timing: typeof LOGIN_TIMING;
  fail: (error: Error) => void;
}

interface Step {
  method: 'publickey' | 'password' | 'keyboard-interactive';
  /** The next attempt with this method, if there is one left. */
  next: () => Promise<AnyAuthMethod | undefined>;
}

/** One try of the user: any number of questions, but a single verdict at the end. */
interface Round {
  isTyped: boolean;
  isPasswordUsed: boolean;
  /** What the server has refused before. Only for the first question. */
  refused: LoginQuestion['refused'];
}

interface AuthHandlers {
  USERAUTH_FAILURE: (protocol: unknown, methods: string[], partial: boolean) => void;
  USERAUTH_INFO_REQUEST: (protocol: unknown, name: string, instructions: string, prompts: Prompt[]) => void;
}

/** Login of one connection: picks the attempts and answers the questions of the server. */
export class SshLogin {
  outcome: LoginOutcome = 'plain';

  private readonly steps: Step[];
  /** Methods the server accepts at the moment; null before its first answer. */
  private offered: string[] | null = null;
  private current: AnyAuthMethod['type'] = 'none';
  private isKeyAccepted = false;
  private hasTyped = false;
  /** The server waits for the user. */
  private isAsking = false;
  // The next three start afresh with every factor.
  private rounds = 0;
  private round: Round | null = null;
  /** The stored one, so it may be to blame for a refusal. */
  private isPasswordSent = false;
  /** What this server thinks of the stored password. `open`: it has got it and has not answered yet. */
  private passwordVerdict: 'unsent' | 'open' | 'unknown' | 'accepted' | 'refused' = 'unsent';
  /** The last one that the others have been told. */
  private reportedVerdict?: SshLogin['passwordVerdict'];
  private isWaitingForTurn = false;
  private veto?: Error;
  /** The server has asked for something else than the password, or has said that it waits for the user. */
  private hasInvolvedUser = false;
  /** Tells the other servers with the same password. */
  private report?: ReportVerdict;
  /** Texts that came without a question, for the next one. */
  private pendingText = '';
  /** The last words of the server that the user has not seen: why it does not let them in. */
  private lastText = '';
  /** They came as a banner after our last attempt, like the text of a server that lets nobody in while it boots. */
  private hasSaidWhy = false;
  private readonly timers = new Map<'text' | 'person' | 'limit', NodeJS.Timeout>();
  private isOver = false;

  constructor(private readonly options: LoginOptions) {
    const { host, keys, formerOutcome } = options;
    const { username, password } = host;
    const attempts = (load: () => Promise<AnyAuthMethod[]>): Step['next'] => {
      let left: Promise<AnyAuthMethod[]> | undefined;
      return async () => (await (left ??= load())).shift();
    };
    const ownKey: Step = { method: 'publickey', next: attempts(() => keys.own()) };
    const agentKeys: Step = { method: 'publickey', next: attempts(() => keys.others()) };
    const storedPassword: Step = { method: 'password', next: attempts(async () => (password ? [{ type: 'password', username, password }] : [])) };
    const questions: Step = { method: 'keyboard-interactive', next: async () => this.nextInteractive() };
    const typedPassword: Step = { method: 'password', next: () => this.askForPassword() };
    // If the user is needed, the password alone would only cost an attempt.
    const passwords = [...(formerOutcome === 'user' ? [questions, storedPassword] : [storedPassword, questions]), typedPassword];
    // Servers allow few attempts, and an agent with many keys could use them all up.
    if (host.onlyOwnKey) {
      // Further factors may follow the key, but not replace it.
      this.steps = [ownKey, ...passwords.map((step) => ({ ...step, next: async () => (this.isKeyAccepted ? step.next() : undefined) }))];
    } else if (host.authType !== 'key') this.steps = [...passwords, ownKey, agentKeys];
    else this.steps = password ? [ownKey, ...passwords, agentKeys] : [ownKey, agentKeys, ...passwords];
  }

  /**
   * Has to be called after connect(). ssh2 does not pass on the answer to an agent key (client.js,
   * USERAUTH_FAILURE) and texts without a question (USERAUTH_INFO_REQUEST), so its handlers are extended.
   * A server that is busy may still say something when we have already hung up.
   */
  watch(client: Client): void {
    const handlers = (client as unknown as { _protocol: { _handlers: AuthHandlers } })._protocol._handlers;
    const { USERAUTH_FAILURE, USERAUTH_INFO_REQUEST } = handlers;
    handlers.USERAUTH_FAILURE = (protocol, methods, partial) => {
      if (this.isOver) return;
      // It has not waited for the user.
      if (this.isAsking) return this.options.fail(this.describeEnd());
      this.onRefused(methods, partial);
      USERAUTH_FAILURE(protocol, methods, partial);
    };
    handlers.USERAUTH_INFO_REQUEST = (protocol, name, instructions, prompts) => {
      if (this.isOver) return;
      if (prompts.length > 0) this.stopWaiting();
      else this.onText(plain([name, instructions].join('\n')));
      USERAUTH_INFO_REQUEST(protocol, name, instructions, prompts);
    };
    client.on('banner', (text) => {
      if (!this.isOver) this.onBanner(plain(text));
    });
  }

  /** For ssh2's authHandler. */
  next(send: (method: AnyAuthMethod) => void): void {
    this.nextAttempt().then((attempt) => {
      if (this.isOver) return;
      this.current = attempt.type;
      if (attempt.type === 'password' && this.options.host.password) this.isPasswordSent = true;
      this.startWaiting();
      send(attempt);
    }).catch(this.options.fail);
  }

  /** Without `error` the login has succeeded. */
  end(error?: Error): void {
    this.isOver = true;
    this.stopWaiting();
    if (!error && this.isPasswordAttempt()) this.passwordVerdict = 'accepted';
    // Some servers hang up after a wrong password and say so. Otherwise they may just be booting, or out of reach.
    if (error && this.passwordVerdict === 'open' && isLoginRejected(error.message) && this.isAboutPassword()) this.passwordVerdict = 'refused';
    this.reportPassword();
  }

  /** Error for a server that has hung up, perhaps with a last word. */
  describeEnd(text = this.lastText): Error {
    if (/too many authentication failures/i.test(text)) {
      return this.hasTyped ? new Error(withServerText('Der Server hat die Anmeldung nach zu vielen Versuchen beendet.', text)) : this.refusal(text);
    }
    if (this.isAsking) {
      return new Error(withServerText('Die Verbindung wurde getrennt, während Wayterm auf deine Eingabe gewartet hat. Viele Server warten höchstens zwei Minuten.', text));
    }
    const message = withServerText('Der Server hat die Verbindung während der Anmeldung beendet.', text);
    return this.hasSaidWhy && this.outcome === 'plain' ? new Error(message) : this.withoutAnswer(message);
  }

  /** Error for a server that lets nobody in with what we have. */
  private refusal(text = this.lastText): Error {
    const { automatic, host } = this.options;
    if (this.veto && this.passwordVerdict === 'unsent') return this.veto;
    if (this.isKeyAccepted && !host.password && this.offered?.includes('password')) return new Error(PASSWORD_MISSING);
    if (this.outcome === 'user') {
      // Every further attempt would send another message to their phone.
      if (automatic) return new Error(LOGIN_REQUIRED);
      // Another password would be no help against a wrong code or a login that was denied on the phone.
      if (this.round && !this.isPasswordSent) return new Error(withServerText(`Der Server hat die ${this.round.isTyped ? 'Eingabe' : 'Anmeldung'} abgelehnt.`, text));
    }
    return new Error(withServerText(LOGIN_REJECTED, text));
  }

  /**
   * Before the server gets the stored password for the first time, or begins to ask questions, which it may be the answer to:
   * an attempt that is under way cannot be given up without costing one. False if there is a veto.
   */
  private async takeTurn(): Promise<boolean> {
    this.veto = this.options.veto?.();
    if (this.veto) return false;
    if (!this.options.host.password || this.passwordVerdict !== 'unsent') return true;
    this.isWaitingForTurn = true;
    try {
      this.report = await this.options.waitForTurn?.();
    } catch (error) {
      this.veto = error as Error;
      return false;
    } finally {
      this.isWaitingForTurn = false;
    }
    if (this.isOver) this.report?.(undefined);
    else this.passwordVerdict = 'open';
    return true;
  }

  /** Each verdict once: by the end of the login it may be old, because the user has taken their time for a code. */
  private reportPassword(): void {
    const { passwordVerdict: verdict } = this;
    if (verdict === this.reportedVerdict) return;
    this.reportedVerdict = verdict;
    this.report?.(verdict === 'accepted' || verdict === 'refused' ? verdict === 'accepted' : undefined);
  }

  /** Whether a refusal is one of the password: not if it may be for a code, or for a login that was not confirmed on the phone. */
  private isAboutPassword(): boolean {
    return !this.hasInvolvedUser && !(this.outcome === 'user' && this.options.formerOutcome === 'user');
  }

  /** The server wants something else as well. Whether the password was right only shows after that, if at all. */
  private involveUser(): void {
    this.outcome = 'user';
    this.hasInvolvedUser = true;
    if (this.passwordVerdict === 'open' || this.passwordVerdict === 'refused') this.passwordVerdict = 'unknown';
    // The other servers should not wait for the user.
    this.reportPassword();
  }

  /** Whether the last attempt was made with the stored password. */
  private isPasswordAttempt(): boolean {
    if (this.current === 'password') return !!this.options.host.password;
    return this.current === 'keyboard-interactive' && this.round?.isPasswordUsed === true;
  }

  private async nextAttempt(): Promise<AnyAuthMethod> {
    const { username, onlyOwnKey } = this.options.host;
    // Asking for the methods first is an attempt as well, which some servers accept, e.g. for an account without a password.
    const offered = this.offered ?? (onlyOwnKey ? ['publickey'] : null);
    if (!offered) return { type: 'none', username };
    for (const { method, next } of this.steps) {
      if (!offered.includes(method) || (method !== 'publickey' && !(await this.takeTurn()))) continue;
      const attempt = await next();
      if (!attempt) continue;
      // It does not get the password again so soon, and a key may have to wait for the user.
      if (method === 'publickey') this.reportPassword();
      return attempt;
    }
    // It may have taken long to find out that there is no key, and the veto is gone by now.
    if (this.veto && this.passwordVerdict === 'unsent' && !this.options.veto?.()) {
      // Only once: the server may not offer the password any more.
      this.veto = undefined;
      return this.nextAttempt();
    }
    throw this.refusal();
  }

  private nextInteractive(): AnyAuthMethod | undefined {
    const round = this.startRound();
    return round && {
      type: 'keyboard-interactive',
      username: this.options.host.username,
      prompt: (name, instructions, _language, prompts, finish) => {
        this.answer(round, [name, instructions], prompts).then((answers) => {
          if (this.isOver) return;
          this.startWaiting();
          finish(answers);
        }).catch(this.options.fail);
      },
    };
  }

  /**
   * A password that is not stored has a dialog of its own, which can save it. In the middle of a login that
   * would be one too many.
   */
  private async askForPassword(): Promise<AnyAuthMethod | undefined> {
    const { username, password } = this.options.host;
    const round = password || !this.hasTyped ? undefined : this.startRound();
    if (!round) return undefined;
    const [typed] = await this.ask(round, { serverText: '', prompts: [{ label: 'Passwort', echo: false }] });
    return { type: 'password', username, password: typed };
  }

  /** The next try for the user, unless the result would be the same again. */
  private startRound(): Round | undefined {
    const former = this.round;
    if (this.rounds === MAX_ROUNDS || (former && !former.isTyped)) return undefined;
    this.rounds++;
    this.round = { isTyped: false, isPasswordUsed: false, refused: former ? (former.isPasswordUsed ? 'passwordOrInput' : 'input') : undefined };
    return this.round;
  }

  private async answer(round: Round, texts: string[], prompts: Prompt[]): Promise<string[]> {
    if (prompts.length > MAX_PROMPTS) throw new Error('Der Server stellt zu viele Fragen auf einmal.');
    const { username, password } = this.options.host;
    const answers = prompts.map(({ prompt }) => {
      if (!password || round.isPasswordUsed || !asksForPassword(prompt, username)) return null;
      round.isPasswordUsed = this.isPasswordSent = true;
      return password;
    });
    const isOpen = (_: unknown, index: number): boolean => answers[index] === null;
    const open = prompts.filter(isOpen);
    if (!password && !this.hasTyped && open.some(({ prompt }) => asksForPassword(prompt, username))) {
      throw new Error(this.isKeyAccepted ? PASSWORD_MISSING : LOGIN_REJECTED);
    }
    const question = describeQuestion([this.pendingText, ...texts], prompts);
    this.pendingText = '';
    this.lastText = question.serverText;
    if (open.length === 0) return answers as string[];

    const typed = await this.ask(round, { ...question, prompts: question.prompts.filter(isOpen) });
    return answers.map((answer) => answer ?? typed.shift() ?? '');
  }

  private async ask(round: Round, question: LoginQuestion): Promise<string[]> {
    const { refused } = round;
    round.refused = undefined;
    this.lastText = '';
    this.isAsking = true;
    this.involveUser();
    const typed = await this.options.user.ask({ ...question, refused });
    this.isAsking = false;
    this.hasTyped = round.isTyped = true;
    return typed;
  }

  private onRefused(methods: string[], partial: boolean): void {
    this.stopWaiting();
    this.offered = methods;
    if (this.isPasswordAttempt() && this.passwordVerdict !== 'accepted') {
      if (partial) {
        this.passwordVerdict = 'accepted';
        this.reportPassword();
      } else if (this.isAboutPassword()) {
        // Not reported yet: it may take the same as the answer to a question.
        this.passwordVerdict = 'refused';
        this.report?.('again');
      }
    }
    if (!partial) return;
    if (this.current === 'publickey' || this.current === 'agent') this.isKeyAccepted = true;
    this.rounds = 0;
    this.round = null;
    this.isPasswordSent = false;
    this.lastText = '';
  }

  /** Some servers repeat their text again and again while they wait. */
  private onText(text: string): void {
    if (!text || this.pendingText.includes(text)) return;
    this.pendingText = this.lastText = [this.pendingText, text].filter(Boolean).join('\n').slice(-MAX_TEXT_LENGTH);
    this.showLater(this.pendingText, this.options.timing.textMs);
  }

  private onBanner(text: string): void {
    // The first one is usually a notice for everybody who connects.
    if (this.offered) {
      this.lastText = text;
      this.hasSaidWhy = true;
    }
    // Some servers wait until the user has opened a link.
    if (!this.isAsking && /https?:\/\//.test(text)) this.showLater(text, this.options.timing.personMs);
  }

  /** It is the turn of the server. */
  private startWaiting(): void {
    const { user, automatic, timing, host } = this.options;
    const { current: method } = this;
    this.hasSaidWhy = false;
    this.stopWaiting();
    this.later('person', timing.personMs, () => {
      if (method === 'keyboard-interactive' || method === 'agent') this.outcome = 'user';
      else if (this.outcome === 'plain' && method !== 'none') this.outcome = 'slow';
      if (method === 'keyboard-interactive' || method === 'password') user.hint(CONFIRM_HINT);
    });
    this.later('limit', automatic ? timing.automaticAnswerMs : timing.answerMs, () => {
      throw this.withoutAnswer(`Zeitüberschreitung bei der Anmeldung an ${host.hostname}:${host.port || 22}.`);
    });
  }

  /**
   * Error for an attempt without an answer. A further one could send another message to the phone or bring the
   * account closer to being locked. But if the login has worked without the user the last time, the network is
   * rather to blame.
   */
  private withoutAnswer(message: string): Error {
    const { automatic, formerOutcome } = this.options;
    const isForUser = automatic && this.current !== 'none' && !this.isWaitingForTurn && formerOutcome !== 'plain';
    return isForUser ? new Error(LOGIN_REQUIRED) : new NoAnswer(message);
  }

  /** Shows a text of the server unless it goes on within `delay`. */
  private showLater(text: string, delay: number): void {
    this.later('text', delay, () => {
      this.involveUser();
      this.lastText = '';
      this.options.user.inform(text);
    });
  }

  private later(name: 'text' | 'person' | 'limit', delay: number, action: () => void): void {
    clearTimeout(this.timers.get(name));
    this.timers.set(name, setTimeout(() => {
      try {
        action();
      } catch (error) {
        this.options.fail(error as Error);
      }
    }, delay));
  }

  private stopWaiting(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
  }
}
