import type { WithCredentials } from '../hooks/useLoginDialogs';
import type { SSHHost } from '../types';
import { KEY_FILE_MISSING, LOGIN_REJECTED, PASSWORD_MISSING, splitServerText } from './credentials';

/** How the login with a key went that has just been put on the server. */
export type LoginCheck =
  /** Without the password. */
  | { state: 'works' }
  /** The server has accepted the key and wants the password as well. */
  | { state: 'needsPassword' }
  | { state: 'rejected'; serverText?: string }
  /** Nobody knows, e.g. because the server is out of reach. */
  | { state: 'failed'; message: string }
  /** The user has closed a question of the login. */
  | { state: 'cancelled' };

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** `keyPath` comes from the list of keys and is absolute. In a host it may begin with `~`. */
const isSameKeyFile = (hostPath: string | undefined, keyPath: string): boolean =>
  {
  const home = keyPath.replace(/[\\/]\.ssh[\\/].*$/, '');
  // Windows takes both kinds of slashes.
  const isWindowsPath = keyPath.includes('\\');
  const full = hostPath?.replace(/^~(?=[\\/])/, () => home);
  return (isWindowsPath ? full?.replace(/\//g, '\\') : full) === keyPath;
};

export const usesKey = (host: SSHHost, keyPath: string): boolean => host.authType === 'key' && isSameKeyFile(host.keyPath, keyPath);

/** `host` for a login that has to do with the key and without the password. */
export function keyTestHost(host: SSHHost, keyPath: string): SSHHost {
  const isKeyOfHost = isSameKeyFile(host.keyPath, keyPath);
  return {
    ...host,
    // A passphrase is saved to the host with this id, where it must not replace the one of another key. With a login it
    // would even get to other hosts.
    id: (host.passphrase || host.loginId) && !isKeyOfHost ? `${host.id}:key-test` : host.id,
    loginId: undefined,
    authType: 'key',
    onlyOwnKey: true,
    password: undefined,
    passphrase: isKeyOfHost ? host.passphrase : undefined,
    keyPath,
  };
}

/**
 * `host` with the key as its login. The password stays, it is there for `sudo` as well. `passphrase`: opens the key. The
 * key is only on this one server, so the host does not share the login of others any more.
 */
export const hostWithKey = (host: SSHHost, keyPath: string, passphrase?: string): SSHHost => ({
  ...host,
  loginId: undefined,
  authType: 'key',
  keyPath,
  passphrase: isSameKeyFile(host.keyPath, keyPath) || host.passphrase === passphrase ? host.passphrase : undefined,
});

/**
 * What the error of a login test says about the key. Null if it says nothing, or if something else is missing that
 * the user can be asked for: the passphrase or the login to a jump host. The password would hide the answer.
 */
export function judgeLoginError(error: string): LoginCheck | null {
  const { message, serverText } = splitServerText(error);
  if (message.startsWith('Jump-Host ')) return null;
  if (message.includes(PASSWORD_MISSING)) return { state: 'needsPassword' };
  if (message.includes(LOGIN_REJECTED)) return { state: 'rejected', serverText };
  if (message.includes(KEY_FILE_MISSING)) return { state: 'failed', message: 'Die Schlüsseldatei gibt es nicht mehr.' };
  return null;
}

/**
 * Logs in with the key, asking for its passphrase if it has one. `passphrase` is the one that has opened it, and goes
 * to `hostWithKey`.
 */
export async function testKeyLogin(host: SSHHost, keyPath: string, { withCredentials, testLogin, signal }: {
  withCredentials: WithCredentials;
  testLogin: (host: SSHHost) => Promise<void>;
  signal: AbortSignal;
}): Promise<{ check: LoginCheck; passphrase?: string }> {
  let check: LoginCheck = { state: 'cancelled' };
  let passphrase: string | undefined;
  try {
    await withCredentials(keyTestHost(host, keyPath), async (current) => {
      if (signal.aborted) return null;
      passphrase = current.passphrase;
      try {
        await testLogin(current);
        check = { state: 'works' };
      } catch (error) {
        const judged = judgeLoginError(messageOf(error));
        if (!judged) throw error;
        check = judged;
        // The passphrase would be saved to a host that does not get the key.
        if (judged.state !== 'needsPassword') return null;
      }
      return true;
    }, signal);
  } catch (error) {
    check = { state: 'failed', message: messageOf(error) };
  }
  return { check, passphrase };
}
