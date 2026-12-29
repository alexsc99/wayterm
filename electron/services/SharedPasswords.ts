import crypto from 'crypto';
import type { SSHHost } from '../../src/types';
import { LOGIN_HELD_BACK, LOGIN_REJECTED } from '../../src/utils/credentials';

export const SHARED_PASSWORD_TIMING = {
  /** For so long after a server has accepted a password this speaks for it. */
  provenMs: 60_000,
  /** A server that takes longer to judge it does not keep the others waiting. */
  trialMs: 8000,
};

/** One server alone may just have another password. If two in a row refuse it, it is most likely wrong. */
const MAX_DOUBTS = 2;

/** What is known about a password of a saved login. In memory only. A server is an account there, with the way to it. */
interface SharedPassword {
  /** When servers have accepted it the last time. */
  acceptedAt: Map<string, number>;
  /** The same, but only by logins that say something about other servers as well. */
  provenAt: Map<string, number>;
  refusedBy: Set<string>;
  /** Refusals since a server has accepted it. */
  doubts: number;
  isHeldBack: boolean;
  /** Somebody waits for it to be right again. */
  hasHeldBack: boolean;
  /** Logins that have got it, as long as the others wait for what becomes of it. */
  trials: Set<symbol>;
  /** Those whose turn has not come yet. Called after every change. */
  waiting: (() => void)[];
}

/**
 * Ends the turn. `undefined`: nobody knows, e.g. because the server wants a code as well. `'again'`: the server gets it once
 * more in another way, before anybody can tell. May be called again with more.
 */
export type ReportVerdict = (verdict: boolean | 'again' | undefined) => void;

type Account = Pick<SSHHost, 'username' | 'password'>;

/**
 * Keeps a wrong password of a saved login from getting to all the servers that share it, where every refusal could lock
 * the account. First one server tries it out, and with each one that accepts it one more gets it at the same time. So a
 * wrong one reaches two servers, or hardly more than still accept it. Hosts with data of their own are not concerned.
 */
export class SharedPasswords {
  private readonly passwords = new Map<string, SharedPassword>();
  /** The last verdicts about typed passwords. */
  private readonly typed = new Map<string, { acceptedAt?: number; refusedAt?: number }>();
  private readonly salt = crypto.randomBytes(32);
  private readonly timing: typeof SHARED_PASSWORD_TIMING;

  /** `onAccepted`: a password that was held back is right after all. */
  constructor(private readonly onAccepted: () => void, timing: Partial<typeof SHARED_PASSWORD_TIMING> = {}) {
    this.timing = { ...SHARED_PASSWORD_TIMING, ...timing };
  }

  /** Whether `host` sends a password that others share. A copy with a typed one has no login. */
  static concerns({ loginId, authType, password, onlyOwnKey }: SSHHost): boolean {
    return loginId !== undefined && authType === 'password' && !!password && !onlyOwnKey;
  }

  /**
   * Why `server` does not get the password of `host`, unless the user sends it there: several others have refused it, or
   * this one has. The same again would only be one more failed attempt.
   */
  veto(host: SSHHost, server: string): Error | undefined {
    if (!SharedPasswords.concerns(host)) return undefined;
    const password = this.passwordOf(host);
    if (this.isRecent(password.acceptedAt.get(server))) return undefined;
    if (!password.isHeldBack) return password.refusedBy.has(server) ? new Error(LOGIN_REJECTED) : undefined;
    password.hasHeldBack = true;
    return new Error(LOGIN_HELD_BACK);
  }

  /** Whether several servers have refused the password and none is known where it is right. */
  isWrong(account: Account): boolean {
    const password = this.passwords.get(this.keyOf(account));
    if (!password?.isHeldBack || password.acceptedAt.size > 0) return false;
    // Whoever was told so has to know when that changes.
    password.hasHeldBack = true;
    return true;
  }

  /**
   * Resolves when `server` may get the password of `host`, or fails with a `veto`. Whoever is in a `hurry`, because the user
   * has chosen this one server, does not wait. `isHop`: it is only on the way to another one.
   */
  async waitForTurn(host: SSHHost, server: string, hurry: AbortSignal, isHop = false): Promise<ReportVerdict> {
    const password = this.passwordOf(host);
    const wake = (): void => this.wake(password);
    hurry.addEventListener('abort', wake);
    try {
      while (!hurry.aborted) {
        const veto = this.veto(host, server);
        if (veto) throw veto;
        // This one has accepted it a moment ago.
        if (this.isRecent(password.acceptedAt.get(server))) break;
        // Even if all of them refuse it, those are not many more than have accepted it.
        if (password.trials.size === 0 || password.trials.size + password.doubts <= this.countProofs(password)) break;
        await new Promise<void>((resolve) => password.waiting.push(resolve));
      }
    } finally {
      hurry.removeEventListener('abort', wake);
    }
    return this.startTrial(password, server, isHop);
  }

  /** For a password that the user has typed. If it has worked and a login has the same one, that is right as well. `isHop`: see `waitForTurn`. */
  observe(host: SSHHost, server: string, isHop = false): ReportVerdict {
    return (verdict) => {
      if (typeof verdict !== 'boolean') return;
      const key = this.keyOf(host);
      this.typed.set(key, { ...this.typed.get(key), [verdict ? 'acceptedAt' : 'refusedAt']: Date.now() });
      const password = this.passwords.get(key);
      if (!verdict || !password) return;
      this.judge(password, server, true, isHop);
      this.wake(password);
    };
  }

  /**
   * Whether a password that was typed at `time` is known to be right: a server has accepted it since then, or before, and
   * none has refused it since then. A login that has worked does not tell that: perhaps a key was enough.
   */
  isProven(account: Account, time: number): boolean {
    const key = this.keyOf(account);
    const { acceptedAt = -Infinity, refusedAt = -Infinity } = this.typed.get(key) ?? {};
    const lastAccepted = Math.max(acceptedAt, ...(this.passwords.get(key)?.acceptedAt.values() ?? []));
    return lastAccepted >= time || (lastAccepted > -Infinity && refusedAt < time);
  }

  private startTrial(password: SharedPassword, server: string, isHop: boolean): ReportVerdict {
    const trial = Symbol(server);
    let timer: NodeJS.Timeout | undefined;
    const end = (): void => {
      clearTimeout(timer);
      password.trials.delete(trial);
      this.wake(password);
    };
    const begin = (): void => {
      clearTimeout(timer);
      password.trials.add(trial);
      timer = setTimeout(end, this.timing.trialMs);
    };
    // Nobody has to wait for a server that has accepted it a moment ago.
    if (!this.isRecent(password.acceptedAt.get(server))) begin();
    return (verdict) => {
      if (verdict === 'again') {
        if (password.trials.has(trial)) begin();
        return;
      }
      if (verdict !== undefined) this.judge(password, server, verdict, isHop);
      end();
    };
  }

  private judge(password: SharedPassword, server: string, isAccepted: boolean, isHop: boolean): void {
    const { acceptedAt, provenAt, refusedBy } = password;
    if (!isAccepted) {
      if (!refusedBy.has(server)) password.doubts++;
      refusedBy.add(server);
      acceptedAt.delete(server);
      provenAt.delete(server);
      if (password.doubts >= MAX_DOUBTS && password.doubts > this.countProofs(password)) password.isHeldBack = true;
      return;
    }
    refusedBy.delete(server);
    acceptedAt.set(server, Date.now());
    // A jump host says the same for every login behind it, and nothing about the servers there.
    if (isHop) return;
    provenAt.set(server, Date.now());
    const { hasHeldBack } = password;
    Object.assign(password, { doubts: 0, isHeldBack: false, hasHeldBack: false });
    if (hasHeldBack) this.onAccepted();
  }

  /** The clock may have been set back. */
  private isRecent(time = Infinity): boolean {
    const now = Date.now();
    return time <= now && now - time < this.timing.provenMs;
  }

  private countProofs({ provenAt }: SharedPassword): number {
    return [...provenAt.values()].filter((time) => this.isRecent(time)).length;
  }

  /** They look for themselves whether it is their turn, in the order in which they have come. */
  private wake({ waiting }: SharedPassword): void {
    for (const resolve of waiting.splice(0)) resolve();
  }

  private keyOf({ username, password }: Account): string {
    return crypto.createHmac('sha256', this.salt).update(JSON.stringify([username, password])).digest('hex');
  }

  private passwordOf(host: SSHHost): SharedPassword {
    const key = this.keyOf(host);
    const known = this.passwords.get(key) ?? {
      acceptedAt: new Map(), provenAt: new Map(), refusedBy: new Set(), doubts: 0, isHeldBack: false, hasHeldBack: false, trials: new Set(), waiting: [],
    };
    this.passwords.set(key, known);
    return known;
  }
}
