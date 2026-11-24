export type HighlightStyle =
  | 'red'
  | 'green'
  | 'yellow'
  | 'blue'
  | 'magenta'
  | 'cyan'
  | 'white'
  | 'bg-red'
  | 'bg-yellow'
  | 'bg-green';

export interface HighlightRule {
  id: string;
  pattern: string;
  isRegex: boolean;
  caseSensitive: boolean;
  style: HighlightStyle;
  bold: boolean;
  enabled: boolean;
  notify: boolean;
}

export interface HighlightStyleDef {
  value: HighlightStyle;
  label: string;
  /** SGR sequence applied before a match. */
  open: string;
  /** SGR sequence restoring only the attributes `open` changed. */
  close: string;
  /** CSS colours for non-xterm previews. */
  preview: { color: string; backgroundColor?: string };
}

export const HIGHLIGHT_STYLES: HighlightStyleDef[] = [
  { value: 'red', label: 'Rot', open: '\x1b[91m', close: '\x1b[39m', preview: { color: '#f87171' } },
  { value: 'green', label: 'Grün', open: '\x1b[92m', close: '\x1b[39m', preview: { color: '#4ade80' } },
  { value: 'yellow', label: 'Gelb', open: '\x1b[93m', close: '\x1b[39m', preview: { color: '#facc15' } },
  { value: 'blue', label: 'Blau', open: '\x1b[94m', close: '\x1b[39m', preview: { color: '#60a5fa' } },
  { value: 'magenta', label: 'Magenta', open: '\x1b[95m', close: '\x1b[39m', preview: { color: '#e879f9' } },
  { value: 'cyan', label: 'Cyan', open: '\x1b[96m', close: '\x1b[39m', preview: { color: '#22d3ee' } },
  { value: 'white', label: 'Weiß', open: '\x1b[97m', close: '\x1b[39m', preview: { color: '#ffffff' } },
  {
    value: 'bg-red',
    label: 'Hintergrund Rot',
    open: '\x1b[41;97m',
    close: '\x1b[49;39m',
    preview: { color: '#ffffff', backgroundColor: '#dc2626' },
  },
  {
    value: 'bg-yellow',
    label: 'Hintergrund Gelb',
    open: '\x1b[43;30m',
    close: '\x1b[49;39m',
    preview: { color: '#000000', backgroundColor: '#eab308' },
  },
  {
    value: 'bg-green',
    label: 'Hintergrund Grün',
    open: '\x1b[42;30m',
    close: '\x1b[49;39m',
    preview: { color: '#000000', backgroundColor: '#16a34a' },
  },
];

const STYLE_BY_VALUE = new Map<HighlightStyle, HighlightStyleDef>(HIGHLIGHT_STYLES.map((s) => [s.value, s]));

export function getHighlightStyle(style: HighlightStyle): HighlightStyleDef {
  return STYLE_BY_VALUE.get(style) ?? HIGHLIGHT_STYLES[2];
}

const STORAGE_KEY = 'putty_plus_highlight_rules';
const MAX_PATTERN_LENGTH = 500;
const MAX_RULES = 200;
const DEFAULT_STYLE: HighlightStyle = 'yellow';

// Probe text used to detect patterns that produce zero-length matches (e.g. `a*`, `\b`).
const EMPTY_MATCH_PROBE = 'abc ABC 123 -_.:/\t\näöü';

/** Regex source for a rule; literal patterns are escaped. */
export function ruleSource(pattern: string, isRegex: boolean): string {
  return isRegex ? pattern : pattern.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');
}

function buildRegex(pattern: string, isRegex: boolean, caseSensitive: boolean): RegExp {
  return new RegExp(ruleSource(pattern, isRegex), caseSensitive ? 'g' : 'gi');
}

/** German error message, or null when the pattern is usable. */
export function validateRulePattern(pattern: string, isRegex: boolean): string | null {
  if (!pattern) return 'Muster darf nicht leer sein.';
  if (pattern.length > MAX_PATTERN_LENGTH) return `Muster ist zu lang (max. ${MAX_PATTERN_LENGTH} Zeichen).`;
  let re: RegExp;
  try {
    re = buildRegex(pattern, isRegex, true);
  } catch (err) {
    const detail = err instanceof Error ? err.message.replace(/^Invalid regular expression:\s*/, '') : '';
    return detail ? `Ungültiger regulärer Ausdruck: ${detail}` : 'Ungültiger regulärer Ausdruck.';
  }
  if (re.test('')) return 'Muster darf nicht auf leeren Text passen.';
  re.lastIndex = 0;
  for (const m of EMPTY_MATCH_PROBE.matchAll(re)) {
    if (m[0].length === 0) return 'Muster darf nicht auf leeren Text passen.';
  }
  return null;
}

export function createRuleId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') return `hl_${globalThis.crypto.randomUUID()}`;
  return `hl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function sanitizeRule(raw: unknown, seenIds: Set<string>): HighlightRule | null {
  if (!raw || typeof raw !== 'object') return null;
  const item: Record<string, unknown> = Object.fromEntries(Object.entries(raw));
  if (typeof item.pattern !== 'string') return null;
  const isRegex = item.isRegex === true;
  if (validateRulePattern(item.pattern, isRegex) !== null) return null;

  let id = typeof item.id === 'string' && item.id ? item.id : createRuleId();
  if (seenIds.has(id)) id = createRuleId();
  seenIds.add(id);

  return {
    id,
    pattern: item.pattern,
    isRegex,
    caseSensitive: item.caseSensitive === true,
    style: HIGHLIGHT_STYLES.find((s) => s.value === item.style)?.value ?? DEFAULT_STYLE,
    bold: item.bold === true,
    enabled: item.enabled !== false,
    notify: item.notify === true,
  };
}

export function loadHighlightRules(): HighlightRule[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const rules: HighlightRule[] = [];
    for (const item of parsed.slice(0, MAX_RULES)) {
      const rule = sanitizeRule(item, seen);
      if (rule) rules.push(rule);
    }
    return rules;
  } catch {
    return [];
  }
}

export function saveHighlightRules(rules: HighlightRule[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(rules));
  } catch {
    // Ignore storage quota / unavailable storage
  }
}

export interface CompiledHighlightRule {
  rule: HighlightRule;
  regex: RegExp;
}

/** Compiles enabled, valid rules in order; invalid or disabled rules are skipped. */
export function compileHighlightRules(rules: readonly HighlightRule[]): CompiledHighlightRule[] {
  const compiled: CompiledHighlightRule[] = [];
  for (const rule of rules) {
    if (!rule || !rule.enabled) continue;
    if (validateRulePattern(rule.pattern, rule.isRegex) !== null) continue;
    compiled.push({ rule: { ...rule }, regex: buildRegex(rule.pattern, rule.isRegex, rule.caseSensitive) });
  }
  return compiled;
}

export interface RuleMatch {
  start: number;
  end: number;
  rule: HighlightRule;
}

/**
 * Non-overlapping custom-rule matches sorted by start. Earlier rules win:
 * a later rule's match overlapping an already accepted one is dropped.
 */
export function findRuleMatches(text: string, compiled: readonly CompiledHighlightRule[]): RuleMatch[] {
  const accepted: RuleMatch[] = [];
  for (const { rule, regex } of compiled) {
    regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      if (end === start) {
        regex.lastIndex++;
        continue;
      }
      if (!overlapsAny(accepted, start, end)) insertSorted(accepted, { start, end, rule });
    }
  }
  return accepted;
}

// `list` is sorted by start and non-overlapping.
function overlapsAny(list: RuleMatch[], start: number, end: number): boolean {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].end <= start) lo = mid + 1;
    else hi = mid;
  }
  return lo < list.length && list[lo].start < end;
}

function insertSorted(list: RuleMatch[], item: RuleMatch): void {
  let i = list.length;
  while (i > 0 && list[i - 1].start > item.start) i--;
  list.splice(i, 0, item);
}

export interface PreviewSegment {
  text: string;
  rule: HighlightRule | null;
}

/** Splits text into plain and rule-matched segments (for UI previews). */
export function segmentByRules(text: string, compiled: readonly CompiledHighlightRule[]): PreviewSegment[] {
  const segments: PreviewSegment[] = [];
  let pos = 0;
  for (const m of findRuleMatches(text, compiled)) {
    if (m.start > pos) segments.push({ text: text.slice(pos, m.start), rule: null });
    segments.push({ text: text.slice(m.start, m.end), rule: m.rule });
    pos = m.end;
  }
  if (pos < text.length) segments.push({ text: text.slice(pos), rule: null });
  return segments;
}
