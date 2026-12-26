export interface PollingOptions<T> {
  ask: () => Promise<T>;
  /** `stop`: the answer will not change on its own, so nothing asks again until `refresh`. */
  onAnswer: (answer: T) => 'stop' | void;
  /** Returns how to go on: more and more slowly, as usual, or not at all until `refresh`. */
  onFailure: (error: Error) => 'slower' | 'as usual' | 'stop';
  /** Pause between an answer and the next question. */
  intervalMs: number;
  maxIntervalMs: number;
}

/** Asks for something again and again, but never twice at once, and only while it is active. */
export class Polling<T> {
  private isActive = false;
  private isOver = false;
  private isAsking = false;
  /** The next question is due as soon as nothing else is in the way. */
  private isDue = true;
  private failures = 0;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly options: PollingOptions<T>) {}

  /** Whether somebody looks at the answers. */
  setActive(isActive: boolean): void {
    this.isActive = isActive;
    this.askIfDue();
  }

  /** Asks now, or right after the question that is under way. */
  refresh(): void {
    this.failures = 0;
    this.askNow();
  }

  /** Nothing is reported any more. */
  stop(): void {
    this.isOver = true;
    clearTimeout(this.timer);
  }

  private askNow(): void {
    clearTimeout(this.timer);
    this.isDue = true;
    this.askIfDue();
  }

  private askIfDue(): void {
    if (this.isOver || this.isAsking || !this.isActive || !this.isDue) return;
    this.isDue = false;
    void this.ask();
  }

  private async ask(): Promise<void> {
    const { ask, onAnswer, onFailure, intervalMs, maxIntervalMs } = this.options;
    this.isAsking = true;
    let isGoingOn = true;
    try {
      const answer = await ask();
      if (this.isOver) return;
      this.failures = 0;
      isGoingOn = onAnswer(answer) !== 'stop';
    } catch (error) {
      if (this.isOver) return;
      const next = onFailure(error instanceof Error ? error : new Error(String(error)));
      isGoingOn = next !== 'stop';
      if (next === 'slower') this.failures++;
    } finally {
      this.isAsking = false;
    }
    if (this.isDue) this.askIfDue();
    else if (isGoingOn) this.timer = setTimeout(() => this.askNow(), Math.min(maxIntervalMs, intervalMs * 2 ** this.failures));
  }
}
