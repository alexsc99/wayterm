import { describe, expect, it, vi } from 'vitest';
import { SyntaxHighlighterSession } from '../src/utils/terminalColors';
import type { HighlightRule } from '../src/utils/highlightRules';

const ERROR_HL = '\x1b[1;91mERROR\x1b[39;22m';
const encoder = new TextEncoder();

function run(chunks: Array<string | Uint8Array>, enabled = true): string[] {
  const session = new SyntaxHighlighterSession();
  return chunks.map((chunk) => session.process(chunk, enabled));
}

describe('SyntaxHighlighterSession', () => {
  it('highlights plain tokens when enabled', () => {
    expect(run(['disk ERROR here'])).toEqual([`disk ${ERROR_HL} here`]);
  });

  it('passes text through unchanged when disabled', () => {
    const text = 'ERROR at 10.0.0.1 on 2026-11-19 via https://example.com /etc/hosts 50%\r\n';
    expect(run([text], false)).toEqual([text]);
  });

  it('passes byte chunks through unchanged when disabled', () => {
    const text = 'FAILED: Grüße € 😀 WARNING\r\n';
    expect(run([encoder.encode(text)], false).join('')).toBe(text);
  });

  it('holds back a lone ESC at a chunk boundary', () => {
    expect(run(['abc\x1b', '[0m ERROR'])).toEqual(['abc', `\x1b[0m ${ERROR_HL}`]);
  });

  it('tracks SGR colors split across chunks and skips already-colored text', () => {
    const out = run(['ls \x1b[3', '1mERROR\x1b[0', 'm then ERROR']);
    expect(out[0]).toBe('ls ');
    expect(out[1]).toBe('\x1b[31mERROR');
    expect(out[2]).toBe(`\x1b[0m then ${ERROR_HL}`);
  });

  it('bypasses the alternate screen even when the switch is split', () => {
    const out = run(['\x1b[?10', '49h ERROR vim', '\x1b[?1049l ERROR']);
    expect(out[0]).toBe('');
    expect(out[1]).toBe('\x1b[?1049h ERROR vim');
    expect(out[2]).toBe(`\x1b[?1049l ${ERROR_HL}`);
  });

  it('never highlights inside an OSC sequence split across chunks', () => {
    const out = run(['\x1b]0;ERROR title', ' more\x1b', '\\ ERROR']);
    expect(out[0]).toBe('');
    expect(out[1]).toBe('');
    expect(out[2]).toBe(`\x1b]0;ERROR title more\x1b\\ ${ERROR_HL}`);
  });

  it('reassembles escape sequences split at every possible position', () => {
    const text = 'a \x1b[1;32mok\x1b[0m b \x1b]2;t\x07 c \x1b(B d';
    for (let cut = 1; cut < text.length; cut++) {
      expect(run([text.slice(0, cut), text.slice(cut)], false).join('')).toBe(text);
    }
  });

  it('decodes UTF-8 multi-byte characters split across byte chunks', () => {
    const bytes = encoder.encode('Grüße ');
    // 'ü' is 0xC3 0xBC; cut between its two bytes.
    const cut = encoder.encode('Gr').length + 1;
    const out = run([bytes.slice(0, cut), bytes.slice(cut), encoder.encode('ERROR')]);
    expect(out).toEqual(['Gr', 'üße ', ERROR_HL]);
    expect(out.join('')).not.toContain('\uFFFD');
  });

  it('decodes every split of 2-, 3- and 4-byte sequences without replacement characters', () => {
    const text = 'ä€😀 ERROR';
    const bytes = encoder.encode(text);
    for (let cut = 1; cut < bytes.length; cut++) {
      const out = run([bytes.slice(0, cut), bytes.slice(cut)], false).join('');
      expect(out).toBe(text);
    }
  });

  it('highlights a token that follows a split multi-byte character', () => {
    const bytes = encoder.encode('€ ERROR');
    const out = run([bytes.slice(0, 2), bytes.slice(2)]);
    expect(out).toEqual(['', `€ ${ERROR_HL}`]);
  });
});

let ruleCounter = 0;
function rule(partial: Partial<HighlightRule> & { pattern: string }): HighlightRule {
  return {
    id: `r${++ruleCounter}`,
    isRegex: false,
    caseSensitive: false,
    style: 'red',
    bold: false,
    enabled: true,
    notify: false,
    ...partial,
  };
}

const RED = (s: string) => `\x1b[91m${s}\x1b[39m`;
const GREEN = (s: string) => `\x1b[92m${s}\x1b[39m`;

describe('SyntaxHighlighterSession custom rules', () => {
  it('changes nothing when no rules are set or rules are cleared', () => {
    const text = 'disk ERROR at 10.0.0.1 /etc/hosts\r\n';
    const plain = new SyntaxHighlighterSession().process(text, true);
    const session = new SyntaxHighlighterSession();
    session.setRules([rule({ pattern: 'disk' })]);
    session.setRules([]);
    expect(session.process(text, true)).toBe(plain);
  });

  it('colours custom matches and keeps built-ins elsewhere', () => {
    const session = new SyntaxHighlighterSession();
    session.setRules([rule({ pattern: 'deploy done' })]);
    expect(session.process('deploy done ERROR', true)).toBe(`${RED('deploy done')} ${ERROR_HL}`);
  });

  it('custom rules take priority over overlapping built-in tokens', () => {
    const session = new SyntaxHighlighterSession();
    session.setRules([rule({ pattern: 'ERROR 42', style: 'green' })]);
    expect(session.process('x ERROR 42 y ERROR', true)).toBe(`x ${GREEN('ERROR 42')} y ${ERROR_HL}`);
  });

  it('drops a built-in token partially overlapped by a custom match', () => {
    const session = new SyntaxHighlighterSession();
    session.setRules([rule({ pattern: '0.0.1 ', style: 'green' })]);
    expect(session.process('ip 10.0.0.1 ok', true)).toBe(`ip 10.${GREEN('0.0.1 ')}ok`);
  });

  it('earlier rules win over later ones', () => {
    const session = new SyntaxHighlighterSession();
    session.setRules([rule({ pattern: 'foo', style: 'green' }), rule({ pattern: 'foobar', style: 'red' })]);
    expect(session.process('foobar', true)).toBe(`${GREEN('foo')}bar`);

    session.setRules([rule({ pattern: 'foobar', style: 'red' }), rule({ pattern: 'foo', style: 'green' })]);
    expect(session.process('foobar foo', true)).toBe(`${RED('foobar')} ${GREEN('foo')}`);
  });

  it('respects case sensitivity', () => {
    const session = new SyntaxHighlighterSession();
    session.setRules([rule({ pattern: 'Alarm', caseSensitive: true })]);
    expect(session.process('alarm Alarm', true)).toBe(`alarm ${RED('Alarm')}`);

    session.setRules([rule({ pattern: 'Alarm' })]);
    expect(session.process('alarm ALARM', true)).toBe(`${RED('alarm')} ${RED('ALARM')}`);
  });

  it('supports regex rules and bold styling', () => {
    const session = new SyntaxHighlighterSession();
    session.setRules([rule({ pattern: 'job-\\d+', isRegex: true, bold: true, style: 'bg-red' })]);
    expect(session.process('run job-17 now', true)).toBe('run \x1b[1m\x1b[41;97mjob-17\x1b[49;39m\x1b[22m now');
  });

  it('colours single-character segments when a rule matches', () => {
    const session = new SyntaxHighlighterSession();
    session.setRules([rule({ pattern: '#' })]);
    expect(session.process('#', true)).toBe(RED('#'));
  });

  it('ignores disabled and invalid rules', () => {
    const session = new SyntaxHighlighterSession();
    const onTrigger = vi.fn();
    session.setTriggerHandler(onTrigger);
    session.setRules([
      rule({ pattern: 'foo', enabled: false, notify: true }),
      rule({ pattern: '(', isRegex: true }),
    ]);
    expect(session.process('foo (', true)).toBe('foo (');
    expect(onTrigger).not.toHaveBeenCalled();
  });

  it('does not style when disabled, explicitly coloured or in the alt screen', () => {
    const session = new SyntaxHighlighterSession();
    session.setRules([rule({ pattern: 'foo' })]);
    expect(session.process('foo', false)).toBe('foo');
    expect(session.process('\x1b[31mfoo\x1b[0m', true)).toBe('\x1b[31mfoo\x1b[0m');
    expect(session.process('\x1b[?1049hfoo\x1b[?1049l', true)).toBe('\x1b[?1049hfoo\x1b[?1049l');
  });
});

describe('SyntaxHighlighterSession triggers', () => {
  it('fires for notify rules even when highlighting is disabled or text is coloured', () => {
    const onTrigger = vi.fn();
    const session = new SyntaxHighlighterSession({ onTrigger });
    const r = rule({ pattern: 'build finished', notify: true });
    session.setRules([r]);

    expect(session.process('Build Finished\r\n', false)).toBe('Build Finished\r\n');
    expect(onTrigger).toHaveBeenCalledTimes(1);
    expect(onTrigger).toHaveBeenLastCalledWith(expect.objectContaining({ id: r.id }), 'Build Finished');

    session.process('\x1b[32mbuild finished\x1b[0m', true);
    expect(onTrigger).toHaveBeenCalledTimes(2);
  });

  it('does not fire in the alternate screen', () => {
    const onTrigger = vi.fn();
    const session = new SyntaxHighlighterSession({ onTrigger });
    session.setRules([rule({ pattern: 'alarm', notify: true })]);
    session.process('\x1b[?1049h alarm', true);
    session.process('alarm again', true);
    expect(onTrigger).not.toHaveBeenCalled();
    session.process('\x1b[?1049l alarm', true);
    expect(onTrigger).toHaveBeenCalledTimes(1);
  });

  it('fires at most once per rule per process() call', () => {
    const onTrigger = vi.fn();
    const session = new SyntaxHighlighterSession({ onTrigger });
    session.setRules([rule({ pattern: 'ping', notify: true }), rule({ pattern: 'pong', notify: true })]);
    session.process('ping ping \x1b[1mping\x1b[0m pong pong', true);
    expect(onTrigger.mock.calls.map((c) => c[1])).toEqual(['ping', 'pong']);
    session.process('ping', true);
    expect(onTrigger).toHaveBeenCalledTimes(3);
  });

  it('fires even when an earlier rule claims the styled text', () => {
    const onTrigger = vi.fn();
    const session = new SyntaxHighlighterSession({ onTrigger });
    session.setRules([rule({ pattern: 'disk full' }), rule({ pattern: 'full', notify: true })]);
    session.process('disk full', true);
    expect(onTrigger).toHaveBeenCalledWith(expect.objectContaining({ pattern: 'full' }), 'full');
  });

  it('ignores rules without notify and works without a handler', () => {
    const onTrigger = vi.fn();
    const session = new SyntaxHighlighterSession({ onTrigger });
    session.setRules([rule({ pattern: 'quiet' })]);
    session.process('quiet', true);
    expect(onTrigger).not.toHaveBeenCalled();

    session.setTriggerHandler(null);
    session.setRules([rule({ pattern: 'loud', notify: true })]);
    expect(session.process('loud', true)).toBe(RED('loud'));
  });

  it('keeps output intact when the handler throws', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const session = new SyntaxHighlighterSession({
      onTrigger: () => {
        throw new Error('boom');
      },
    });
    session.setRules([rule({ pattern: 'x1', notify: true })]);
    expect(session.process('x1', false)).toBe('x1');
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});
