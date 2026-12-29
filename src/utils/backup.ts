import type { SavedLogin, SSHHost } from '../types';
import type { BackupLogin, BackupResult, BackupSettings } from '../types/backup';
import { serverAddress } from './credentials';
import { findGroup } from './hostEdit';
import { folderNames, groupNames } from './hostGroups';
import { HOST_FOLDERS_STORAGE_KEY, readFolders } from './hostFolders';
import { MAX_LOGIN_NAME_LENGTH } from './logins';
import { DEFAULT_SNIPPETS } from './snippets';
import { DEFAULT_TERMINAL_SETTINGS } from './terminalSettings';
import { describeForward } from './tunnels';

export const MIN_BACKUP_PASSWORD_LENGTH = 8;

/** `Wayterm-Sicherung-2026-03-01.json` */
export function backupFileName(date: Date): string {
  const [month, day] = [date.getMonth() + 1, date.getDate()].map((value) => String(value).padStart(2, '0'));
  return `Wayterm-Sicherung-${date.getFullYear()}-${month}-${day}.json`;
}

/** Why the typed password cannot be used for a backup, or null. */
export function findPasswordProblem(password: string, repetition: string): string | null {
  if (password.length < MIN_BACKUP_PASSWORD_LENGTH) return `Nimm mindestens ${MIN_BACKUP_PASSWORD_LENGTH} Zeichen.`;
  if (repetition === '') return 'Wiederhole das Passwort.';
  return password === repetition ? null : 'Die beiden Passwörter sind verschieden.';
}

export const countHosts = (count: number): string => `${count} ${count === 1 ? 'Host' : 'Hosts'}`;

/** What an import has done with the hosts, one line each, and with the logins. */
export function describeResult({ added, replaced, kept, completed, loginCounts }: Omit<BackupResult, 'hosts' | 'savedIds'>): string[] {
  const lines = [
    { count: added, text: 'hinzugefügt' },
    { count: replaced, text: 'durch die Fassung der Datei ersetzt' },
    { count: completed, text: 'um gespeicherte Zugangsdaten ergänzt' },
    { count: kept, text: 'mit Abweichungen unverändert gelassen' },
  ].filter(({ count }) => count > 0).map(({ count, text }) => `${countHosts(count)} ${text}`);
  const logins = loginCounts ? [
    { count: loginCounts.added, text: 'hinzugefügt' },
    { count: loginCounts.replaced, text: 'durch die Fassung der Datei ersetzt' },
    { count: loginCounts.completed, text: 'um Passwort oder Passphrase ergänzt' },
    { count: loginCounts.kept, text: 'mit Abweichungen unverändert gelassen' },
  ].filter(({ count }) => count > 0).map(({ count, text }) => `${count} ${text}`) : [];
  return [
    ...(added + replaced + completed > 0 ? lines : ['Deine Hosts sind unverändert', ...lines]),
    ...(logins.length > 0 ? [`Zugangsdaten: ${logins.join(', ')}`] : []),
  ];
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// ── Settings ───────────────────────────────────────────────────────────

interface Setting {
  key: string;
  name: string;
  /** `items`: a list whose entries have an id, by which it is merged. `folders`: names that are added. All others are replaced. */
  type: 'items' | 'folders' | 'list' | 'object' | 'flag';
}

/** All that a backup may hold of localStorage. No other key is read or written. */
const SETTINGS: readonly Setting[] = [
  { key: HOST_FOLDERS_STORAGE_KEY, name: 'Ordner der Hosts', type: 'folders' },
  { key: 'putty_plus_snippets', name: 'Snippets', type: 'items' },
  { key: 'putty_plus_workspaces', name: 'Tab-Gruppen', type: 'items' },
  { key: 'putty_plus_highlight_rules', name: 'Hervorhebungsregeln', type: 'list' },
  { key: 'putty_plus_mobaxterm_colors', name: 'Hervorhebung an oder aus', type: 'flag' },
  { key: 'putty_plus_terminal_settings', name: 'Terminal-Einstellungen', type: 'object' },
  { key: 'putty_plus_appearance', name: 'Erscheinungsbild', type: 'object' },
];

const parse = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};

function isUsable({ type }: Setting, value: unknown): boolean {
  if (type === 'flag') return typeof value === 'boolean';
  return type === 'object' ? isRecord(value) : Array.isArray(value);
}

/** Only what belongs into a backup and can be read. The loaders of the settings check the details. */
export function pickSettings(raw: unknown): BackupSettings {
  const picked: BackupSettings = {};
  if (!isRecord(raw)) return picked;
  for (const setting of SETTINGS) {
    const value = raw[setting.key];
    if (typeof value === 'string' && isUsable(setting, parse(value))) picked[setting.key] = value;
  }
  return picked;
}

export const readSettings = (storage: Pick<Storage, 'getItem'>): BackupSettings =>
  pickSettings(Object.fromEntries(SETTINGS.map(({ key }) => [key, storage.getItem(key)])));

/** Names for the user, lists with the number of their entries. */
export function describeSettings(settings: BackupSettings): string[] {
  return SETTINGS.filter(({ key }) => key in settings).map(({ key, name }) => {
    const value = parse(settings[key]);
    return Array.isArray(value) ? `${name} (${value.length})` : name;
  });
}

export interface SettingsRisk {
  text: string;
  /** Command of a snippet or a folder, in the words of the file. */
  detail?: string;
}

/** What an import of the settings would change without a word although the user should know it. */
export function findSettingsRisks(own: BackupSettings, theirs: BackupSettings): SettingsRisk[] {
  const listOf = (raw: string | undefined): unknown => (raw === undefined ? undefined : parse(raw));
  const recordOf = (raw: string | undefined): Record<string, unknown> => {
    const value = listOf(raw);
    return isRecord(value) ? value : {};
  };
  const ownSnippets = listOf(own['putty_plus_snippets']) ?? DEFAULT_SNIPPETS;
  const commandOf = new Map((Array.isArray(ownSnippets) ? ownSnippets : []).filter(isRecord).map(({ id, command }) => [id, command]));
  const theirSnippets = listOf(theirs['putty_plus_snippets']);
  const snippets = (Array.isArray(theirSnippets) ? theirSnippets : [])
    .filter(isRecord)
    .filter(({ id, command }) => typeof command === 'string' && commandOf.get(id) !== command)
    .map(({ id, title, command }) => ({
      text: `Snippet „${String(title)}“, ${commandOf.has(id) ? 'ersetzt den Befehl von deinem' : 'neu'}:`,
      detail: String(command),
    }));

  const terminal = theirs['putty_plus_terminal_settings'];
  if (terminal === undefined) return snippets;
  const now = { ...DEFAULT_TERMINAL_SETTINGS, ...recordOf(own['putty_plus_terminal_settings']) };
  const then = { ...DEFAULT_TERMINAL_SETTINGS, ...recordOf(terminal) };
  const isLogChanged = !now.sessionLogging || now.sessionLogDirectory !== then.sessionLogDirectory;
  return [
    ...snippets,
    ...(then.sessionLogging === true && isLogChanged
      ? [{ text: 'Die Ausgabe aller Sitzungen wird mitgeschrieben, in diesen Ordner:', detail: String(then.sessionLogDirectory || '~/Documents/Wayterm Logs') }]
      : []),
    ...(then.confirmMultilinePaste === false && now.confirmMultilinePaste ? [{ text: 'Vor mehrzeiligem Einfügen wird nicht mehr gefragt.' }] : []),
    ...(then.allowOsc52 === true && !now.allowOsc52 ? [{ text: 'Programme auf Servern dürfen in deine Zwischenablage schreiben.' }] : []),
  ];
}

/** Entries of `theirs` replace those with the same id, new ones go to the end. */
function mergeItems(mine: string | null, theirs: string): string {
  const own = mine === null ? [] : parse(mine);
  const incoming = new Map<unknown, unknown>();
  for (const item of parse(theirs) as unknown[]) {
    if (isRecord(item) && typeof item.id === 'string') incoming.set(item.id, item);
  }
  const merged = (Array.isArray(own) ? own : []).map((item: unknown) => {
    const replacement = isRecord(item) ? incoming.get(item.id) : undefined;
    if (!replacement) return item;
    incoming.delete((replacement as Record<string, unknown>).id);
    return replacement;
  });
  return JSON.stringify([...merged, ...incoming.values()]);
}

const mergeFolders = (mine: string | null, theirs: string): string =>
  JSON.stringify(folderNames([], [...readFolders(mine), ...readFolders(theirs)]));

/** Writes the settings of a backup, all of them or, if the storage is full, none. */
export function importSettings(storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>, settings: BackupSettings): void {
  const picked = pickSettings(settings);
  const chosen = SETTINGS.filter(({ key }) => key in picked);
  const former = chosen.map(({ key }) => ({ key, value: storage.getItem(key) }));
  try {
    chosen.forEach(({ key, type }, index) => {
      const merge = type === 'items' ? mergeItems : type === 'folders' ? mergeFolders : undefined;
      storage.setItem(key, merge ? merge(former[index].value, picked[key]) : picked[key]);
    });
  } catch (error) {
    // First make room, or the old values might not fit either.
    for (const { key } of former) storage.removeItem(key);
    for (const { key, value } of former) if (value !== null) storage.setItem(key, value);
    throw error;
  }
}

// ── Hosts ──────────────────────────────────────────────────────────────

type IgnoredField = 'id' | 'password' | 'passphrase' | 'jumpSecrets' | 'createdAt' | 'onlyOwnKey';

const FIELD_NAMES: Readonly<Record<Exclude<keyof SSHHost, IgnoredField>, string>> = {
  label: 'Name',
  hostname: 'Adresse',
  port: 'Port',
  username: 'Benutzer',
  authType: 'Anmeldung',
  keyPath: 'Schlüsseldatei',
  loginId: 'Zugangsdaten',
  jumpHostId: 'Jump-Host',
  proxyCommand: 'Proxy-Befehl',
  agentForwarding: 'Agent-Weiterleitung',
  portForwards: 'Port-Weiterleitungen',
  shellIntegration: 'Shell-Integration',
  startupCommand: 'Startbefehl',
  group: 'Ordner',
  color: 'Farbe',
  favorite: 'Favorit',
  isProduction: 'Produktivserver',
};

/** JSON with sorted keys, because the order of the keys says nothing. */
const canonical = (value: unknown): string | undefined =>
  JSON.stringify(value, (_key, inner: unknown) =>
    isRecord(inner) ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : 1))) : inner);

/** They come from the login, if there is one. */
const LOGIN_FIELDS = ['username', 'authType', 'keyPath'] as const;

const hasSameLoginFields = (a: Pick<SSHHost, (typeof LOGIN_FIELDS)[number]>, b: Pick<SSHHost, (typeof LOGIN_FIELDS)[number]>): boolean =>
  LOGIN_FIELDS.every((field) => (a[field] || undefined) === (b[field] || undefined));

/** Names of the fields that differ. Secrets and the time of creation do not count, nor does what comes from the same login. */
export const differences = (mine: SSHHost, theirs: SSHHost): string[] => {
  const isOwn = mine.loginId === undefined || mine.loginId !== theirs.loginId;
  return (Object.keys(FIELD_NAMES) as (keyof typeof FIELD_NAMES)[])
    .filter((field) => isOwn || !(LOGIN_FIELDS as readonly string[]).includes(field))
    .filter((field) => canonical(mine[field]) !== canonical(theirs[field]))
    .map((field) => FIELD_NAMES[field]);
};

export interface HostPair {
  mine: SSHHost;
  theirs: SSHHost;
}

export interface BackupComparison {
  added: SSHHost[];
  changed: HostPair[];
  same: HostPair[];
  /** Their jump host is neither in the file nor saved here. They come without one, as if it had been deleted. */
  withoutJumpHost: Set<SSHHost>;
  /** New ones whose server is already saved here as another host. */
  duplicates: SSHHost[];
}

/** What an import of `fileHosts` would mean. Hosts belong together if they have the same id. */
export function compareWithSaved(fileHosts: readonly SSHHost[], savedHosts: readonly SSHHost[]): BackupComparison {
  const saved = new Map(savedHosts.map((host) => [host.id, host]));
  const savedServers = new Set(savedHosts.map(serverAddress));
  const groups = groupNames(savedHosts);
  const known = new Set([...saved.keys(), ...fileHosts.map(({ id }) => id)]);
  const comparison: BackupComparison = { added: [], changed: [], same: [], withoutJumpHost: new Set(), duplicates: [] };
  for (const host of fileHosts) {
    // `web` belongs to the group `Web` here, like when it is typed.
    const group = host.group && (findGroup(host.group, groups) ?? host.group);
    const theirs = { ...host, ...(group ? { group } : {}) };
    if (theirs.jumpHostId && !known.has(theirs.jumpHostId)) {
      delete theirs.jumpHostId;
      comparison.withoutJumpHost.add(theirs);
    }
    const mine = saved.get(theirs.id);
    if (mine) {
      comparison[differences(mine, theirs).length > 0 ? 'changed' : 'same'].push({ mine, theirs });
    } else {
      comparison.added.push(theirs);
      if (savedServers.has(serverAddress(theirs))) comparison.duplicates.push(theirs);
    }
  }
  return comparison;
}

// ── Logins that several hosts share ─────────────────────────────────────

const LOGIN_FIELD_NAMES = { name: 'Name', username: 'Benutzer', authType: 'Anmeldung', keyPath: 'Schlüsseldatei' } as const;

export const loginDifferences = (mine: BackupLogin, theirs: BackupLogin): string[] =>
  (Object.keys(LOGIN_FIELD_NAMES) as (keyof typeof LOGIN_FIELD_NAMES)[])
    .filter((field) => (mine[field] || undefined) !== (theirs[field] || undefined))
    .map((field) => LOGIN_FIELD_NAMES[field]);

export interface LoginPair {
  mine: SavedLogin;
  theirs: BackupLogin;
}

export interface LoginComparison {
  added: BackupLogin[];
  changed: LoginPair[];
  same: LoginPair[];
}

/** What an import of `fileLogins` would mean. Like hosts, they belong together if they have the same id. */
export function compareLogins(fileLogins: readonly BackupLogin[], savedLogins: readonly SavedLogin[]): LoginComparison {
  const comparison: LoginComparison = { added: [], changed: [], same: [] };
  for (const theirs of fileLogins) {
    const mine = savedLogins.find(({ id }) => id === theirs.id);
    if (mine) comparison[loginDifferences(mine, theirs).length > 0 ? 'changed' : 'same'].push({ mine, theirs });
    else comparison.added.push(theirs);
  }
  return comparison;
}

/** A password is for an account, a passphrase for a key. */
export const hasSameSecret = (a: BackupLogin, b: BackupLogin): boolean =>
  a.authType === b.authType && (a.authType === 'key' ? a.keyPath === b.keyPath : a.username === b.username);

/** Whether a login has a password or passphrase after the import. `isInFile`: there is one to take over. */
function hasSecretThen(mine: SavedLogin | undefined, theirs: BackupLogin | undefined, isInFile: boolean, isReplacing: boolean): boolean {
  const hasMine = mine?.hasSecret === true && !mine.isUnreadable;
  if (!mine || !theirs) return hasMine || isInFile;
  if (hasSameSecret(mine, theirs)) return hasMine || isInFile;
  return isReplacing ? isInFile : hasMine;
}

export interface ImportOptions {
  fileHosts: readonly SSHHost[];
  fileLogins: readonly BackupLogin[];
  savedHosts: readonly SSHHost[];
  savedLogins: readonly SavedLogin[];
  /** Hosts and logins that differ are replaced by those of the file. */
  isReplacing: boolean;
  /** Hosts of the file may use logins that are saved here. */
  mayUseMyLogins: boolean;
  /** Whether the file has a password or passphrase for the login, and it can be read. */
  hasFileSecret: (loginId: string) => boolean;
}

/** A host that would send the password of one of my logins to other servers than before. */
export interface AskingHost {
  host: SSHHost;
  /** The jump hosts to it, the nearest first, as they would be then. */
  way: SSHHost[];
  /** The login would be new for this place. */
  isReceiver: boolean;
  /** The file changes a jump host in front of it. */
  isBehind: boolean;
}

export interface ImportPlan extends BackupComparison {
  /** My hosts. Those that have got data of their own since their login was lost do not go back to it, nor to a lost jump host. */
  mine: SSHHost[];
  asking: AskingHost[];
  /** Ids of jump hosts that keep their own connection, so the secrets of the file are not for them. */
  staying: Set<string>;
}

/** Whether both are the same machine. A private address alone does not tell that, the way to it does. */
const isSameServer = (a: SSHHost, b: SSHHost): boolean =>
  a.hostname.toLowerCase() === b.hostname.toLowerCase() && a.port === b.port &&
  (['jumpHostId', 'proxyCommand'] as const).every((field) => (a[field] || '') === (b[field] || ''));

/** `host` with the address, the way and the login of `my`. */
function withConnectionOf({ hostname, port, jumpHostId, proxyCommand, username, authType, keyPath, loginId }: SSHHost, host: SSHHost): SSHHost {
  return { ...host, hostname, port, jumpHostId, proxyCommand, username, authType, keyPath, loginId };
}

/** Whether a secret that was entered for one may be sent to the other. */
export const isSameAccount = (a: SSHHost, b: SSHHost): boolean => a.username === b.username && isSameServer(a, b);

/** `host`, whose login may be gone here and come back with the file. Then it only counts if the host has nothing else by now. */
function withoutLostLogin(host: SSHHost, savedIds: ReadonlySet<string>, fileLogins: ReadonlyMap<string, BackupLogin>): SSHHost {
  const returning = savedIds.has(host.loginId ?? '') ? undefined : fileLogins.get(host.loginId ?? '');
  const hasData = returning && (host.password || host.passphrase || !hasSameLoginFields(host, returning));
  return hasData ? { ...host, loginId: undefined } : host;
}

/** For every jump host of mine the hosts behind it that use a login, even if that cannot be read at the moment. */
function findUsersBehind(hosts: ReadonlyMap<string, SSHHost>): Map<string, SSHHost[]> {
  const users = new Map<string, SSHHost[]>();
  for (const host of hosts.values()) {
    if (host.loginId === undefined) continue;
    // Also if the way is too long or a circle: a change may put the host within reach.
    const way = new Set([host.id]);
    for (let hop = hosts.get(host.jumpHostId ?? ''); hop && !way.has(hop.id); hop = hosts.get(hop.jumpHostId ?? '')) {
      way.add(hop.id);
      const others = users.get(hop.id);
      if (others) others.push(host);
      else users.set(hop.id, [host]);
    }
  }
  return users;
}

/**
 * What an import would do with the hosts, for the dialog and for the import itself. A login is only an id in the file, and
 * whoever has written that may have put mine to a server of theirs, or a jump host of theirs in front of mine. So my logins
 * stay with the hosts that have them already and still lead to the same place. All others only get them with the consent
 * of the user, and otherwise the user and secret of the file as data of their own.
 */
export function planImport(options: ImportOptions): ImportPlan {
  const { fileHosts, savedHosts, savedLogins, isReplacing, mayUseMyLogins, hasFileSecret } = options;
  const fileLogins = new Map(options.fileLogins.map((login) => [login.id, login]));
  const saved = new Map(savedLogins.map((login) => [login.id, login]));
  const savedIds = new Set(saved.keys());
  const isHere = new Set(savedHosts.map(({ id }) => id));
  const isInFile = new Set(fileHosts.map(({ id }) => id));
  const mine = savedHosts.map((host) => withoutLostLogin(host, savedIds, fileLogins)).map((host) => {
    // Its jump host is gone, so it connects directly. The one that comes with the file must not get in between.
    const isLost = host.loginId !== undefined && !isHere.has(host.jumpHostId ?? '') && isInFile.has(host.jumpHostId ?? '');
    return isLost ? { ...host, jumpHostId: undefined } : host;
  });
  const mineById = new Map(mine.map((host) => [host.id, host]));
  const known = new Set([...mineById.keys(), ...fileHosts.map(({ id }) => id)]);
  // An unknown jump host is no other way, because the host connects without one.
  const isSamePlace = (...hosts: [SSHHost, SSHHost]): boolean => {
    const [a, b] = hosts.map((host) => (known.has(host.jumpHostId ?? '') ? host : { ...host, jumpHostId: undefined }));
    return isSameServer(a, b);
  };
  const usersBehind = findUsersBehind(mineById);
  const asking = new Map<string, Omit<AskingHost, 'way'>>();
  const staying: ImportPlan['staying'] = new Set();

  const fileHostsById = new Map(fileHosts.map((host) => [host.id, host]));
  /** The jump hosts to `host` if the user allows everything. */
  const wayTo = (host: SSHHost): SSHHost[] => {
    const hostOf = (id = ''): SSHHost | undefined => (isReplacing ? fileHostsById.get(id) ?? mineById.get(id) : mineById.get(id) ?? fileHostsById.get(id));
    const way: SSHHost[] = [];
    for (let hop = hostOf(host.jumpHostId); hop && hop.id !== host.id && !way.includes(hop); hop = hostOf(hop.jumpHostId)) way.push(hop);
    return way;
  };

  /** The login that a host of the file gets here. */
  const loginOf = (theirs: SSHHost, my: SSHHost | undefined): string | undefined => {
    const { loginId } = theirs;
    const isSame = my !== undefined && isSamePlace(my, theirs);
    // Only a file of a version before 1.17 says nothing about logins.
    if (loginId === undefined) return fileLogins.size === 0 && isSame && hasSameLoginFields(my, theirs) ? my.loginId : undefined;
    // If nobody knows the login, only the data tells whether it is the same.
    if (isSame && my.loginId === loginId && (saved.has(loginId) || fileLogins.has(loginId) || hasSameLoginFields(my, theirs))) return loginId;
    const [login, theirLogin] = [saved.get(loginId), fileLogins.get(loginId)];
    if (!login && !theirLogin) return undefined;
    const hasOwnSecret = isSame && my.username === theirs.username && !savedIds.has(my.loginId ?? '') && !!(my.password || my.passphrase);
    // It would be lost without a replacement.
    if (hasOwnSecret && !hasSecretThen(login, theirLogin, hasFileSecret(loginId), isReplacing)) return undefined;
    if (!login) return loginId;
    if (!my || isReplacing) asking.set(theirs.id, { isBehind: false, ...asking.get(theirs.id), host: theirs, isReceiver: true });
    return mayUseMyLogins ? loginId : undefined;
  };

  /** With the user and key of its login, as they will be after the import. */
  const withLogin = (host: SSHHost, loginId: string): SSHHost => {
    const login = (isReplacing ? fileLogins.get(loginId) : undefined) ?? saved.get(loginId) ?? fileLogins.get(loginId);
    if (!login) return { ...host, loginId };
    const { username, authType, keyPath } = login;
    const { keyPath: _keyPath, ...rest } = host;
    return { ...rest, username, authType, ...(keyPath ? { keyPath } : {}), loginId };
  };

  const hosts = fileHosts.map((theirs) => {
    const my = mineById.get(theirs.id);
    const loginId = loginOf(theirs, my);
    if (my && isReplacing && !isSamePlace(my, theirs)) {
      const users = usersBehind.get(my.id) ?? [];
      for (const host of users) asking.set(host.id, { host, isReceiver: false, ...asking.get(host.id), isBehind: true });
      // Or the passwords for the hosts behind it would take another way.
      if (users.length > 0 && !mayUseMyLogins) {
        staying.add(my.id);
        const stayed = withConnectionOf(my, theirs);
        return my.loginId === undefined ? stayed : withLogin(stayed, my.loginId);
      }
    }
    const { loginId: _loginId, ...own } = theirs;
    return loginId === undefined ? own : withLogin(own, loginId);
  });
  return { ...compareWithSaved(hosts, mine), mine, asking: [...asking.values()].map((entry) => ({ ...entry, way: wayTo(entry.host) })), staying };
}

/** Where a password for the host goes: the address and everything on the way there. */
export function describeWay({ host, way }: Pick<AskingHost, 'host' | 'way'>): string {
  const addressOf = ({ hostname, port }: SSHHost): string => `${hostname}:${port}`;
  const { proxyCommand } = way.at(-1) ?? host;
  return [host, ...way].map(addressOf).join(' über ') + (proxyCommand ? ` mit dem Proxy-Befehl „${proxyCommand}“` : '');
}

/** `name`, with a number if there is one like that already. */
export function uniqueName(name: string, taken: readonly string[]): string {
  const isTaken = (candidate: string): boolean => taken.some((other) => other.toLocaleLowerCase('de') === candidate.toLocaleLowerCase('de'));
  // The end of a long name would be cut off, and with it the number.
  const numbered = (number: number): string => `${name.slice(0, MAX_LOGIN_NAME_LENGTH - ` (${number})`.length)} (${number})`;
  if (!isTaken(name)) return name;
  let number = 2;
  while (isTaken(numbered(number))) number++;
  return numbered(number);
}

export interface HostAction {
  kind: 'proxy' | 'startup' | 'forward' | 'agent';
  /** Command or forward, in the words of the file. Empty for the agent. */
  text: string;
}

/** What comes with a host and happens without being asked for, as soon as somebody connects to it. */
export function hostActions({ proxyCommand, startupCommand, portForwards = [], agentForwarding }: SSHHost): HostAction[] {
  return [
    ...(proxyCommand ? [{ kind: 'proxy' as const, text: proxyCommand }] : []),
    ...(startupCommand ? [{ kind: 'startup' as const, text: startupCommand }] : []),
    ...portForwards.map((forward) => ({ kind: 'forward' as const, text: describeForward(forward) })),
    ...(agentForwarding ? [{ kind: 'agent' as const, text: '' }] : []),
  ];
}
