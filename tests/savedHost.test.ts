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

  it('has the data of its login, whatever that had when it was chosen', () => {
    const chosen = { ...web, loginId: 'admin', password: 'alt', jumpSecrets: entered.jumpSecrets };
    const saved = { ...web, loginId: 'admin', password: 'neu', label: 'Web 1' };
    expect(savedVersion(chosen, [saved])).toEqual({ ...saved, jumpSecrets: entered.jumpSecrets });
  });

  it('keeps a password that was typed for this server alone, although it uses a login', () => {
    const saved = { ...web, loginId: 'admin', password: 'gemeinsam', label: 'Web 1' };
    const { loginId, ...rest } = savedVersion(entered, [saved]);
    expect([loginId, rest]).toEqual([undefined, { ...entered, label: 'Web 1' }]);
    // Saved to the login since, so it is that of the login.
    expect(savedVersion(entered, [{ ...saved, password: 'getippt' }]).loginId).toBe('admin');
    // Nothing was typed.
    expect(savedVersion(web, [saved])).toEqual({ ...saved, jumpSecrets: undefined });
  });

  it('is the same one no matter how it is written', () => {
    expect(hasSameLogin(web, { ...web, hostname: ' WEB.test', keyPath: '', proxyCommand: undefined, group: 'Neu' })).toBe(true);
    expect(hasSameLogin(web, { ...web, id: 'mail' })).toBe(false);
  });
});
