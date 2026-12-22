import type { SSHHost } from '../types';

export type SecretKind = 'password' | 'passphrase';

export interface SecretRequest {
  /** Host whose login needs the secret: the target itself or a jump host on the way to it. */
  host: SSHHost;
  target: SSHHost;
  kind: SecretKind;
  /** The login failed; false if no password is stored yet. */
  rejected: boolean;
}

export interface SecretAnswer {
  secret: string;
  save: boolean;
}

const KEY_ERROR_PATTERN = /passphrase|Encrypted private key|Cannot parse privateKey|decryption failed/i;
const LOGIN_ERROR_PATTERN = /Authentifizierung fehlgeschlagen|authentication/i;

/** Rejected credentials or passphrase: trying again only helps with other input. */
export const isAuthError = (message: string): boolean =>
  LOGIN_ERROR_PATTERN.test(message) || KEY_ERROR_PATTERN.test(message);

export function describeHost(host: SSHHost): string {
  return host.label && host.label !== host.hostname ? `„${host.label}“ (${host.hostname})` : `„${host.hostname}“`;
}

/** Starts every error message of a jump host; tells the app which of the logins failed. */
export const jumpHostErrorPrefix = (jumpHost: SSHHost): string => `Jump-Host ${describeHost(jumpHost)}: `;

/** Hosts to log in to, outermost jump host first, `target` last. Broken references end the list. */
function loginChain(target: SSHHost, hosts: SSHHost[]): SSHHost[] {
  const chain = [target];
  for (;;) {
    const next = hosts.find((host) => host.id === chain[0].jumpHostId);
    if (!next || chain.some((host) => host.id === next.id)) return chain;
    chain.unshift({ ...next, ...target.jumpSecrets?.[next.id] });
  }
}

/** First login on the way to `target` that cannot work without asking for a password. */
export function findMissingPassword(target: SSHHost, hosts: SSHHost[]): SecretRequest | null {
  const host = loginChain(target, hosts).find((hop) => hop.authType === 'password' && !hop.password);
  return host ? { host, target, kind: 'password', rejected: false } : null;
}

function findRejectedLogin(target: SSHHost, hosts: SSHHost[], message: string): SecretRequest {
  const jumpHost = loginChain(target, hosts)
    .slice(0, -1)
    .find((hop) => message.includes(jumpHostErrorPrefix(hop)));
  // A server that refuses the key itself can only be entered with the account password.
  const kind = KEY_ERROR_PATTERN.test(message) ? 'passphrase' : 'password';
  return { host: jumpHost ?? target, target, kind, rejected: true };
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
  const toSave = new Map<string, Partial<Record<SecretKind, string>>>();
  let request = findMissingPassword(current, getHosts());
  for (;;) {
    while (request) {
      const answer = await ask(request);
      if (!answer) return null;
      const { host, kind } = request;
      const secret = { [kind]: answer.secret };
      current = host.id === target.id
        ? { ...current, ...secret }
        : { ...current, jumpSecrets: { ...current.jumpSecrets, [host.id]: { ...current.jumpSecrets?.[host.id], ...secret } } };
      if (answer.save) toSave.set(host.id, { ...toSave.get(host.id), ...secret });
      else toSave.delete(host.id);
      request = findMissingPassword(current, getHosts());
    }

    let result: T | null;
    try {
      result = await connect(current);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!isAuthError(message)) throw error;
      request = findRejectedLogin(current, getHosts(), message);
      continue;
    }
    if (result === null) return null;
    for (const [id, secrets] of toSave) {
      // The stored entry, not `current`: it may have been edited or deleted since.
      const stored = getHosts().find((host) => host.id === id);
      if (stored) await save({ ...stored, ...secrets });
    }
    return result;
  }
}
