import type { IDecoration, IDisposable, IMarker, Terminal } from '@xterm/xterm';

/** Finished commands kept per terminal; older marks are released. */
const MAX_COMMANDS = 1000;

const EXIT_OK_COLOR = '#22c55e';
const EXIT_FAIL_COLOR = '#ef4444';
const RUNNING_COLOR = '#64748b';

export interface ShellCommand {
  prompt: IMarker;
  output?: IMarker;
  end?: IMarker;
  startedAt?: number;
  exitCode?: number;
  decoration?: IDecoration;
}

export interface FinishedCommand {
  /** Prompt line text including the typed command. */
  commandLine: string;
  exitCode: number;
  durationMs: number;
}

/** Path from an OSC 7 payload (`file://host/path`, percent-encoded), or null if malformed. */
export function parseOsc7(data: string): string | null {
  const match = /^file:\/\/[^/]*(\/.*)$/.exec(data);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

/** Text of the buffer lines [start, end], joining soft-wrapped lines. */
function readLines(term: Terminal, start: number, end: number): string {
  const buffer = term.buffer.active;
  let text = '';
  for (let y = start; y <= end; y += 1) {
    const line = buffer.getLine(y);
    if (!line) continue;
    if (y > start && !line.isWrapped) text += '\n';
    text += line.translateToString(true);
  }
  return text.replace(/\s+$/, '');
}

/**
 * OSC 133 (prompt A, command start C, command end D;exit) and OSC 7 (working directory) per terminal.
 * D only counts after a C that followed the latest A, so shells may send D before every prompt.
 */
export class ShellIntegrationTracker {
  private readonly commands: ShellCommand[] = [];
  private readonly disposables: IDisposable[] = [];
  private active = false;

  constructor(
    private readonly term: Terminal,
    private readonly callbacks: {
      onActivated: () => void;
      onCwd: (path: string) => void;
      onCommandFinished: (command: FinishedCommand) => void;
    }
  ) {
    this.disposables.push(
      term.parser.registerOscHandler(133, (data) => this.handle133(data)),
      term.parser.registerOscHandler(7, (data) => {
        const path = parseOsc7(data);
        if (path) this.callbacks.onCwd(path);
        return true;
      })
    );
  }

  /** True once the shell sent any OSC 133 mark. */
  public get isActive(): boolean {
    return this.active;
  }

  private handle133(data: string): boolean {
    if (!this.active) {
      this.active = true;
      this.callbacks.onActivated();
    }
    const [kind, ...args] = data.split(';');
    const current = this.commands[this.commands.length - 1];
    if (kind === 'A') {
      const prompt = this.term.registerMarker(0);
      if (prompt) this.push({ prompt });
    } else if (kind === 'C') {
      if (current && !current.output) {
        current.output = this.term.registerMarker(0);
        current.startedAt = Date.now();
        this.decorate(current, RUNNING_COLOR);
      }
    } else if (kind === 'D') {
      if (current?.output && current.end === undefined && current.startedAt !== undefined) {
        current.end = this.term.registerMarker(0);
        const exitCode = Number.parseInt(args[0] ?? '', 10);
        current.exitCode = Number.isNaN(exitCode) ? 0 : exitCode;
        this.decorate(current, current.exitCode === 0 ? EXIT_OK_COLOR : EXIT_FAIL_COLOR);
        this.callbacks.onCommandFinished({
          commandLine: current.prompt.line >= 0 ? readLines(this.term, current.prompt.line, current.prompt.line).trim() : '',
          exitCode: current.exitCode,
          durationMs: Date.now() - current.startedAt,
        });
      }
    }
    return true;
  }

  private push(command: ShellCommand): void {
    this.commands.push(command);
    while (this.commands.length > MAX_COMMANDS) this.release(this.commands.shift()!);
  }

  private release(command: ShellCommand): void {
    command.decoration?.dispose();
    command.prompt.dispose();
    command.output?.dispose();
    command.end?.dispose();
  }

  /** Coloured bar at the start of the prompt line plus a mark in the overview ruler. */
  private decorate(command: ShellCommand, color: string): void {
    command.decoration?.dispose();
    if (command.prompt.isDisposed) return;
    const decoration = this.term.registerDecoration({
      marker: command.prompt,
      x: 0,
      width: 1,
      overviewRulerOptions: { color, position: 'left' },
    });
    decoration?.onRender((element) => {
      element.style.borderLeft = `3px solid ${color}`;
      element.style.pointerEvents = 'none';
      element.style.boxSizing = 'border-box';
    });
    command.decoration = decoration;
  }

  /** Scrolls to the previous (-1) or next (+1) prompt relative to the viewport top; false if none. */
  public scrollToPrompt(direction: -1 | 1): boolean {
    const top = this.term.buffer.active.viewportY;
    const lines = this.commands.map((command) => command.prompt.line).filter((line) => line >= 0);
    const target = direction < 0
      ? [...lines].reverse().find((line) => line < top)
      : lines.find((line) => line > top);
    if (target === undefined) {
      if (direction > 0) this.term.scrollToBottom();
      return direction > 0;
    }
    this.term.scrollToLine(target);
    return true;
  }

  /** Output of the most recently finished command, or null when unknown. */
  public lastOutput(): string | null {
    for (let index = this.commands.length - 1; index >= 0; index -= 1) {
      const { output, end } = this.commands[index];
      if (!output || !end || output.line < 0 || end.line < 0) continue;
      return end.line > output.line ? readLines(this.term, output.line, end.line - 1) : '';
    }
    return null;
  }

  public dispose(): void {
    this.disposables.forEach((disposable) => disposable.dispose());
    this.commands.splice(0).forEach((command) => this.release(command));
  }
}
