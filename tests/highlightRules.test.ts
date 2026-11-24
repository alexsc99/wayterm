import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HIGHLIGHT_STYLES,
  HighlightRule,
  compileHighlightRules,
  createRuleId,
  findRuleMatches,
  loadHighlightRules,
  ruleSource,
  saveHighlightRules,
  segmentByRules,
  validateRulePattern,
} from '../src/utils/highlightRules';

const STORAGE_KEY = 'putty_plus_highlight_rules';

function createMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key) => data.get(key) ?? null,
    key: (index) => Array.from(data.keys())[index] ?? null,
    removeItem: (key) => {
      data.delete(key);
    },
    setItem: (key, value) => {
      data.set(key, String(value));
    },
  };
}

function rule(partial: Partial<HighlightRule> & { pattern: string }): HighlightRule {
  return {
    id: createRuleId(),
    isRegex: false,
    caseSensitive: false,
    style: 'red',
    bold: false,
    enabled: true,
    notify: false,
    ...partial,
  };
}

let storage: Storage;

beforeEach(() => {
  storage = createMemoryStorage();
  vi.stubGlobal('localStorage', storage);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('loadHighlightRules / saveHighlightRules', () => {
  it('defaults to an empty list', () => {
    expect(loadHighlightRules()).toEqual([]);
  });

  it('falls back to [] on malformed JSON or non-array data', () => {
    storage.setItem(STORAGE_KEY, '{oops');
    expect(loadHighlightRules()).toEqual([]);
    storage.setItem(STORAGE_KEY, '{"a":1}');
    expect(loadHighlightRules()).toEqual([]);
  });

  it('falls back to [] when localStorage is unavailable', () => {
    vi.unstubAllGlobals();
    vi.stubGlobal('localStorage', undefined);
    expect(loadHighlightRules()).toEqual([]);
    expect(() => saveHighlightRules([rule({ pattern: 'x' })])).not.toThrow();
  });

  it('round-trips saved rules', () => {
    const rules = [rule({ pattern: 'foo', style: 'bg-green', bold: true, notify: true, caseSensitive: true })];
    saveHighlightRules(rules);
    expect(loadHighlightRules()).toEqual(rules);
  });

  it('sanitizes entries: drops bad patterns, fixes fields, dedupes ids', () => {
    storage.setItem(
      STORAGE_KEY,
      JSON.stringify([
        null,
        42,
        { id: 'a', pattern: 123 },
        { id: 'b', pattern: '' },
        { id: 'c', pattern: '(unclosed', isRegex: true },
        { id: 'd', pattern: 'a*', isRegex: true },
        { id: 'e', pattern: 'ok', style: 'neon', bold: 'yes', enabled: 0, notify: 1 },
        { id: 'e', pattern: 'dup' },
        { pattern: 'noid' },
      ])
    );
    const loaded = loadHighlightRules();
    expect(loaded.map((r) => r.pattern)).toEqual(['ok', 'dup', 'noid']);
    expect(loaded[0]).toEqual({
      id: 'e',
      pattern: 'ok',
      isRegex: false,
      caseSensitive: false,
      style: 'yellow',
      bold: false,
      enabled: true,
      notify: false,
    });
    const ids = loaded.map((r) => r.id);
    expect(new Set(ids).size).toBe(3);
    expect(ids.every((id) => typeof id === 'string' && id.length > 0)).toBe(true);
  });

  it('keeps explicitly disabled rules', () => {
    storage.setItem(STORAGE_KEY, JSON.stringify([{ id: 'x', pattern: 'foo', enabled: false }]));
    expect(loadHighlightRules()[0].enabled).toBe(false);
  });
});

describe('validateRulePattern', () => {
  it('accepts plain text and valid regexes', () => {
    expect(validateRulePattern('Build finished', false)).toBeNull();
    expect(validateRulePattern('timeout|refused', true)).toBeNull();
    expect(validateRulePattern('(', false)).toBeNull();
  });

  it('rejects empty patterns', () => {
    expect(validateRulePattern('', false)).toMatch(/leer/);
    expect(validateRulePattern('', true)).toMatch(/leer/);
  });

  it('rejects invalid regexes with a German message', () => {
    expect(validateRulePattern('(', true)).toMatch(/Ungültiger regulärer Ausdruck/);
    expect(validateRulePattern('[a-', true)).toMatch(/Ungültiger regulärer Ausdruck/);
  });

  it('rejects patterns that can match the empty string', () => {
    for (const p of ['a*', 'x?', '\\b', '^', '(?:)', 'foo|', '(?=a)']) {
      expect(validateRulePattern(p, true), p).not.toBeNull();
    }
  });

  it('rejects overly long patterns', () => {
    expect(validateRulePattern('a'.repeat(501), false)).not.toBeNull();
  });
});

describe('literal escaping and compilation', () => {
  it('escapes regex metacharacters for literal patterns', () => {
    const literal = 'a.b*c+(d)[e]{f}|g^h$i\\j?/k-l';
    const re = new RegExp(ruleSource(literal, false));
    expect(re.test(literal)).toBe(true);
    expect(new RegExp(ruleSource('a.b', false)).test('axb')).toBe(false);
    expect(ruleSource('a.b', true)).toBe('a.b');
  });

  it('compiles with g plus i unless case-sensitive', () => {
    const [ci, cs] = compileHighlightRules([
      rule({ pattern: 'foo' }),
      rule({ pattern: 'bar', caseSensitive: true }),
    ]);
    expect(ci.regex.flags).toBe('gi');
    expect(cs.regex.flags).toBe('g');
  });

  it('skips disabled and invalid rules', () => {
    const compiled = compileHighlightRules([
      rule({ pattern: 'off', enabled: false }),
      rule({ pattern: '(', isRegex: true }),
      rule({ pattern: '' }),
      rule({ pattern: 'on' }),
    ]);
    expect(compiled.map((c) => c.rule.pattern)).toEqual(['on']);
  });

  it('earlier rules win overlapping matches', () => {
    const compiled = compileHighlightRules([
      rule({ pattern: 'disk full', style: 'red' }),
      rule({ pattern: 'full', style: 'green' }),
      rule({ pattern: 'disk', style: 'blue' }),
    ]);
    const matches = findRuleMatches('disk full, tank full', compiled);
    expect(matches.map((m) => [m.start, m.end, m.rule.style])).toEqual([
      [0, 9, 'red'],
      [16, 20, 'green'],
    ]);
  });

  it('segments text for previews', () => {
    const compiled = compileHighlightRules([rule({ pattern: 'err' })]);
    expect(segmentByRules('an ERR here', compiled).map((s) => [s.text, s.rule?.pattern ?? null])).toEqual([
      ['an ', null],
      ['ERR', 'err'],
      [' here', null],
    ]);
  });

  it('defines open/close sequences for every style', () => {
    for (const s of HIGHLIGHT_STYLES) {
      // eslint-disable-next-line no-control-regex
      expect(s.open).toMatch(/^\x1b\[[\d;]+m$/);
      // eslint-disable-next-line no-control-regex
      expect(s.close).toMatch(/^\x1b\[[\d;]+m$/);
      expect(s.close).not.toContain('[0m');
    }
  });
});
