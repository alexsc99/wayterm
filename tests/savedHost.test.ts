import { describe, expect, it } from 'vitest';
import type { SSHHost } from '../src/types';
import { hasSameLogin, savedVersion } from '../src/utils/savedHost';

const web: SSHHost = { id: 'web', label: 'Web', hostname: 'web.test', port: 22, username: 'alex', authType: 'password', createdAt: 1 };
const entered: SSHHost = { ...web, password: 'getippt', jumpSecrets: { tor: { password: 'x', server: 'alex@tor.test:22' } } };

describe('a host that was edited after it was chosen', () => {
  it('gets its new name and marks and keeps what was entered', () => {
    const saved = { ...web, label: 'Web 1', isProduction: true };
    expect(savedVersion(entered, [saved])).toEqual({ ...entered, label: 'Web 1', isProduction: true });
    expect(hasSameLogin(savedVersion(entered, [saved]), entered)).toBe(true);
  });

  it('prefers a secret that was saved since', () => {
    expect(savedVersion(entered, [{ ...web, password: 'neu' }]).password).toBe('neu');
  });

  it.each<Partial<SSHHost>>([
    { hostname: 'neu.test' }, { port: 2222 }, { username: 'root' }, { authType: 'key' }, { keyPath: '~/.ssh/neu' }, { jumpHostId: 'tor' }, { proxyCommand: 'nc %h %p' },
  ])('hands no secret to another login: %j', (change) => {
    const saved = { ...web, ...change };
    expect(hasSameLogin(saved, entered)).toBe(false);
    expect(savedVersion(entered, [saved])).toBe(saved);
  });

  it('stays usable after it was deleted', () => {
    expect(savedVersion(entered, [{ ...web, id: 'mail' }])).toBe(entered);
  });

  it('is the same one no matter how it is written', () => {
    expect(hasSameLogin(web, { ...web, hostname: ' WEB.test', keyPath: '', proxyCommand: undefined, group: 'Neu' })).toBe(true);
    expect(hasSameLogin(web, { ...web, id: 'mail' })).toBe(false);
  });
});
