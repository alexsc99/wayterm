import type { Terminal } from '@xterm/xterm';
import { IS_WINDOWS } from '../../utils/platform';

/** xterm reports the end of a drag together with the release of the button; both lead to one copy. */
const SETTLE_MS = 60;
/** How long a program on a server may take to copy what was selected in it. */
const PROGRAM_COPY_MS = 2000;
/** A hand is never quite still during a click. */
const MIN_DRAG_PX = 6;

/** Key that selects text of the terminal although a program has the mouse. */
export const FORCE_SELECTION_KEY = IS_WINDOWS ? 'Umschalt' : '⌥';

interface SelectionCopyOptions {
  isEnabled: () => boolean;
  copy: (text: string) => Promise<void>;
  /** Something was selected in a program with mouse support, but it has not copied anything. */
  onNothingCopied: () => void;
}

/**
 * „Auto-Copy beim Markieren“ for one terminal.
 *
 * Programs with mouse support, such as tmux, get the mouse themselves. They mark text on their own and send it with
 * OSC 52 when the button is released. Right after a drag that is what the user wants, so it is accepted then, even if
 * programs may not write to the clipboard otherwise.
 */
export class SelectionCopy {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pending = '';
  private pressedAt: { x: number; y: number } | null = null;
  private programTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly term: Pick<Terminal, 'hasSelection' | 'getSelection' | 'modes' | 'options'>, private readonly options: SelectionCopyOptions) {}

  /** The selection of the terminal may have changed. */
  selected(): void {
    this.cancel();
    if (!this.options.isEnabled() || !this.term.hasSelection()) return;
    // Taken at once: with the next key the selection is gone.
    this.pending = this.term.getSelection();
    if (this.pending) this.timer = setTimeout(() => void this.flush(), SETTLE_MS);
  }

  /** Copies at once what is waiting for it. */
  async flush(): Promise<void> {
    const text = this.pending;
    this.cancel();
    if (text) await this.options.copy(text);
  }

  pressed(event: Pick<MouseEvent, 'button' | 'clientX' | 'clientY'>): void {
    this.pressedAt = event.button === 0 ? { x: event.clientX, y: event.clientY } : null;
    // Only while a program has the mouse. Otherwise the same key selects a rectangle.
    this.term.options.macOptionClickForcesSelection = this.hasProgramMouse;
  }

  /** `clicks`: two and three select a word or a line. */
  released(event: Pick<MouseEvent, 'clientX' | 'clientY' | 'detail'>): void {
    const start = this.pressedAt;
    this.pressedAt = null;
    if (!start || !this.options.isEnabled()) return;
    // xterm says nothing if the same text was selected again.
    if (this.term.hasSelection()) return this.selected();
    const isDrag = Math.hypot(event.clientX - start.x, event.clientY - start.y) >= MIN_DRAG_PX;
    if (!this.hasProgramMouse || (!isDrag && event.detail < 2)) return;
    this.forgetProgram();
    this.programTimer = setTimeout(() => {
      this.programTimer = null;
      if (isDrag) this.options.onNothingCopied();
    }, PROGRAM_COPY_MS);
  }

  /** Whether a text that a program sends for the clipboard comes from what the user has just selected. Only once. */
  acceptsFromProgram(): boolean {
    const isExpected = this.programTimer !== null;
    this.forgetProgram();
    return isExpected;
  }

  dispose(): void {
    this.cancel();
    this.forgetProgram();
  }

  private get hasProgramMouse(): boolean {
    return this.term.modes.mouseTrackingMode !== 'none';
  }

  private cancel(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.pending = '';
  }

  private forgetProgram(): void {
    if (this.programTimer) clearTimeout(this.programTimer);
    this.programTimer = null;
  }
}
