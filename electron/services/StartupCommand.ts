import { isLoginQuestion, isTerminalReply, visibleText } from '../../src/utils/startupCommand';

/** An output that stands still for this time is complete. */
const PAUSE_MS = 200;
/** Not every shell has a prompt that can be recognised. */
const LIMIT_MS = 2000;
/** Of the last line; what comes before that is of no interest. */
const MAX_LINE_BYTES = 4096;
/** Mark of the shell integration in front of a prompt. */
const PROMPT_MARK = '\x1b]133;A';
const INTERRUPT = '\x03';

type Input = string | Uint8Array;

/**
 * Types a command into a new shell as soon as it is ready: when its prompt stands still, at the latest after two
 * seconds. Everything the user types goes through here as well, so that the two do not get mixed up:
 * - Until the command is typed, their keys wait and follow right after it.
 * - If the server asks something, e.g. for a new password, their keys are the answer and the command waits for a
 *   prompt, however long that takes. Whoever types something else after such a question goes on without the command.
 * - Ctrl-C calls the command off, unless it is the answer to a question.
 */
export class StartupCommand {
  private isDone = false;
  private hasPromptMark = false;
  private isLimitReached = false;
  /** The last line is a question. What the user types is shown behind it, so it stays one until the line ends. */
  private isAsking = false;
  private hasAsked = false;
  /** Output since the last line break. */
  private line: Buffer = Buffer.alloc(0);
  private held: Input[] = [];
  private pauseTimer: NodeJS.Timeout | undefined;
  private readonly limitTimer: NodeJS.Timeout;

  /** `hasPromptMarks`: the shell integration is on, so a text without its mark is no prompt yet. */
  constructor(private readonly command: string, private readonly hasPromptMarks: boolean, private readonly send: (data: Input) => void) {
    this.limitTimer = setTimeout(() => {
      this.isLimitReached = true;
      // Otherwise the output has not come to rest, and the timer for that is running.
      if (!this.pauseTimer || !this.hasAsked) this.decide();
    }, LIMIT_MS);
  }

  /** Output of the server. */
  watch(chunk: Buffer): void {
    if (this.isDone) return;
    // A mark can be split over two chunks, but not over two lines.
    const output = Buffer.concat([this.line, chunk]);
    this.hasPromptMark ||= output.includes(PROMPT_MARK);
    const lineStart = output.lastIndexOf('\n') + 1;
    if (lineStart > 0) this.isAsking = false;
    this.line = output.subarray(Math.max(lineStart, output.length - MAX_LINE_BYTES));
    clearTimeout(this.pauseTimer);
    this.pauseTimer = setTimeout(() => {
      this.pauseTimer = undefined;
      this.decide();
    }, PAUSE_MS);
  }

  /** Input of the user and answers of the terminal, which a shell may need before it shows a prompt. */
  write(data: Input): void {
    const text = typeof data === 'string' ? data : Buffer.from(data).toString('latin1');
    if (!this.isDone && !this.isAsking && !isTerminalReply(text)) {
      if (!this.hasAsked && !text.includes(INTERRUPT)) {
        this.held.push(data);
        return;
      }
      if (isLoginQuestion(this.lastLine())) this.isAsking = this.hasAsked = true;
      else this.stop();
      this.release();
    }
    this.send(data);
  }

  /** The shell has ended or the command is not wanted any more. */
  stop(): void {
    this.isDone = true;
    clearTimeout(this.pauseTimer);
    clearTimeout(this.limitTimer);
  }

  private lastLine(): string {
    return visibleText(this.line.toString('utf8'));
  }

  private decide(): void {
    const line = this.lastLine();
    if (!this.hasPromptMark && (this.isAsking || isLoginQuestion(line))) {
      this.isAsking = this.hasAsked = true;
      this.release();
      return;
    }
    const isPrompt = this.hasPromptMark || (line !== '' && (!this.hasPromptMarks || this.isLimitReached));
    // After a question a pause means nothing: the server may be checking the answer.
    if (!isPrompt && (this.hasAsked || !this.isLimitReached)) return;
    this.stop();
    this.send(`${this.command}\r`);
    this.release();
  }

  private release(): void {
    for (const data of this.held.splice(0)) this.send(data);
  }
}
