import { EventEmitter } from 'events';
import type { BrowserWindow } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { TerminalWindows } from '../electron/terminalWindows';
import type { WindowAppearance } from '../src/types';
import {
  dropOutside, fitOnScreen, MIN_TERMINAL_WINDOW, parseWindowFeatures, terminalWindowId, terminalWindowName, windowFeatures,
} from '../src/utils/terminalWindow';

describe('Name und Merkmale eines Terminal-Fensters', () => {
  it('erkennt nur die eigenen Fenster', () => {
    expect(terminalWindowId(terminalWindowName('term_1.2'))).toBe('term_1.2');
    for (const name of ['', '_blank', 'wayterm', terminalWindowName('')]) expect(terminalWindowId(name), name).toBeNull();
  });

  it('gibt Größe und Ort weiter, auch auf einem Bildschirm links vom ersten', () => {
    const placement = { width: 800, height: 500, x: -1200, y: 30 };
    expect(parseWindowFeatures(windowFeatures(placement))).toEqual(placement);
    expect(parseWindowFeatures(windowFeatures({ width: 800.4, height: 500 }))).toEqual({ width: 800, height: 500 });
  });

  it('macht aus unsinnigen Angaben ein brauchbares Fenster', () => {
    expect(parseWindowFeatures('width=1,height=-5')).toEqual(MIN_TERMINAL_WINDOW);
    expect(parseWindowFeatures('width=abc,left=5')).toEqual({ width: 900, height: 560 });
    expect(parseWindowFeatures('')).toEqual({ width: 900, height: 560 });
    expect(parseWindowFeatures('width=1e9,height=,left=,top=')).toEqual({ width: 10_000, height: 560 });
  });
});

describe('Ort eines Terminal-Fensters', () => {
  const area = { x: 0, y: 25, width: 1440, height: 875 };

  it('bleibt auf dem Bildschirm', () => {
    expect(fitOnScreen({ x: 100, y: 100, width: 800, height: 500 }, area)).toEqual({ x: 100, y: 100, width: 800, height: 500 });
    expect(fitOnScreen({ x: 1400, y: 880, width: 800, height: 500 }, area)).toEqual({ x: 640, y: 400, width: 800, height: 500 });
    expect(fitOnScreen({ x: -50, y: 0, width: 5000, height: 5000 }, area)).toEqual(area);
  });

  it('entsteht nur, wenn der Tab außerhalb des Fensters losgelassen wird', () => {
    const view = { screenX: 100, screenY: 50, outerWidth: 1000, outerHeight: 700 };
    expect(dropOutside({ screenX: 500, screenY: 300 }, view)).toBeNull();
    expect(dropOutside({ screenX: 1100, screenY: 750 }, view)).toBeNull();
    expect(dropOutside({ screenX: 1101, screenY: 300 }, view)).toEqual({ x: 1101, y: 300 });
    expect(dropOutside({ screenX: 500, screenY: 10 }, view)).toEqual({ x: 500, y: 10 });
  });
});

describe('TerminalWindows', () => {
  class FakeWindow extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
    isGone = false;
    isDestroyed = () => this.isGone;
    isFocused = vi.fn(() => false);
    isMinimized = () => false;
    getBounds = () => ({ x: 100, y: 100, width: 1200, height: 800 });
    show = vi.fn();
    focus = vi.fn();
    destroy = vi.fn(() => {
      this.isGone = true;
      this.emit('closed');
    });
  }

  function setUp() {
    const main = new FakeWindow();
    const onClosing = vi.fn();
    const applyAppearance = vi.fn();
    const windows = new TerminalWindows({
      frame: { backgroundColor: '#000000' },
      workAreaAt: () => ({ x: 0, y: 0, width: 1440, height: 900 }),
      applyAppearance,
      onOpened: vi.fn(),
      onClosing,
    });
    windows.allowIn(main as unknown as BrowserWindow);
    const handler = main.webContents.setWindowOpenHandler.mock.calls[0][0];
    const open = (id: string) => {
      const window = new FakeWindow();
      main.webContents.emit('did-create-window', window, { frameName: terminalWindowName(id) });
      return window;
    };
    return { windows, handler, open, onClosing, applyAppearance };
  }

  const appearance = { mode: 'dark' } as WindowAppearance;

  it('lässt keine anderen Fenster zu', () => {
    const { handler } = setUp();
    expect(handler({ url: 'https://example.com', frameName: terminalWindowName('a'), features: '' })).toEqual({ action: 'deny' });
    expect(handler({ url: 'about:blank', frameName: '_blank', features: '' })).toEqual({ action: 'deny' });
  });

  it('öffnet neben dem Hauptfenster oder dort, wohin der Tab gezogen wurde', () => {
    const { handler } = setUp();
    const optionsFor = (features: string) => handler({ url: 'about:blank', frameName: terminalWindowName('a'), features }).overrideBrowserWindowOptions;
    expect(optionsFor('width=700,height=400')).toMatchObject({ x: 148, y: 148, width: 700, height: 400, backgroundColor: '#000000' });
    expect(optionsFor('width=700,height=400,left=1300,top=20')).toMatchObject({ x: 740, y: 20 });
    expect(optionsFor('')).toMatchObject({ webPreferences: { backgroundThrottling: false } });
  });

  it('schließt erst, wenn das Terminal das Fenster verlassen hat', () => {
    const { windows, open, onClosing } = setUp();
    const window = open('a');
    const event = { preventDefault: vi.fn() };
    window.emit('close', event);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(onClosing).toHaveBeenCalledWith('a');
    expect(windows.size).toBe(1);

    windows.close('a');
    expect(window.destroy).toHaveBeenCalledOnce();
    expect(windows.size).toBe(0);
    windows.close('a');
    windows.close(undefined);
    expect(window.destroy).toHaveBeenCalledOnce();
  });

  it('schließt mit dem Hauptfenster alle, ohne zu fragen', () => {
    const { windows, open, onClosing } = setUp();
    const all = [open('a'), open('b')];
    windows.closeAll();
    expect(all.every(({ isGone }) => isGone)).toBe(true);
    expect(onClosing).not.toHaveBeenCalled();
    expect(windows.size).toBe(0);
  });

  it('gibt neuen und offenen Fenstern das Erscheinungsbild der App', () => {
    const { windows, open, applyAppearance } = setUp();
    const first = open('a');
    expect(applyAppearance).not.toHaveBeenCalled();
    windows.setAppearance(appearance);
    const second = open('b');
    expect(applyAppearance.mock.calls).toEqual([[first, appearance], [second, appearance]]);
  });

  it('kennt das Fenster, in dem gearbeitet wird', () => {
    const { windows, open } = setUp();
    open('a');
    const second = open('b');
    expect(windows.focused()).toBeNull();
    second.isFocused.mockReturnValue(true);
    expect(windows.focused()).toBe(second);
    windows.focus('b');
    expect(second.focus).toHaveBeenCalled();
    windows.focus('unbekannt');
  });
});
