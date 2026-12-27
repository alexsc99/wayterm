import type { BrowserWindow, BrowserWindowConstructorOptions, Point, Rectangle, WebContents } from 'electron';
import type { WindowAppearance } from '../src/types';
import { fitOnScreen, GRAB_POINT, MIN_TERMINAL_WINDOW, parseWindowFeatures, terminalWindowId } from '../src/utils/terminalWindow';

/** Distance to the main window of a terminal window that was not dragged anywhere. */
const OFFSET = 48;

interface TerminalWindowsOptions {
  /** Title bar and transparency, as of the main window. */
  frame: BrowserWindowConstructorOptions;
  /** Usable part of the screen that the point is on. */
  workAreaAt: (point: Point) => Rectangle;
  applyAppearance: (window: BrowserWindow, appearance: WindowAppearance) => void;
  onOpened: (window: BrowserWindow) => void;
  /** The user closes the window. The terminal has to leave it first, then comes `close`. */
  onClosing: (id: string) => void;
}

/**
 * Windows with a single terminal, by id. They belong to the page of the main window: it has opened them, draws
 * in them and has all the sessions, so they cannot outlive it.
 */
export class TerminalWindows {
  private readonly windows = new Map<string, BrowserWindow>();
  private appearance: WindowAppearance | null = null;

  constructor(private readonly options: TerminalWindowsOptions) {}

  /** Lets the page of the main window open terminal windows, and nothing else: web pages belong in the browser. */
  allowIn(opener: BrowserWindow): void {
    const webContents: Pick<WebContents, 'setWindowOpenHandler' | 'on'> = opener.webContents;
    webContents.setWindowOpenHandler(({ url, frameName, features }) => {
      if (url !== 'about:blank' || !terminalWindowId(frameName)) return { action: 'deny' };
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          ...this.options.frame,
          ...this.place(features, opener.getBounds()),
          show: false,
          minWidth: MIN_TERMINAL_WINDOW.width,
          minHeight: MIN_TERMINAL_WINDOW.height,
          // As for the main window: output has to be taken even while nobody looks.
          webPreferences: { backgroundThrottling: false },
        },
      };
    });
    webContents.on('did-create-window', (window, { frameName }) => {
      const id = terminalWindowId(frameName);
      if (id) this.add(id, window);
    });
  }

  private place(features: string, main: Rectangle): Rectangle {
    const { width, height, x, y } = parseWindowFeatures(features);
    if (x === undefined || y === undefined) {
      const centre = { x: Math.round(main.x + main.width / 2), y: Math.round(main.y + main.height / 2) };
      return fitOnScreen({ x: main.x + OFFSET, y: main.y + OFFSET, width, height }, this.options.workAreaAt(centre));
    }
    // The screen with the pointer. Most of the window may be on another one.
    return fitOnScreen({ x, y, width, height }, this.options.workAreaAt({ x: x + GRAB_POINT.x, y: y + GRAB_POINT.y }));
  }

  private add(id: string, window: BrowserWindow): void {
    this.windows.set(id, window);
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.on('close', (event) => {
      if (this.windows.get(id) !== window) return;
      event.preventDefault();
      this.options.onClosing(id);
    });
    window.on('closed', () => {
      if (this.windows.get(id) === window) this.windows.delete(id);
    });
    if (this.appearance) this.options.applyAppearance(window, this.appearance);
    this.options.onOpened(window);
    window.show();
  }

  get size(): number {
    return this.windows.size;
  }

  /** The one the user is working in. */
  focused(): BrowserWindow | null {
    return Array.from(this.windows.values()).find((window) => !window.isDestroyed() && window.isFocused()) ?? null;
  }

  focus(id: unknown): void {
    const window = typeof id === 'string' ? this.windows.get(id) : undefined;
    if (!window || window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  }

  /** At once, whatever is still in the window. */
  close(id: unknown): void {
    const window = typeof id === 'string' ? this.windows.get(id) : undefined;
    if (!window) return;
    // First, so that the window is not asked again.
    this.windows.delete(id as string);
    // Unlike `destroy` this also answers a message box of the window, on which somebody may be waiting.
    if (!window.isDestroyed()) window.close();
    if (!window.isDestroyed()) window.destroy();
  }

  closeAll(): void {
    for (const id of Array.from(this.windows.keys())) this.close(id);
  }

  setAppearance(appearance: WindowAppearance): void {
    this.appearance = appearance;
    for (const window of this.windows.values()) {
      if (!window.isDestroyed()) this.options.applyAppearance(window, appearance);
    }
  }
}
