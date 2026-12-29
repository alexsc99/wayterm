import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { app, dialog } from 'electron';
import {
  AssignmentLoss, LoginChange, LoginEdit, LoginSecret, PortForward, PortForwardType, SavedLogin, SSHConfigHost, SSHHost,
} from '../../src/types';
import { MAX_JUMP_HOPS } from '../../src/utils/credentials';
import { HOST_COLORS } from '../../src/utils/hostGroups';
import { dataOf, describeLogin, editLogin, LoginStore, openSecret, placeOf, type LoginData, type LoginEntry } from './LoginStore';
import { UNSAFE_VALUE } from './proxyCommand';
import { atomicWrite, decryptSecret, encryptSecret, isEncrypted, isSecureStorageAvailable } from './secretStorage';

const MAX_GROUP_LENGTH = 60;

const FORWARD_TYPES: readonly PortForwardType[] = ['local', 'remote', 'dynamic'];

function parsePort(value: unknown): number | null {
  const port = typeof value === 'number' ? value : typeof value === 'string' && /^\s*\d+\s*$/.test(value) ? parseInt(value, 10) : NaN;
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

function newId(): string {
  return typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `id_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

/** Keeps valid forwards only; local/remote need a target, dynamic has none. */
function sanitizePortForwards(raw: unknown): PortForward[] {
  if (!Array.isArray(raw)) return [];
  const forwards: PortForward[] = [];
  const ids = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    const type = FORWARD_TYPES.find((candidate) => candidate === entry.type);
    const bindPort = parsePort(entry.bindPort);
    if (!type || bindPort === null) continue;
    let id = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : newId();
    if (ids.has(id)) id = newId();
    const bindAddress = typeof entry.bindAddress === 'string' ? entry.bindAddress.trim() : '';
    const forward: PortForward = { id, type, bindPort, ...(bindAddress ? { bindAddress } : {}) };
    if (type !== 'dynamic') {
      const targetHost = typeof entry.targetHost === 'string' ? entry.targetHost.trim() : '';
      const targetPort = parsePort(entry.targetPort);
      if (!targetHost || targetPort === null) continue;
      forward.targetHost = targetHost;
      forward.targetPort = targetPort;
    }
    ids.add(id);
    forwards.push(forward);
  }
  return forwards;
}

/** `host` with the data of its login in place of its own. If the login is gone, the host keeps what it has. */
function withLogin(host: SSHHost, logins: ReadonlyMap<string, LoginData>): SSHHost {
  const login = logins.get(host.loginId ?? '');
  if (!login) return host;
  const { password: _password, keyPath: _keyPath, passphrase: _passphrase, ...own } = host;
  return { ...own, ...login };
}

/**
 * Versions before 1.17 drop the login of all hosts when they save one. A host gets it back if it still leads to the same
 * server with the same data. The secret is missing then, unless somebody has typed it there again.
 */
function restoreLogin(host: SSHHost, logins: readonly LoginEntry[]): SSHHost {
  const login = logins.find(({ hosts }) => hosts[host.id] === placeOf(host));
  if (host.loginId || !login) return host;
  const data = dataOf(login);
  const isSame = (['username', 'authType', 'keyPath'] as const).every((field) => host[field] === data[field]) &&
    (['password', 'passphrase'] as const).every((field) => !host[field] || host[field] === data[field]);
  return isSame ? { ...host, loginId: login.id } : host;
}

/** Hosts for which something changes if this login does: those that use it, and those behind one of them. */
function hostsWithLogin(hosts: readonly SSHHost[], loginId: string): string[] {
  const byId = new Map(hosts.map((host) => [host.id, host]));
  const uses = (host: SSHHost | undefined, hops = 0): boolean =>
    host !== undefined && hops <= MAX_JUMP_HOPS && (host.loginId === loginId || uses(byId.get(host.jumpHostId ?? ''), hops + 1));
  return hosts.filter((host) => uses(host)).map(({ id }) => id);
}

/** A login as it comes from a backup. */
export interface ImportedLogin extends Pick<LoginEdit, 'name' | 'username' | 'authType' | 'keyPath' | 'isDefault' | 'secret'> {
  id: string;
  createdAt: number;
}

export class HostStore {
  private hostsPath: string = '';
  private initialized: boolean = false;
  private readonly logins = new LoginStore(() => path.join(path.dirname(this.hostsPath), 'logins.json'));

  constructor() {
    this.ensureInit();
  }

  private ensureInit() {
    if (this.initialized) return;
    try {
      let userDataPath = '';
      try {
        if (app && typeof app.getPath === 'function') {
          userDataPath = app.getPath('userData');
        }
      } catch (e) {}

      if (!userDataPath) {
        userDataPath = path.join(os.homedir(), '.terminus');
      }

      if (!fs.existsSync(userDataPath)) {
        fs.mkdirSync(userDataPath, { recursive: true });
      }

      this.hostsPath = path.join(userDataPath, 'hosts.json');
      this.initialized = true;
    } catch (err) {
      console.error('Failed to initialize HostStore:', err);
    }
  }

  private decryptSecret(value: string): string {
    if (!isSecureStorageAvailable()) {
      throw new Error('Sichere Speicherung ist nicht verfügbar. Zugangsdaten können nicht gelesen werden.');
    }
    try {
      return decryptSecret(value);
    } catch {
      throw new Error('Gespeicherte Zugangsdaten konnten nicht entschlüsselt werden. Die Hostdatei wurde nicht verändert.');
    }
  }

  /** Only what a host may have, with everything invalid left out. Null if there is no address. */
  public sanitizeHost(raw: Record<string, unknown>, fallbackHostname: string = ''): SSHHost | null {
    const hostname = typeof raw.hostname === 'string' && raw.hostname.trim()
      ? raw.hostname.trim()
      : fallbackHostname;
    if (!hostname) return null;

    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : newId();

    const port = parsePort(raw.port) ?? 22;

    const username = typeof raw.username === 'string' && raw.username.trim()
      ? raw.username.trim()
      : 'root';
    const authType: 'password' | 'key' = raw.authType === 'password' ? 'password' : 'key';
    const createdAt = typeof raw.createdAt === 'number' && !isNaN(raw.createdAt) && raw.createdAt > 0
      ? raw.createdAt
      : Date.now();
    const label = typeof raw.label === 'string' && raw.label.trim()
      ? raw.label.trim()
      : hostname;

    const password = typeof raw.password === 'string' ? raw.password : '';
    const passphrase = typeof raw.passphrase === 'string' ? raw.passphrase : '';
    const decryptedPassword = password;
    const decryptedPassphrase = passphrase;
    const loginId = typeof raw.loginId === 'string' ? raw.loginId.trim() : '';
    const jumpHostId = typeof raw.jumpHostId === 'string' ? raw.jumpHostId.trim() : '';
    const proxyCommand = typeof raw.proxyCommand === 'string' ? raw.proxyCommand.trim() : '';
    const portForwards = sanitizePortForwards(raw.portForwards);
    const group = typeof raw.group === 'string' ? raw.group.replace(/\s+/g, ' ').trim().slice(0, MAX_GROUP_LENGTH).trim() : '';
    const color = HOST_COLORS.find((candidate) => candidate === raw.color);
    // It is typed into a shell, where a control character would act as a key press.
    const startupCommand = typeof raw.startupCommand === 'string' ? raw.startupCommand.replace(/\p{Cc}+/gu, ' ').trim() : '';

    return {
      id,
      label,
      hostname,
      port,
      username,
      authType,
      createdAt,
      ...(typeof raw.password === 'string' && raw.password.length > 0 && decryptedPassword.length > 0 ? { password: decryptedPassword } : {}),
      ...(typeof raw.keyPath === 'string' && raw.keyPath.trim() ? { keyPath: raw.keyPath.trim() } : {}),
      ...(typeof raw.passphrase === 'string' && raw.passphrase.length > 0 && decryptedPassphrase.length > 0 ? { passphrase: decryptedPassphrase } : {}),
      ...(loginId ? { loginId } : {}),
      ...(jumpHostId && jumpHostId !== id ? { jumpHostId } : {}),
      ...(proxyCommand && proxyCommand.toLowerCase() !== 'none' && !jumpHostId ? { proxyCommand } : {}),
      ...(raw.agentForwarding === true ? { agentForwarding: true } : {}),
      ...(raw.shellIntegration === true ? { shellIntegration: true } : {}),
      ...(portForwards.length > 0 ? { portForwards } : {}),
      ...(group ? { group } : {}),
      ...(color ? { color } : {}),
      ...(raw.favorite === true ? { favorite: true } : {}),
      ...(raw.isProduction === true ? { isProduction: true } : {}),
      ...(startupCommand ? { startupCommand } : {}),
    };
  }

  /**
   * The only place that writes the hosts. Returns them as they will be read again: with the data of their logins, whatever
   * the caller has passed. The secret of a login is not written, everything else of it is, for other apps and older versions.
   */
  private persistHosts(hosts: SSHHost[]): SSHHost[] {
    const entries = this.logins.readIfPossible();
    const logins = this.readLoginData(entries ?? []);
    const complete = hosts.map((host) => withLogin(host, logins));
    // Versions before 1.17 leave the field out, so it tells whether a host has no login or has lost it there.
    const hasLogins = entries === undefined || entries.length > 0;
    const diskHosts = complete.map((host) => {
      const { password, passphrase, ...rest } = hasLogins ? { ...host, loginId: host.loginId ?? null } : host;
      // A login that is gone does not have them, so the host needs its own.
      if (logins.has(host.loginId ?? '')) return rest;
      return {
        ...rest,
        ...(password ? { password: encryptSecret(password) } : {}),
        ...(passphrase ? { passphrase: encryptSecret(passphrase) } : {}),
      };
    });
    atomicWrite(this.hostsPath, JSON.stringify(diskHosts, null, 2));
    this.logins.rememberHosts(complete);
    return complete;
  }

  private readLoginData(entries: readonly LoginEntry[]): Map<string, LoginData> {
    return new Map(entries.map((entry) => [entry.id, dataOf(entry)]));
  }

  /** All hosts, with the data of their logins. */
  public getHosts(): SSHHost[] {
    this.ensureInit();
    if (!this.hostsPath) throw new Error('Hostspeicher konnte nicht initialisiert werden.');
    if (!fs.existsSync(this.hostsPath)) return [];
    const data = fs.readFileSync(this.hostsPath, 'utf-8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      throw new Error('Die Hostdatei ist beschädigt und wurde nicht überschrieben.');
    }
    if (!Array.isArray(parsed)) {
      throw new Error('Die Hostdatei hat ein ungültiges Format und wurde nicht überschrieben.');
    }
    const hosts: SSHHost[] = [];
    let needsMigration = false;
    let recoveredAmbiguousSecret = false;
    for (const item of parsed) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new Error('Die Hostdatei enthält ungültige Einträge und wurde nicht überschrieben.');
      }
      const raw = item as Record<string, unknown>;
      const decoded = { ...raw };
      for (const key of ['password', 'passphrase'] as const) {
        const value = raw[key];
        if (typeof value !== 'string' || !value) continue;
        if (!isEncrypted(value)) {
          needsMigration = true;
          continue;
        }
        try {
          decoded[key] = this.decryptSecret(value);
        } catch (error) {
          if (!isSecureStorageAvailable()) throw error;
          const choice = dialog.showMessageBoxSync({
            type: 'warning',
            title: 'Zugangsdaten wiederherstellen',
            message: 'Gespeicherte Zugangsdaten konnten nicht entschlüsselt werden.',
            detail: `Bei ${String(raw.hostname || 'diesem Host')} beginnt ${key === 'password' ? 'das Passwort' : 'die Passphrase'} mit „enc:v1:“. Das kann ein altes Klartext-Passwort oder ein beschädigter verschlüsselter Wert sein. Nur wenn Sie sicher sind, dass der vollständige Wert Klartext ist, wählen Sie „Als Klartext übernehmen“. Eine lokale Sicherung der Originaldatei wird angelegt und kann Klartext enthalten. Andernfalls bleibt die Hostdatei unverändert.`,
            buttons: ['Abbrechen', 'Als Klartext übernehmen'],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
          });
          if (choice !== 1) throw error;
          decoded[key] = value;
          needsMigration = true;
          recoveredAmbiguousSecret = true;
        }
      }
      const host = this.sanitizeHost(decoded);
      if (!host) throw new Error('Die Hostdatei enthält einen ungültigen Host und wurde nicht überschrieben.');
      hosts.push(host);
    }
    if (recoveredAmbiguousSecret) {
      const backup = `${this.hostsPath}.recovery.${crypto.randomBytes(12).toString('hex')}.bak`;
      fs.writeFileSync(backup, data, { mode: 0o600, flag: 'wx' });
    }
    const logins = this.logins.readIfPossible() ?? [];
    const complete = hosts.map((host, index) => ('loginId' in (parsed as object[])[index] ? host : restoreLogin(host, logins)));
    // At once, because the login itself may be the next to change.
    const isRestored = complete.some((host, index) => host !== hosts[index]);
    if (needsMigration || isRestored) return this.persistHosts(complete);
    const loginData = this.readLoginData(logins);
    return complete.map((host) => withLogin(host, loginData));
  }

  public migrateHosts(legacyHosts: unknown): SSHHost[] {
    if (!Array.isArray(legacyHosts)) {
      throw new Error('Die alten Hostdaten haben ein ungültiges Format.');
    }
    const hosts = this.getHosts();
    const logins = new Set(this.logins.readIfPossible()?.map(({ id }) => id));
    for (const item of legacyHosts) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new Error('Die alten Hostdaten enthalten ungültige Einträge.');
      }
      const host = this.sanitizeHost(item as Record<string, unknown>);
      if (!host) throw new Error('Die alten Hostdaten enthalten einen ungültigen Host.');
      const existing = hosts.find(h => h.id === host.id);
      if (!existing) {
        hosts.push(host);
      } else {
        // Keep different identities or conflicting credentials as separate hosts.
        if (existing.hostname !== host.hostname || existing.port !== host.port ||
            existing.username !== host.username ||
            (existing.password && host.password && existing.password !== host.password) ||
            (existing.passphrase && host.passphrase && existing.passphrase !== host.passphrase) ||
            // It would not take over a secret that its login does not have.
            (logins.has(existing.loginId ?? '') && ((!existing.password && host.password) || (!existing.passphrase && host.passphrase)))) {
          const alreadyImported = hosts.some(h =>
            h.hostname === host.hostname && h.port === host.port && h.username === host.username &&
            h.label === host.label && h.authType === host.authType && h.createdAt === host.createdAt &&
            h.password === host.password && h.passphrase === host.passphrase && h.keyPath === host.keyPath
          );
          if (!alreadyImported) hosts.push({ ...host, id: crypto.randomUUID() });
        } else {
          if (!existing.password && host.password) existing.password = host.password;
          if (!existing.passphrase && host.passphrase) existing.passphrase = host.passphrase;
        }
      }
    }
    return this.persistHosts(hosts);
  }

  public saveHost(host: SSHHost): SSHHost[] {
    this.ensureInit();
    if (!host || typeof host !== 'object') {
      throw new Error('Invalid host data provided');
    }

    const sanitizedHost = this.sanitizeHost(host as unknown as Record<string, unknown>, 'localhost')!;

    try {
      const hosts = this.getHosts();
      const index = hosts.findIndex(h => h.id === sanitizedHost.id);
      if (index >= 0) {
        hosts[index] = sanitizedHost;
      } else {
        hosts.push(sanitizedHost);
      }

      return this.persistHosts(hosts);
    } catch (err) {
      console.error('Failed to save host to disk:', err);
      throw err;
    }
  }

  /** Saves several hosts with one write, so that either all of them are changed or none. */
  public saveHosts(changed: SSHHost[]): SSHHost[] {
    if (!Array.isArray(changed)) throw new Error('Die Hostdaten haben ein ungültiges Format.');
    const hosts = this.getHosts();
    for (const raw of changed) {
      const host = raw && typeof raw === 'object' ? this.sanitizeHost(raw as unknown as Record<string, unknown>) : null;
      if (!host) throw new Error('Die Hostdaten enthalten einen ungültigen Host. Es wurde nichts gespeichert.');
      const index = hosts.findIndex(({ id }) => id === host.id);
      if (index >= 0) hosts[index] = host;
      else hosts.push(host);
    }
    return changed.length > 0 ? this.persistHosts(hosts) : hosts;
  }

  public deleteHost(id: string): SSHHost[] {
    this.ensureInit();
    if (!id || typeof id !== 'string') {
      return this.getHosts();
    }
    try {
      const targetId = id.trim();
      const hosts = this.getHosts().filter(h => h.id !== targetId);
      // Hosts that used the deleted host as jump host connect directly from now on.
      for (const host of hosts) {
        if (host.jumpHostId === targetId) delete host.jumpHostId;
      }
      return this.persistHosts(hosts);
    } catch (err) {
      console.error('Failed to delete host from disk:', err);
      throw err;
    }
  }

  // ── Logins that several hosts share ────────────────────────────────────

  /** Throws if their file is damaged. */
  public getLogins(): SavedLogin[] {
    return this.logins.read().map(describeLogin);
  }

  /** For a backup, with their secrets. Throws like `getLogins`, so that no backup lacks them without a word. */
  public getLoginsWithSecrets(): (SavedLogin & { secret?: string })[] {
    return this.logins.read().map((entry) => ({ ...describeLogin(entry), secret: openSecret(entry) }));
  }

  /** Creates or changes a login. `affected`: hosts that log in with other data from now on. */
  public saveLogin(edit: LoginEdit): LoginChange & { id: string; affected: string[] } {
    const former = this.logins.read();
    const index = former.findIndex(({ id }) => id === edit.id);
    if (edit.id !== undefined && index < 0) throw new Error('Diese Zugangsdaten gibt es nicht mehr.');
    const entry = editLogin(edit, former[index]);
    const entries = index < 0 ? [...former, entry] : former.with(index, entry);
    const hosts = this.changeLogins(entries.map((other) => (entry.isDefault && other !== entry ? { ...other, isDefault: undefined } : other)));
    const isChanged = index >= 0 && JSON.stringify(dataOf(former[index])) !== JSON.stringify(dataOf(entry));
    return { logins: this.getLogins(), hosts, id: entry.id, affected: isChanged ? hostsWithLogin(hosts, entry.id) : [] };
  }

  /** Saves a secret that has worked. Changes nothing if the login is for another account or key by now, or gone. */
  public saveLoginSecret({ secret, ...expected }: LoginSecret): LoginChange & { affected: string[] } {
    const login = this.logins.read().find(({ id }) => id === expected.id);
    const isSame = login && (['username', 'authType', 'keyPath'] as const).every((field) => login[field] === expected[field]);
    if (!isSame) return { logins: this.getLogins(), hosts: this.getHosts(), affected: [] };
    return this.saveLogin({ ...login, secret });
  }

  /** The hosts that use the login keep its data as their own. */
  public deleteLogin(id: string): LoginChange {
    const entries = this.logins.read();
    const hosts = this.getHosts();
    const isUsed = hosts.some(({ loginId }) => loginId === id);
    if (isUsed && !isSecureStorageAvailable() && entries.some((entry) => entry.id === id && entry.secret !== undefined)) {
      throw new Error('Sichere Speicherung ist nicht verfügbar. Das Passwort ginge verloren, deshalb wurde nichts gelöscht.');
    }
    // First the hosts: the other way round a crash in between would lose the password.
    if (isUsed) {
      this.persistHosts(hosts.map((host) => (host.loginId === id ? { ...host, loginId: undefined } : host)));
    }
    try {
      this.logins.write(this.logins.read().filter((entry) => entry.id !== id));
    } catch (error) {
      // Nothing is deleted then, so they go on using it.
      if (isUsed) this.persistHosts(hosts);
      throw error;
    }
    return { logins: entries.filter((entry) => entry.id !== id).map(describeLogin), hosts: this.getHosts() };
  }

  /** What these hosts would lose with the login. Those that lose nothing are left out. */
  public assignmentLosses(loginId: string, hostIds: readonly string[]): AssignmentLoss[] {
    const logins = this.readLoginData(this.logins.read());
    const login = logins.get(loginId);
    if (!login) throw new Error('Diese Zugangsdaten gibt es nicht mehr.');
    return this.getHosts().flatMap((host) => {
      if (!hostIds.includes(host.id) || host.loginId === loginId) return [];
      const { username, password, passphrase, keyPath } = host;
      const isOwn = !logins.has(host.loginId ?? '');
      const losesSecret = isOwn && ((!!password && password !== login.password) || (!!passphrase && passphrase !== login.passphrase));
      const losesKey = isOwn && keyPath !== undefined && keyPath !== login.keyPath;
      if (!losesSecret && !losesKey && username === login.username) return [];
      return [{ hostId: host.id, losesSecret, ...(losesKey ? { keyPath } : {}), ...(username === login.username ? {} : { username }) }];
    });
  }

  /** Saves logins and hosts of a backup: all of them or, if something fails, none. `affected`: see `saveLogin`. */
  public importAll(logins: readonly ImportedLogin[], hosts: SSHHost[]): { hosts: SSHHost[]; affected: string[] } {
    if (logins.length === 0) return { hosts: this.saveHosts(hosts), affected: [] };
    const entries = new Map(this.logins.read().map((entry) => [entry.id, entry]));
    for (const login of logins) {
      entries.set(login.id, editLogin(login, entries.get(login.id) ?? { ...login, secret: undefined, hosts: {} }));
    }
    const saved = this.logins.writeWith([...entries.values()], () => {
      const all = this.saveHosts(hosts);
      return hosts.length > 0 ? all : this.persistHosts(all);
    });
    return { hosts: saved, affected: [...new Set(logins.flatMap(({ id }) => hostsWithLogin(saved, id)))] };
  }

  /** The hosts are always written as well: they hold a copy of what is not secret. */
  private changeLogins(entries: LoginEntry[]): SSHHost[] {
    return this.logins.writeWith(entries, () => {
      const hosts = this.getHosts();
      return hosts.some(({ loginId }) => loginId) ? this.persistHosts(hosts) : hosts;
    });
  }

  // Reads ~/.ssh/config to discover existing SSH hosts
  public getSSHConfigHosts(): SSHConfigHost[] {
    try {
      const sshDir = path.join(os.homedir(), '.ssh');
      const configPath = path.join(sshDir, 'config');
      if (!fs.existsSync(configPath)) return [];

      interface ParsedConfigBlock {
        patterns: string[];
        hostname?: string;
        port?: number;
        username?: string;
        keyPath?: string;
        forwardAgent?: boolean;
        proxies: ProxySetting[];
        proxyUseFdpass?: boolean;
        forwards: Omit<PortForward, 'id'>[];
      }
      interface ProxySetting {
        directive: 'ProxyJump' | 'ProxyCommand';
        value: string;
      }

      // [bind_address:]port, [ipv6]:port or host/port; empty or '*' bind means all interfaces.
      const parseEndpoint = (spec: string, isListen: boolean): { address?: string; port: number } | null => {
        const match = spec.match(/^\[([^\]]+)\][:/](\d+)$/) || spec.match(/^(?:(.*)[:/])?(\d+)$/);
        const port = match ? parsePort(match[2]) : null;
        if (!match || port === null) return null;
        const address = match[1]?.trim();
        if (isListen) return { port, ...(address === undefined ? {} : { address: address === '' || address === '*' ? '0.0.0.0' : address }) };
        return address ? { address, port } : null;
      };

      const parseForward = (type: PortForwardType, value: string): Omit<PortForward, 'id'> | null => {
        const tokens = parseTokens(value);
        const listen = tokens[0] ? parseEndpoint(tokens[0], true) : null;
        if (!listen) return null;
        const bind = listen.address ? { bindAddress: listen.address } : {};
        if (type === 'dynamic') return tokens.length === 1 ? { type, bindPort: listen.port, ...bind } : null;
        // Unix-socket and remote-dynamic variants are not supported.
        const target = tokens.length === 2 ? parseEndpoint(tokens[1], false) : null;
        return target ? { type, bindPort: listen.port, ...bind, targetHost: target.address, targetPort: target.port } : null;
      };

      const blocks: ParsedConfigBlock[] = [];
      const visitedFiles = new Set<string>();

      const stripComment = (raw: string): string => {
        let inDouble = false;
        let inSingle = false;
        for (let i = 0; i < raw.length; i++) {
          const ch = raw[i];
          if (ch === '"' && !inSingle) {
            inDouble = !inDouble;
          } else if (ch === "'" && !inDouble) {
            inSingle = !inSingle;
          } else if (ch === '#' && !inDouble && !inSingle) {
            return raw.slice(0, i);
          }
        }
        return raw;
      };

      const parseTokens = (val: string): string[] => {
        const tokens: string[] = [];
        const regex = /[^\s"']+|"([^"]*)"|'([^']*)'/g;
        let match: RegExpExecArray | null;
        while ((match = regex.exec(val)) !== null) {
          const token = match[1] ?? match[2] ?? match[0];
          if (token) tokens.push(token.trim());
        }
        return tokens;
      };

      const wildcardToRegExp = (pattern: string): RegExp => {
        const escaped = pattern
          .replace(/[.+^${}()|[\]\\]/g, '\\$&')
          .replace(/\*/g, '.*')
          .replace(/\?/g, '.');
        return new RegExp(`^${escaped}$`, 'i');
      };

      const expandIncludePattern = (rawPattern: string): string[] => {
        const homeExpanded = rawPattern.replace(/^~(?=$|\/|\\)/, os.homedir());
        const fullPattern = path.isAbsolute(homeExpanded)
          ? path.normalize(homeExpanded)
          : path.join(sshDir, homeExpanded);

        if (!fullPattern.includes('*') && !fullPattern.includes('?')) {
          try {
            if (fs.existsSync(fullPattern) && fs.statSync(fullPattern).isFile()) {
              return [fullPattern];
            }
          } catch {}
          return [];
        }

        const isRooted = fullPattern.startsWith(path.sep);
        const segments = fullPattern.split(path.sep).filter(Boolean);
        let candidates: string[] = [isRooted ? path.sep : '.'];

        for (const seg of segments) {
          const nextCandidates: string[] = [];
          if (!seg.includes('*') && !seg.includes('?')) {
            for (const base of candidates) {
              const nextPath = path.join(base, seg);
              try {
                if (fs.existsSync(nextPath)) {
                  nextCandidates.push(nextPath);
                }
              } catch {}
            }
          } else {
            const segRegex = wildcardToRegExp(seg);
            const allowDot = seg.startsWith('.');
            for (const base of candidates) {
              try {
                if (!fs.existsSync(base) || !fs.statSync(base).isDirectory()) continue;
                const entries = fs.readdirSync(base).sort((a, b) => a.localeCompare(b));
                for (const entry of entries) {
                  if (!allowDot && entry.startsWith('.')) continue;
                  if (segRegex.test(entry)) {
                    nextCandidates.push(path.join(base, entry));
                  }
                }
              } catch {}
            }
          }
          candidates = nextCandidates;
          if (candidates.length === 0) break;
        }

        return candidates.filter(candidate => {
          try {
            return fs.statSync(candidate).isFile();
          } catch {
            return false;
          }
        });
      };

      const parseConfigFile = (filePath: string, depth: number) => {
        if (depth > 16) return;

        let canonicalPath: string;
        try {
          canonicalPath = fs.realpathSync(filePath);
        } catch {
          canonicalPath = path.resolve(filePath);
        }
        if (visitedFiles.has(canonicalPath)) return;
        visitedFiles.add(canonicalPath);

        let content = '';
        try {
          content = fs.readFileSync(filePath, 'utf-8');
        } catch (readErr) {
          console.warn(`Could not read SSH config file ${filePath}:`, readErr);
          return;
        }

        // Top-level directives before the first Host block act as global defaults (Host *)
        let currentBlock: ParsedConfigBlock | null = { patterns: ['*'], proxies: [], forwards: [] };
        blocks.push(currentBlock);

        const lines = content.split(/\r?\n/);
        for (const rawLine of lines) {
          const cleanLine = stripComment(rawLine).trim();
          if (!cleanLine) continue;

          const match = cleanLine.match(/^([a-zA-Z0-9_-]+)(?:\s*=\s*|\s+)(.*)$/);
          if (!match) continue;

          const key = match[1].toLowerCase();
          let value = match[2].trim();

          if (key === 'include') {
            const includePatterns = parseTokens(value);
            for (const pattern of includePatterns) {
              const matchedFiles = expandIncludePattern(pattern);
              for (const includedFile of matchedFiles) {
                parseConfigFile(includedFile, depth + 1);
              }
            }
            continue;
          }

          if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1).trim();
          }

          if (key === 'host') {
            const patterns = parseTokens(value);
            currentBlock = patterns.length > 0 ? { patterns, proxies: [], forwards: [] } : null;
            if (currentBlock) {
              blocks.push(currentBlock);
            }
          } else if (key === 'match') {
            currentBlock = null;
          } else if (currentBlock) {
            // OpenSSH first-match-wins semantics within a block
            if (key === 'hostname') {
              if (value && currentBlock.hostname === undefined) {
                currentBlock.hostname = value;
              }
            } else if (key === 'user') {
              if (value && currentBlock.username === undefined) {
                currentBlock.username = value;
              }
            } else if (key === 'port') {
              const parsedPort = parseInt(value, 10);
              if (!isNaN(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 && currentBlock.port === undefined) {
                currentBlock.port = parsedPort;
              }
            } else if (key === 'identityfile') {
              if (value && currentBlock.keyPath === undefined) {
                currentBlock.keyPath = value.replace(/^~(?=$|\/|\\)/, os.homedir());
              }
            } else if (key === 'forwardagent') {
              if (currentBlock.forwardAgent === undefined) currentBlock.forwardAgent = value.toLowerCase() === 'yes';
            } else if (key === 'proxyjump') {
              if (value) currentBlock.proxies.push({ directive: 'ProxyJump', value });
            } else if (key === 'proxycommand') {
              // The rest of the line belongs to the shell, including quotes and `#`.
              const command = rawLine.trim().slice(match[1].length).replace(/^[\s=]+/, '');
              currentBlock.proxies.push({ directive: 'ProxyCommand', value: command });
            } else if (key === 'proxyusefdpass') {
              if (currentBlock.proxyUseFdpass === undefined) currentBlock.proxyUseFdpass = value.toLowerCase() === 'yes';
            } else if (key === 'localforward' || key === 'remoteforward' || key === 'dynamicforward') {
              // Forwards accumulate across all matching blocks, like OpenSSH.
              const type: PortForwardType = key === 'localforward' ? 'local' : key === 'remoteforward' ? 'remote' : 'dynamic';
              const forward = parseForward(type, value);
              if (forward) currentBlock.forwards.push(forward);
            }
          }
        }
      };

      parseConfigFile(configPath, 0);

      // Collect unique concrete host aliases in order of first appearance
      const concreteLabels: string[] = [];
      const seenLabels = new Set<string>();
      for (const block of blocks) {
        for (const p of block.patterns) {
          if (p && !p.includes('*') && !p.includes('?') && !p.startsWith('!') && !seenLabels.has(p)) {
            seenLabels.add(p);
            concreteLabels.push(p);
          }
        }
      }

      const matchesSpecificBlock = (label: string, patterns: string[]): boolean => {
        let matched = false;
        for (const p of patterns) {
          if (!p || p === '*') continue;
          if (p.startsWith('!')) {
            const negated = p.slice(1);
            if (negated && wildcardToRegExp(negated).test(label)) {
              return false;
            }
          } else if (wildcardToRegExp(p).test(label)) {
            matched = true;
          }
        }
        return matched;
      };

      const matchesGlobalWildcardBlock = (label: string, patterns: string[]): boolean => {
        if (!patterns.includes('*')) return false;
        for (const p of patterns) {
          if (p.startsWith('!')) {
            const negated = p.slice(1);
            if (negated && wildcardToRegExp(negated).test(label)) {
              return false;
            }
          }
        }
        return true;
      };

      /** The first setting wins, `none` included; only `ProxyJump none` still lets a ProxyCommand through. */
      const effectiveProxy = (settings: ProxySetting[]): ProxySetting | undefined => {
        const isNone = (setting: ProxySetting): boolean => setting.value.toLowerCase() === 'none';
        const isSkipped = settings[0]?.directive === 'ProxyJump' && isNone(settings[0]);
        const winner = isSkipped ? settings.find((setting) => setting.directive === 'ProxyCommand') : settings[0];
        return winner && !isNone(winner) ? winner : undefined;
      };

      const localUsername = os.userInfo().username;
      const readEntry = (label: string): SSHConfigHost & { proxyJump?: string } => {
        const specific = blocks.filter((block) => matchesSpecificBlock(label, block.patterns));
        // The first value wins; `Host *` only fills the gaps, wherever it stands.
        const matching = [...new Set([...specific, ...blocks.filter((block) => matchesGlobalWildcardBlock(label, block.patterns))])];
        const hostname = specific.find((block) => block.hostname !== undefined)?.hostname;
        const port = matching.find((block) => block.port !== undefined)?.port;
        const username = matching.find((block) => block.username !== undefined)?.username;
        const keyPath = matching.find((block) => block.keyPath !== undefined)?.keyPath;
        const forwardAgent = matching.find((block) => block.forwardAgent !== undefined)?.forwardAgent;
        const proxyUseFdpass = matching.find((block) => block.proxyUseFdpass !== undefined)?.proxyUseFdpass;

        const targetHost = (hostname ? hostname.replace(/%([%h])/g, (_token, key) => (key === 'h' ? label : '%')) : label).trim() || label;
        const proxy = effectiveProxy(matching.flatMap((block) => block.proxies));
        const command = proxy?.directive === 'ProxyCommand' ? proxy.value : undefined;
        // Only here the alias is known, the other tokens are replaced when connecting.
        const proxyCommand = command?.replace(/%(.)/g, (token, key) => (key === 'n' ? label : token));
        const isAliasUnsafe = UNSAFE_VALUE.test(label) && proxyCommand !== command;
        const portForwards = matching.flatMap((block) => block.forwards).map((forward) => ({ ...forward, id: newId() }));
        return {
          host: {
            id: newId(),
            label,
            hostname: targetHost,
            port: port ?? 22,
            username: username ?? localUsername,
            authType: keyPath ? 'key' : 'password',
            createdAt: Date.now(),
            ...(keyPath ? { keyPath } : {}),
            ...(forwardAgent ? { agentForwarding: true } : {}),
            ...(portForwards.length > 0 ? { portForwards } : {}),
            ...(proxyCommand && !proxyUseFdpass && !isAliasUnsafe ? { proxyCommand } : {}),
          },
          proxyJump: proxy?.directive === 'ProxyJump' ? proxy.value : undefined,
          unsupportedProxy: command && (proxyUseFdpass || isAliasUnsafe) ? `ProxyCommand ${command}${proxyUseFdpass ? ' (ProxyUseFdpass)' : ''}` : undefined,
        };
      };
      type ConfigEntry = ReturnType<typeof readEntry>;
      const entries = new Map(concreteLabels.map((label) => [label, readEntry(label)]));

      const leadsTo = (from: ConfigEntry, to: ConfigEntry): boolean => {
        const seen = new Set<ConfigEntry>();
        for (let hop: ConfigEntry | undefined = from; hop && !seen.has(hop);) {
          if (hop === to) return true;
          seen.add(hop);
          const nextId: string | undefined = hop.host.jumpHostId;
          hop = [...entries.values()].find((entry) => entry.host.id === nextId);
        }
        return false;
      };

      /** Entry for one hop, `[user@]host[:port]`; `via` is the hop before it. Null if the hop is not understood. */
      const jumpEntry = (hop: string, via: ConfigEntry | null): ConfigEntry | null => {
        const match = hop.replace(/^ssh:\/\//i, '').match(/^(?:([^%]+)@)?(?:\[([^\]%]+)\]|([^:@[\]%]+))(?::(\d+))?$/);
        const port = match?.[4] === undefined ? undefined : parsePort(match[4]);
        if (!match || port === null) return null;
        const name = match[2] ?? match[3];
        const alias = entries.get(name);
        const base = alias ?? readEntry(name);
        const host = { ...base.host, username: match[1] ?? base.host.username, port: port ?? base.host.port };
        if (alias && host.username === alias.host.username && host.port === alias.host.port) {
          if (!via) return alias;
          linkJumpHosts(alias);
          if (alias.host.jumpHostId === via.host.id) return alias;
        }
        // Other user, port or way there than the alias: needs an entry of its own.
        const label = via ? `${hop} über ${via.host.label}` : hop;
        const existing = entries.get(label);
        if (existing) return existing;
        const entry: ConfigEntry = {
          host: { ...host, id: newId(), label, jumpHostId: via?.host.id, proxyCommand: via ? undefined : host.proxyCommand },
          ...(via ? {} : { proxyJump: base.proxyJump, unsupportedProxy: base.unsupportedProxy }),
        };
        entries.set(label, entry);
        linkJumpHosts(entry);
        return entry;
      };

      /** `ProxyJump a,b` connects to a, from there to b and from there to the host. */
      const linked = new Set<ConfigEntry>();
      const linkJumpHosts = (entry: ConfigEntry): void => {
        if (linked.has(entry)) return;
        linked.add(entry);
        if (!entry.proxyJump) return;
        let via: ConfigEntry | null = null;
        for (const hop of entry.proxyJump.split(',')) {
          via = jumpEntry(hop.trim(), via);
          if (!via) break;
        }
        if (!via) entry.unsupportedProxy = `ProxyJump ${entry.proxyJump}`;
        else if (!leadsTo(via, entry)) entry.host.jumpHostId = via.host.id;
      };
      for (const entry of [...entries.values()]) linkJumpHosts(entry);

      return Array.from(entries.values(), ({ host, unsupportedProxy }) => ({ host, unsupportedProxy }));
    } catch (err) {
      console.error('Failed to parse ~/.ssh/config:', err);
      return [];
    }
  }
}
