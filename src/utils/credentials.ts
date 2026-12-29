import type { LoginProof, LoginSecret, SavedLogin, SSHHost } from '../types';

export type SecretKind = 'password' | 'passphrase';

export interface SecretRequest {
  /** Host whose login needs the secret: the target itself or a jump host on the way to it. */
  host: SSHHost;
  target: SSHHost;
  kind: SecretKind;
  /** The login failed; false if only the password is missing. */
  rejected: boolean;
  /** What the server has said about it. */
  serverText?: string;
  /** Nothing was rejected, there is just no key any more. */
  isKeyFileMissing?: boolean;
  /** This server has not even got the stored password, because others have refused it. */
  isHeldBack?: boolean;
  /** Several servers have refused the password of the login, and none is known where it is right. */
  isLoginWrong?: boolean;
  /** The server has refused what the user has typed. */
  isRepeated?: boolean;
  /** What they have chosen for that. */
  formerSave?: SecretAnswer['save'];
  /** There is no such host, e.g. while a key is being tested, or it is another server by now, so nothing can be saved to it. */
  isUnsaved?: boolean;
  /** What is saved while the question is open: only something else is worth another try. */
  storedSecret?: string;
  /** The saved login that the host uses, and how many hosts do. */
  login?: SavedLogin;
  loginHostCount?: number;
}

export interface SecretAnswer {
  secret: string;
  /** `true`: to the host, `'login'`: to the login it uses, for all hosts with that. */
  save: boolean | 'login';
}

/**
 * Whether the login is the place for the secret. A password that a server wants instead of the shared key is only for that
 * server, and so is the passphrase of another key.
 */
export const isSecretOfLogin = ({ kind, login, host }: Pick<SecretRequest, 'kind' | 'login' | 'host'>): boolean => {
  if (!login) return false;
  return kind === 'password' ? login.authType === 'password' : login.authType === 'key' && login.keyPath === host.keyPath;
};

// By these texts the app recognises how a connection attempt has ended. They may be in the middle of a message:
// jump hosts put something in front of it, and the last words of the server can follow.

/** Nothing was refused, the password is just not there. */
export const PASSWORD_MISSING = 'Authentifizierung fehlgeschlagen: Passwort erforderlich.';
export const PASSPHRASE_NEEDED = 'Authentifizierung fehlgeschlagen: Passphrase für privaten Schlüssel erforderlich oder ungültig.';
export const LOGIN_REJECTED = 'Authentifizierung fehlgeschlagen: Der Server hat die Anmeldedaten abgelehnt. Bitte überprüfe Passwort, Benutzername oder SSH-Key.';
/** Follows the path of the key file. The password of the account may still be a way in. */
export const KEY_FILE_MISSING = 'gibt es nicht, und der ssh-agent hält keinen Schlüssel.';
/** An automatic attempt has reached a point where it would have to ask the user. */
export const LOGIN_REQUIRED = 'Für die Anmeldung wirst du gebraucht.';
/**
 * The stored password was not sent: other servers have refused it, and every further refusal could lock the account.
 * An automatic attempt waits for the user then, and they are asked for the right one.
 */
export const LOGIN_HELD_BACK = 'Authentifizierung fehlgeschlagen: Andere Server haben diese Zugangsdaten abgelehnt.';
export const HOST_KEY_UNCONFIRMED = 'Den Host-Schlüssel musst du erst bestätigen.';
/** The user has closed the dialog of the login: no error worth a message. */
export const LOGIN_CANCELLED = 'Anmeldung abgebrochen.';

const MAX_SERVER_TEXT_LENGTH = 300;

/** Adds the last words of the server to a message of Wayterm, marked as such. */
export function withServerText(message: string, text: string): string {
  // Its quotation marks could end ours.
  const words = text.replace(/\s+/g, ' ').replace(/[„“”]/g, '"').trim();
  const shown = words.length > MAX_SERVER_TEXT_LENGTH ? `${words.slice(0, MAX_SERVER_TEXT_LENGTH)}…` : words;
  return shown ? `${message} Nachricht des Servers: „${shown}“` : message;
}

/** Takes them apart again. */
export function splitServerText(message: string): { message: string; serverText?: string } {
  const [ownWords, serverText] = message.split(/ Nachricht des Servers: „(.*)“$/s);
  return { message: ownWords, serverText };
}

/** Only our own words count. A server could say anything, also one of these texts. */
const includesAny = (message: string, ...texts: string[]): boolean => {
  const { message: ownWords } = splitServerText(message);
  return texts.some((text) => ownWords.includes(text));
};

/** The server knows the password or key and does not want it, so the same again would only lock the account. */
export const isLoginRejected = (message: string): boolean => includesAny(message, LOGIN_REJECTED);

export const isLoginHeldBack = (message: string): boolean => includesAny(message, LOGIN_HELD_BACK);

/** Rejected or missing credentials: trying again only helps with other input. */
export const isAuthError = (message: string): boolean =>
  includesAny(message, PASSWORD_MISSING, PASSPHRASE_NEEDED, LOGIN_REJECTED, KEY_FILE_MISSING, LOGIN_HELD_BACK);

/** Refused or unconfirmed host key: only the user can decide about it, so nothing may be retried on its own. */
export const isHostKeyError = (message: string): boolean => includesAny(message, 'Host-Schlüssel', 'Host-Key');

/** The server has another key than the one that is trusted, which may be an attack. */
export const isHostKeyChanged = (message: string): boolean => isHostKeyError(message) && includesAny(message, 'hat sich geändert.');

/** An automatic attempt that has to wait until the user starts one. */
export const isLoginRequired = (message: string): boolean =>
  includesAny(message, LOGIN_REQUIRED, HOST_KEY_UNCONFIRMED, LOGIN_HELD_BACK);

export const isLoginCancelled = (message: string): boolean => includesAny(message, LOGIN_CANCELLED);

export function describeHost(host: SSHHost): string {
  return host.label && host.label !== host.hostname ? `„${host.label}“ (${host.hostname})` : `„${host.hostname}“`;
}

/** Starts every error message of a jump host; tells the app which of the logins failed. */
export const jumpHostErrorPrefix = (jumpHost: SSHHost): string => `Jump-Host ${describeHost(jumpHost)}: `;

/** Account and server that a password belongs to. */
export const serverAddress = ({ username, hostname, port }: Pick<SSHHost, 'username' | 'hostname' | 'port'>): string =>
  `${username}@${hostname.trim().toLowerCase()}:${port || 22}`;

/** `jumpHost` with the secrets entered for it on the way to `target`, unless it is another server by now. */
export function withJumpSecrets(jumpHost: SSHHost, target: SSHHost): SSHHost {
  const entered = target.jumpSecrets?.[jumpHost.id];
  if (entered?.server !== serverAddress(jumpHost)) return jumpHost;
  const { password = jumpHost.password, passphrase = jumpHost.passphrase } = entered;
  return { ...jumpHost, loginId: undefined, password, passphrase };
}

/** Whether both lead to the same machine. A private address alone does not tell that, the way to it does. */
export function isSameServer(a: SSHHost, b: SSHHost, hosts: readonly SSHHost[]): boolean {
  // Without its jump host a host connects directly.
  const placeOf = ({ hostname, port, jumpHostId, proxyCommand }: SSHHost): string =>
    JSON.stringify([hostname.trim().toLowerCase(), port || 22, hosts.find(({ id }) => id === jumpHostId)?.id, proxyCommand || undefined]);
  return placeOf(a) === placeOf(b);
}

/** What a host gets from its login. */
export const LOGIN_FIELDS = ['username', 'authType', 'password', 'keyPath', 'passphrase'] as const;

const hasSameLoginData = (a: SSHHost, b: SSHHost): boolean =>
  LOGIN_FIELDS.every((field) => (a[field] || undefined) === (b[field] || undefined));

/** What was typed for a jump host is that of its login as soon as it is saved there, and changes with it. */
function withoutSavedJumpSecrets(host: SSHHost, hosts: readonly SSHHost[]): SSHHost {
  const all = Object.entries(host.jumpSecrets ?? {});
  const typed = all.filter(([id, { server, password, passphrase }]) => {
    const jumpHost = hosts.find((other) => other.id === id);
    const isSaved = jumpHost?.loginId !== undefined && serverAddress(jumpHost) === server &&
      (password ?? jumpHost.password) === jumpHost.password && (passphrase ?? jumpHost.passphrase) === jumpHost.passphrase;
    return !isSaved;
  });
  return typed.length === all.length ? host : { ...host, jumpSecrets: typed.length > 0 ? Object.fromEntries(typed) : undefined };
}

/** The host as it is saved, unless it is another server by now: a tab stays with the one that it was opened for. */
const findSaved = (host: SSHHost, hosts: readonly SSHHost[]): SSHHost | undefined =>
  hosts.find((other) => other.id === host.id && isSameServer(other, host, hosts));

/**
 * A copy of a host with the data its login has by now, or the same object if nothing is new. A copy without a login has a
 * secret that was typed. It keeps that until it is saved to the login: from then on it is that of the login.
 */
export function withCurrentLogin(copy: SSHHost, hosts: readonly SSHHost[]): SSHHost {
  const host = withoutSavedJumpSecrets(copy, hosts);
  const saved = findSaved(host, hosts);
  if (!saved || (saved.loginId === undefined && host.loginId === undefined)) return host;
  if (hasSameLoginData(saved, host)) return host.loginId === saved.loginId ? host : { ...host, loginId: saved.loginId };
  if (host.loginId === undefined) return host;
  return { ...host, loginId: saved.loginId, ...Object.fromEntries(LOGIN_FIELDS.map((field) => [field, saved[field]])) };
}

/** The same for a tab. As long as it is connected it stays with the account that it is logged in to. */
export function hostOfTab(copy: SSHHost, hosts: readonly SSHHost[], isConnected: boolean): SSHHost {
  const host = withCurrentLogin(copy, hosts);
  return isConnected && host.username !== copy.username ? copy : host;
}

/** A longer way is refused. */
export const MAX_JUMP_HOPS = 5;

/** Hosts to log in to, outermost jump host first, `target` last. Broken references end the list. */
export function loginChain(target: SSHHost, hosts: readonly SSHHost[]): SSHHost[] {
  const chain = [target];
  for (;;) {
    const next = hosts.find((host) => host.id === chain[0].jumpHostId);
    if (!next || chain.some((host) => host.id === next.id)) return chain;
    chain.unshift(withJumpSecrets(next, target));
  }
}

/** Everything that decides whether a login works, including the jump hosts on the way. Only for memory. */
export const accessOf = (host: SSHHost, hosts: readonly SSHHost[]): string =>
  JSON.stringify(loginChain(host, hosts).map((hop) =>
    [hop.id, serverAddress(hop), hop.authType, hop.keyPath, hop.password, hop.passphrase, hop.proxyCommand]));

/** Whether a login that hosts share is needed for the host or on the way there. */
export const needsSharedLogin = (host: SSHHost, hosts: readonly SSHHost[]): boolean =>
  loginChain(host, hosts).some(({ loginId }) => loginId !== undefined);

/**
 * For a tab that waits for the user: its host as it is worth another try, because a login that it needs was changed.
 * `former` are the hosts as they were before.
 */
export function hostToRetry(copy: SSHHost, former: readonly SSHHost[], hosts: readonly SSHHost[]): SSHHost | undefined {
  const host = withCurrentLogin(copy, hosts);
  return needsSharedLogin(host, hosts) && accessOf(host, hosts) !== accessOf(copy, former) ? host : undefined;
}

export function findFailedLogin(target: SSHHost, hosts: readonly SSHHost[], error: string): SecretRequest {
  const { message, serverText } = splitServerText(error);
  const jumpHost = loginChain(target, hosts)
    .slice(0, -1)
    .find((hop) => message.includes(jumpHostErrorPrefix(hop)));
  return {
    host: jumpHost ?? target,
    target,
    // A server that refuses the key itself can only be entered with the account password.
    kind: message.includes(PASSPHRASE_NEEDED) ? 'passphrase' : 'password',
    rejected: !message.includes(PASSWORD_MISSING),
    serverText,
    isKeyFileMissing: message.includes(KEY_FILE_MISSING),
    isHeldBack: message.includes(LOGIN_HELD_BACK),
  };
}

/** With a typed secret the data is not that of the login any more. */
function withSecret(target: SSHHost, host: SSHHost, secret: Partial<Record<SecretKind, string>>): SSHHost {
  if (host.id === target.id) return { ...target, loginId: undefined, ...secret };
  const server = serverAddress(host);
  const former = target.jumpSecrets?.[host.id];
  return {
    ...target,
    jumpSecrets: { ...target.jumpSecrets, [host.id]: { ...(former?.server === server ? former : {}), ...secret, server } },
  };
}

/** Takes back what was typed for `id`: its login has the right secret by now. */
function withoutTypedSecret(target: SSHHost, id: string, hosts: readonly SSHHost[]): SSHHost {
  if (id !== target.id) return { ...target, jumpSecrets: { ...target.jumpSecrets, [id]: { server: '' } } };
  const saved = findSaved(target, hosts);
  return saved ? withCurrentLogin({ ...target, loginId: saved.loginId }, hosts) : target;
}

/** A secret that is saved as soon as it has worked. */
interface TypedSecret {
  hostId: string;
  /** Account and server it was typed for. */
  server: string;
  kind: SecretKind;
  secret: string;
  typedAt: number;
  /** Login that the host had at that time. */
  loginId?: string;
  /** With a secret of its own the host leaves the login. Not if that is gone, or cannot be read at the moment: then it may come back. */
  isLeaving: boolean;
  /** The login to save it to, as it was at that time: the secret is not for another account or key. Missing: only to the host. */
  login?: SavedLogin;
}

export interface CredentialOptions {
  getHosts: () => SSHHost[];
  /** `'stored'`: the right secret was saved to the login meanwhile. */
  ask: (request: SecretRequest) => Promise<SecretAnswer | 'stored' | null>;
  save: (host: SSHHost) => Promise<unknown>;
  findLogin?: (id: string) => SavedLogin | undefined;
  saveLogin?: (secret: LoginSecret & { typedAt: number }) => Promise<unknown>;
  /** See `SecretRequest`. */
  isLoginWrong?: (loginId: string) => Promise<boolean>;
  /** Keeps other questions about the login back until the returned function is called: the answer may do for them as well. */
  hold?: (loginId: string) => () => void;
  getLoginProof?: (host: SSHHost) => Promise<LoginProof>;
  /** Calls `listener` whenever the user has logged in somewhere, until the returned function is called. */
  onLogin?: (listener: () => void) => () => void;
}

/** First the logins, because a host that leaves one takes a copy of it along. */
async function saveTyped(typed: Iterable<TypedSecret>, { getHosts, save, saveLogin }: CredentialOptions): Promise<void> {
  const inOrder = [...typed].sort((a, b) => Number(!a.login) - Number(!b.login));
  for (const { hostId, server, kind, secret, typedAt, loginId, isLeaving, login } of inOrder) {
    // The stored entry: it may have been edited or deleted since.
    const stored = getHosts().find(({ id }) => id === hostId);
    const isSameLogin = stored?.loginId === undefined || stored.loginId === loginId;
    if (!stored || serverAddress(stored) !== server || !isSameLogin) continue;
    if (login && stored.loginId) {
      const { id, username, authType, keyPath } = login;
      await saveLogin?.({ id, username, authType, keyPath, secret, typedAt });
    } else {
      await save({ ...stored, ...(isLeaving ? { loginId: undefined } : {}), [kind]: secret });
    }
  }
}

/**
 * Runs `connect`, asking for missing or rejected secrets until it succeeds or the user gives up (null).
 * `connect` receives the target completed by the entered secrets and may return null to give up itself.
 * Secrets are saved to the host or login they belong to, and only after they have worked.
 */
export async function connectWithCredentials<T>(
  target: SSHHost, connect: (host: SSHHost) => Promise<T | null>, options: CredentialOptions
): Promise<T | null> {
  const { getHosts, ask, findLogin, isLoginWrong, hold, getLoginProof, onLogin } = options;
  let current = target;
  let release = (): void => {};
  /** Hosts with a secret that was typed just now. It is tried even if it is the stored one, which may have been held back. */
  const typedIds = new Set<string>();
  const typedKinds = new Set<string>();
  const formerSaves = new Map<string, SecretAnswer['save']>();
  const toSave = new Map<string, TypedSecret>();
  const keyOf = (hostId: string, kind: SecretKind): string => `${kind} ${hostId}`;
  const findStored = (host: SSHHost): SSHHost | undefined => findSaved(host, getHosts());

  /** What was typed for all hops with the login is as wrong for the others as for `host`. */
  const takeStored = ({ host, kind }: SecretRequest): void => {
    const { loginId } = findStored(host) ?? {};
    for (const hop of loginChain(current, getHosts())) {
      const isSame = hop[kind] === host[kind] && loginId !== undefined && findStored(hop)?.loginId === loginId;
      if (hop.id !== host.id && !isSame) continue;
      typedIds.delete(hop.id);
      typedKinds.delete(keyOf(hop.id, kind));
      toSave.delete(keyOf(hop.id, kind));
      current = withoutTypedSecret(current, hop.id, getHosts());
    }
  };

  const takeTyped = (request: SecretRequest, { secret, save }: SecretAnswer): void => {
    const { host, kind, login, storedSecret } = request;
    const chain = loginChain(current, getHosts());
    // The target and its jump hosts may share the login. Those before the one that has refused it have just accepted it.
    const first = request.rejected && !request.isHeldBack ? chain.findIndex(({ id }) => id === host.id) : 0;
    // Without saving it, only if the stored one is of no use for them: this server alone may have another one.
    const isStoredUseless = !storedSecret || request.isLoginWrong === true;
    const isForOthers = isSecretOfLogin(request) && (save === 'login' || (save === false && isStoredUseless));
    for (const [index, hop] of chain.entries()) {
      const isAsked = hop.id === host.id;
      // Whoever has got a secret typed for them alone has no login any more, and keeps it.
      if (!isAsked && !(isForOthers && index >= first && hop.loginId === login?.id && hop.username === host.username)) continue;
      typedIds.add(hop.id);
      typedKinds.add(keyOf(hop.id, kind));
      // For the server in the question, even if the host has got another address by now.
      current = withSecret(current, isAsked ? host : hop, { [kind]: secret });
    }
    if (!save) toSave.delete(keyOf(host.id, kind));
    else {
      toSave.set(keyOf(host.id, kind), {
        hostId: host.id, server: serverAddress(host), kind, secret, typedAt: Date.now(), loginId: findStored(host)?.loginId,
        isLeaving: login !== undefined, login: save === 'login' ? login : undefined,
      });
    }
  };

  /**
   * What comes after the login may take long, like a command, or fail, like the questions of the monitor to a switch. Others
   * with the same login need not wait for that.
   */
  const connectAndSave = async (host: SSHHost): Promise<T | null> => {
    const typed = [...toSave];
    if (!getLoginProof || !onLogin || typed.length === 0) return connect(host);
    const before = await getLoginProof(host);
    const saveIfWorked = async (): Promise<void> => {
      try {
        if (!before.isConnected && (await getLoginProof(host)).count <= before.count) return;
        const proven = typed.filter(([key, secret]) => toSave.get(key) === secret);
        for (const [key] of proven) toSave.delete(key);
        await saveTyped(proven.map(([, secret]) => secret), options);
        release();
      } catch (error) {
        console.error('Failed to save what was typed:', error);
      }
    };
    if (before.isConnected) await saveIfWorked();
    const stop = onLogin(() => void saveIfWorked());
    try {
      return await connect(host);
    } catch (error) {
      // It may have failed so soon after the login that this has not been told yet.
      await saveIfWorked();
      throw error;
    } finally {
      stop();
    }
  };

  try {
    for (;;) {
      // The target may come from a tab or a list that was made before the login was changed.
      if (!typedIds.has(target.id)) current = withCurrentLogin(current, getHosts());
      const before = getHosts();
      let result: T | null;
      try {
        result = await connectAndSave(current);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (isLoginCancelled(message)) return null;
        if (!isAuthError(message)) throw error;
        const failed = findFailedLogin(current, getHosts(), message);
        const { host, kind } = failed;
        const stored = findStored(host);
        const former = before.find(({ id }) => id === host.id);
        // Somebody has changed the login while this was under way, or since the secret was typed. Nobody is asked for what is saved.
        const isChanged = stored?.loginId !== undefined && former !== undefined && !hasSameLoginData(stored, former);
        const isTypedBefore = stored?.loginId !== undefined && host.loginId === undefined && !typedIds.has(host.id);
        if (isChanged || (isTypedBefore && stored[kind] && stored[kind] !== host[kind])) {
          takeStored(failed);
          continue;
        }
        const known = findLogin?.(stored?.loginId ?? '');
        // One secret of this connection is enough for the login: jump host and target would overwrite each other's.
        const isFilled = [...toSave.values()].some(({ hostId, login }) => hostId !== host.id && login !== undefined && login.id === known?.id);
        const request: SecretRequest = {
          ...failed,
          isUnsaved: !stored && !getHosts().some((other) => other.id === host.id && !other.loginId && serverAddress(other) === serverAddress(host)),
          isRepeated: typedKinds.has(keyOf(host.id, kind)),
          formerSave: formerSaves.get(keyOf(host.id, kind)),
          storedSecret: stored?.[kind],
          login: known && isFilled ? { ...known, hasSecret: true } : known,
          loginHostCount: getHosts().filter(({ loginId }) => loginId === known?.id).length,
          isLoginWrong: known && kind === 'password' && !isFilled && (await isLoginWrong?.(known.id).catch(() => false)),
        };
        const question = ask(request);
        release();
        release = () => {};
        const answer = await question;
        if (!answer) return null;
        if (answer === 'stored') takeStored(failed);
        else {
          takeTyped(request, answer);
          formerSaves.set(keyOf(host.id, kind), answer.save);
          if (known) release = hold?.(known.id) ?? release;
        }
        continue;
      }
      if (result !== null) await saveTyped(toSave.values(), options);
      return result;
    }
  } finally {
    release();
  }
}
