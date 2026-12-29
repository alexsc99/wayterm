import type { SSHHost } from '../types';
import { serverAddress, withCurrentLogin } from './credentials';

/** Whether a host still leads to the same account on the same server, in the same way. */
export const hasSameLogin = (a: SSHHost, b: SSHHost): boolean =>
  a.id === b.id &&
  serverAddress(a) === serverAddress(b) &&
  a.authType === b.authType &&
  (['keyPath', 'proxyCommand', 'jumpHostId'] as const).every((field) => (a[field] || '') === (b[field] || ''));

/**
 * A host that was chosen earlier, as it is saved by now. It keeps what the user has entered for its server, which no
 * other server may get. Without a saved version, because it was deleted, it stays as it is.
 */
export function savedVersion(chosen: SSHHost, hosts: readonly SSHHost[]): SSHHost {
  const saved = hosts.find(({ id }) => id === chosen.id);
  if (!saved) return chosen;
  if (!hasSameLogin(saved, chosen)) return saved;
  const { password, passphrase, jumpSecrets } = chosen;
  if (saved.loginId) {
    if (chosen.loginId || !(password || passphrase)) return { ...saved, jumpSecrets };
    // What was typed for this server alone goes before that of the login, which may be right for all others.
    return withCurrentLogin({ ...saved, loginId: undefined, password, passphrase, jumpSecrets }, hosts);
  }
  return { ...saved, password: saved.password || password, passphrase: saved.passphrase || passphrase, jumpSecrets };
}
