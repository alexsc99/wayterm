import { describe, expect, it } from 'vitest';
import { DEFAULT_SNIPPETS, extractSnippetVariables, fillSnippetTemplate } from '../src/utils/snippets';

describe('extractSnippetVariables', () => {
  it('returns an empty list without placeholders', () => {
    expect(extractSnippetVariables('ls -la')).toEqual([]);
  });

  it('extracts names and defaults in first-occurrence order', () => {
    expect(extractSnippetVariables('tail -n {{lines:50}} {{file}}')).toEqual([
      { name: 'lines', defaultValue: '50' },
      { name: 'file', defaultValue: '' },
    ]);
  });

  it('deduplicates by name and keeps the first default', () => {
    expect(extractSnippetVariables('{{host:a}} {{port}} {{host:b}} {{port:22}}')).toEqual([
      { name: 'host', defaultValue: 'a' },
      { name: 'port', defaultValue: '22' },
    ]);
  });

  it('trims whitespace inside the braces', () => {
    expect(extractSnippetVariables('echo {{  name  }} {{ dir : /tmp }}')).toEqual([
      { name: 'name', defaultValue: '' },
      { name: 'dir', defaultValue: '/tmp' },
    ]);
  });

  it('accepts underscores, digits and dashes in names', () => {
    expect(extractSnippetVariables('{{_a1-b_c}}')).toEqual([{ name: '_a1-b_c', defaultValue: '' }]);
  });

  it('keeps defaults containing colons', () => {
    expect(extractSnippetVariables('curl {{url:http://localhost:8080}}')).toEqual([
      { name: 'url', defaultValue: 'http://localhost:8080' },
    ]);
  });

  it('ignores malformed or invalid placeholders', () => {
    expect(extractSnippetVariables('{{name} {name}} {{ }} {{1abc}} {{a b}} {{.Names}} {{open')).toEqual([]);
  });

  it('does not treat docker Go templates in default snippets as placeholders', () => {
    for (const snippet of DEFAULT_SNIPPETS) {
      expect(extractSnippetVariables(snippet.command)).toEqual([]);
    }
  });
});

describe('fillSnippetTemplate', () => {
  it('replaces every occurrence', () => {
    expect(fillSnippetTemplate('ping {{host}} && ssh {{ host }}', { host: 'srv1' })).toBe('ping srv1 && ssh srv1');
  });

  it('uses defaults or empty strings for missing values', () => {
    expect(fillSnippetTemplate('tail -n {{lines:50}} {{file}}', {})).toBe('tail -n 50 ');
  });

  it('uses the first default for later occurrences without value', () => {
    expect(fillSnippetTemplate('{{a}}-{{a:x}}', {})).toBe('x-x');
  });

  it('prefers provided values, including empty strings, over defaults', () => {
    expect(fillSnippetTemplate('{{lines:50}}|{{n:1}}', { lines: '10', n: '' })).toBe('10|');
  });

  it('inserts values verbatim and leaves malformed braces literal', () => {
    expect(fillSnippetTemplate('echo {{msg}} {{.Names}} {x}', { msg: "'$HOME' {{msg}}" })).toBe(
      "echo '$HOME' {{msg}} {{.Names}} {x}"
    );
  });

  it('ignores inherited object properties', () => {
    expect(fillSnippetTemplate('{{toString:t}}', {})).toBe('t');
  });
});
