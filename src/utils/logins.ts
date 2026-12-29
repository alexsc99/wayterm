import type { SavedLogin, SSHHost, SSHKeyFile } from '../types';
import { compareNames } from './hostGroups';

/** The hosts file cuts longer names off. */
export const MAX_LOGIN_NAME_LENGTH = 60;

export const sortLogins = (logins: readonly SavedLogin[]): SavedLogin[] => [...logins].sort((a, b) => compareNames(a.name, b.name));

/** The login of a host. None if it is gone: the host then has data of its own. */
export const findLogin = (logins: readonly SavedLogin[], { loginId }: Partial<Pick<SSHHost, 'loginId'>>): SavedLogin | undefined =>
  logins.find(({ id }) => id === loginId);

/** Name of the key a host or login uses. */
export const keyName = (keyPath: string | undefined, keys: readonly SSHKeyFile[]): string =>
  keys.find(({ path }) => path === keyPath)?.name ?? (keyPath?.split(/[\\/]/).pop() || 'SSH-Key');

/** How the login gets in, in a few words. */
export function describeLogin({ authType, keyPath, hasSecret, isUnreadable }: SavedLogin, keys: readonly SSHKeyFile[]): string {
  if (isUnreadable) return authType === 'key' ? 'Passphrase nicht lesbar, gib sie neu ein' : 'Passwort nicht lesbar, gib es neu ein';
  if (authType === 'key') return `Key: ${keyName(keyPath, keys)}`;
  return hasSecret ? 'Passwort gespeichert' : 'Passwortabfrage bei Verbindung';
}

/** Form of a login or of a host with data of its own. */
export type LoginDraft = Pick<SSHHost, 'username' | 'authType' | 'password' | 'keyPath' | 'passphrase'>;

/** Hosts with data of their own that log in exactly like this: the login can take their place without a loss. */
export function hostsWithSameData(hosts: readonly SSHHost[], logins: readonly SavedLogin[], draft: LoginDraft): SSHHost[] {
  const username = draft.username.trim();
  return hosts.filter((host) => {
    if (findLogin(logins, host) || host.username !== username || host.authType !== draft.authType) return false;
    // A key beside the password, or the other way round, is there for something, and the login would not have it.
    if (draft.authType === 'password') return !!draft.password && host.password === draft.password && !host.keyPath && !host.passphrase;
    return host.keyPath === draft.keyPath && (host.passphrase || '') === (draft.passphrase || '') && !host.password;
  });
}

/**
 * Hosts that get the login or, without one, leave theirs with a copy of its data. Those that have it already are left out.
 */
export const assignLogin = (hosts: readonly SSHHost[], ids: readonly string[], loginId: string | undefined): SSHHost[] =>
  hosts.filter((host) => ids.includes(host.id) && host.loginId !== loginId).map((host) => ({ ...host, loginId }));

/**
 * What changes in the form of a host with another choice. The form of a host with a login holds the secret of that, which
 * does not become its own just because it leaves the login. If the login is gone, the secret is its own already.
 */
export function chooseLogin(
  form: Partial<SSHHost>, opened: SSHHost | null, loginId: string | undefined, logins: readonly SavedLogin[]
): Partial<SSHHost> {
  const isLeaving = form.loginId !== undefined && form.loginId === opened?.loginId && findLogin(logins, form) !== undefined;
  return { loginId, ...(isLeaving ? { password: '', passphrase: '' } : {}) };
}
