import type { SSHHost } from '../types';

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
}

export interface SecretAnswer {
  secret: string;
  save: boolean;
}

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

/** Rejected or missing credentials: trying again only helps with other input. */
export const isAuthError = (message: string): boolean =>
  includesAny(message, PASSWORD_MISSING, PASSPHRASE_NEEDED, LOGIN_REJECTED, KEY_FILE_MISSING);

/** Refused or unconfirmed host key: only the user can decide about it, so nothing may be retried on its own. */
export const isHostKeyError = (message: string): boolean => includesAny(message, 'Host-Schlüssel', 'Host-Key');

/** An automatic attempt that has to wait until the user starts one. */
export const isLoginRequired = (message: string): boolean => includesAny(message, LOGIN_REQUIRED, HOST_KEY_UNCONFIRMED);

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
  return { ...jumpHost, password, passphrase };
}

/** Hosts to log in to, outermost jump host first, `target` last. Broken references end the list. */
function loginChain(target: SSHHost, hosts: SSHHost[]): SSHHost[] {
  const chain = [target];
  for (;;) {
    const next = hosts.find((host) => host.id === chain[0].jumpHostId);
    if (!next || chain.some((host) => host.id === next.id)) return chain;
    chain.unshift(withJumpSecrets(next, target));
  }
}

function findFailedLogin(target: SSHHost, hosts: SSHHost[], error: string): SecretRequest {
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
  };
}

function withSecret(target: SSHHost, host: SSHHost, secret: Partial<Record<SecretKind, string>>): SSHHost {
  if (host.id === target.id) return { ...target, ...secret };
  const server = serverAddress(host);
  const former = target.jumpSecrets?.[host.id];
  return {
    ...target,
    jumpSecrets: { ...target.jumpSecrets, [host.id]: { ...(former?.server === server ? former : {}), ...secret, server } },
  };
}

/**
 * Runs `connect`, asking for missing or rejected secrets until it succeeds or the user gives up (null).
 * `connect` receives the target completed by the entered secrets and may return null to give up itself.
 * Secrets are saved to the host they belong to, and only after they have worked.
 */
export async function connectWithCredentials<T>(
  target: SSHHost,
  connect: (host: SSHHost) => Promise<T | null>,
  { getHosts, ask, save }: {
    getHosts: () => SSHHost[];
    ask: (request: SecretRequest) => Promise<SecretAnswer | null>;
    save: (host: SSHHost) => Promise<unknown>;
  }
): Promise<T | null> {
  let current = target;
  const toSave = new Map<string, { server: string; secrets: Partial<Record<SecretKind, string>> }>();
  for (;;) {
    let result: T | null;
    try {
      result = await connect(current);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (isLoginCancelled(message)) return null;
      if (!isAuthError(message)) throw error;
      const request = findFailedLogin(current, getHosts(), message);
      const answer = await ask(request);
      if (!answer) return null;
      const { host, kind } = request;
      const secret = { [kind]: answer.secret };
      current = withSecret(current, host, secret);
      if (answer.save) toSave.set(host.id, { server: serverAddress(host), secrets: { ...toSave.get(host.id)?.secrets, ...secret } });
      else toSave.delete(host.id);
      continue;
    }
    if (result === null) return null;
    for (const [id, { server, secrets }] of toSave) {
      // The stored entry, not `current`: it may have been edited or deleted since.
      const stored = getHosts().find((host) => host.id === id);
      if (stored && serverAddress(stored) === server) await save({ ...stored, ...secrets });
    }
    return result;
  }
}
