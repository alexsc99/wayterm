import { describe, expect, it } from 'vitest';
import type { SSHHost, SSHSession } from '../src/types';
import { currentHost, productionNames, quoteNames } from '../src/utils/hostMarks';

const host = (id: string, extra: Partial<SSHHost> = {}): SSHHost =>
  ({ id, label: '', hostname: `${id}.example.com`, port: 22, username: 'root', authType: 'password', ...extra }) as SSHHost;
const tab = (tabHost?: SSHHost): SSHSession => ({ id: `s-${tabHost?.id}`, type: tabHost ? 'ssh' : 'local', host: tabHost, connected: true, title: 'x' });

describe('currentHost', () => {
  it('is the saved host, not the copy of the tab', () => {
    const edited = host('web', { isProduction: true });
    expect(currentHost(tab(host('web')), [host('db'), edited])).toBe(edited);
  });

  it('is the copy of the tab once the host is deleted', () => {
    const deleted = host('web', { isProduction: true });
    expect(currentHost(tab(deleted), [host('db')])).toBe(deleted);
  });

  it('does not exist for a tab without a host', () => {
    expect(currentHost(tab(), [host('db')])).toBeUndefined();
  });
});

describe('productionNames', () => {
  it('names every production server once, by its present mark', () => {
    const [web, db, test] = [host('web', { label: 'Web' }), host('db'), host('test', { isProduction: true })];
    const hosts = [{ ...web, isProduction: true }, { ...db, isProduction: true }, { ...test, isProduction: false }];
    expect(productionNames([tab(web), tab(), tab(db), tab(web), tab(test)], hosts)).toEqual(['Web', 'db.example.com']);
  });

  it('is empty without one', () => {
    expect(productionNames([tab(host('web'))], [])).toEqual([]);
  });
});

describe('quoteNames', () => {
  it('reads like a sentence', () => {
    expect(quoteNames([])).toBe('');
    expect(quoteNames(['a'])).toBe('„a“');
    expect(quoteNames(['a', 'b'])).toBe('„a“ und „b“');
    expect(quoteNames(['a', 'b', 'c', 'd', 'e'])).toBe('„a“, „b“, „c“, „d“ und „e“');
  });

  it('shortens long lists', () => {
    expect(quoteNames(['a', 'b', 'c', 'd', 'e', 'f'])).toBe('„a“, „b“, „c“, „d“ und 2 weitere');
  });
});
