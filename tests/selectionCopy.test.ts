import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SelectionCopy } from '../src/components/terminal/selectionCopy';

let selection: string;
let term: { hasSelection: () => boolean; getSelection: () => string; modes: { mouseTrackingMode: string }; options: { macOptionClickForcesSelection?: boolean } };
let isEnabled: boolean;
let copied: string[];
let hints: number;
let subject: SelectionCopy;

const drag = (distance = 80, detail = 1): void => {
  subject.pressed({ button: 0, clientX: 10, clientY: 10 });
  subject.released({ clientX: 10 + distance, clientY: 10, detail });
};

beforeEach(() => {
  vi.useFakeTimers();
  selection = '';
  isEnabled = true;
  copied = [];
  hints = 0;
  term = { hasSelection: () => selection !== '', getSelection: () => selection, modes: { mouseTrackingMode: 'none' }, options: {} };
  subject = new SelectionCopy(term as never, {
    isEnabled: () => isEnabled,
    copy: async (text) => { copied.push(text); },
    onNothingCopied: () => { hints++; },
  });
});

afterEach(() => vi.useRealTimers());

describe('copy on select', () => {
  it('copies once, although the terminal and the mouse both report the selection', () => {
    selection = 'eins';
    subject.selected();
    drag();
    vi.runAllTimers();
    expect(copied).toEqual(['eins']);
  });

  it('copies the same text again', () => {
    selection = 'eins';
    drag();
    vi.runAllTimers();
    drag();
    vi.runAllTimers();
    expect(copied).toEqual(['eins', 'eins']);
  });

  it('copies what was selected even if a key removes the selection right after it', () => {
    selection = 'eins';
    drag();
    selection = '';
    vi.runAllTimers();
    expect(copied).toEqual(['eins']);
  });

  it('has the text ready for a paste at once', async () => {
    selection = 'eins';
    drag();
    await subject.flush();
    expect(copied).toEqual(['eins']);
    vi.runAllTimers();
    expect(copied).toHaveLength(1);
  });

  it('does nothing for a click, without a selection or if it is switched off', () => {
    drag(0);
    selection = 'eins';
    isEnabled = false;
    subject.selected();
    drag();
    vi.runAllTimers();
    expect([copied, hints]).toEqual([[], 0]);
  });
});

describe('programs with mouse support', () => {
  beforeEach(() => { term.modes.mouseTrackingMode = 'drag'; });

  it('may copy once, and only right after something was selected in them', () => {
    expect(subject.acceptsFromProgram()).toBe(false);
    drag();
    vi.advanceTimersByTime(1500);
    expect(subject.acceptsFromProgram()).toBe(true);
    expect(subject.acceptsFromProgram()).toBe(false);
    drag();
    vi.advanceTimersByTime(2500);
    expect(subject.acceptsFromProgram()).toBe(false);
    expect(hints).toBe(1);
  });

  it('may copy a word after a double click, but nothing after a click', () => {
    drag(0, 1);
    expect(subject.acceptsFromProgram()).toBe(false);
    drag(0, 2);
    expect(subject.acceptsFromProgram()).toBe(true);
  });

  it('may not copy if copying is switched off', () => {
    isEnabled = false;
    drag();
    expect(subject.acceptsFromProgram()).toBe(false);
  });

  it('leave the selection to the terminal with a key held, which selects a rectangle elsewhere', () => {
    drag();
    expect(term.options.macOptionClickForcesSelection).toBe(true);
    term.modes.mouseTrackingMode = 'none';
    drag();
    expect(term.options.macOptionClickForcesSelection).toBe(false);
  });
});
