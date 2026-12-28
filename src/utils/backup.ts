import type { SSHHost } from '../types';
import type { BackupResult, BackupSettings } from '../types/backup';
import { serverAddress } from './credentials';
import { findGroup } from './hostEdit';
import { folderNames, groupNames } from './hostGroups';
import { HOST_FOLDERS_STORAGE_KEY, readFolders } from './hostFolders';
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

/** What an import has done with the hosts, one line each. */
export function describeResult({ added, replaced, kept, completed }: Omit<BackupResult, 'hosts' | 'savedIds'>): string[] {
  const lines = [
    { count: added, text: 'hinzugefügt' },
    { count: replaced, text: 'durch die Fassung der Datei ersetzt' },
    { count: completed, text: 'um gespeicherte Zugangsdaten ergänzt' },
    { count: kept, text: 'mit Abweichungen unverändert gelassen' },
  ].filter(({ count }) => count > 0).map(({ count, text }) => `${countHosts(count)} ${text}`);
  return added + replaced + completed > 0 ? lines : ['Deine Hosts sind unverändert', ...lines];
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

/** Names of the fields that differ. Secrets and the time of creation do not count. */
export const differences = (mine: SSHHost, theirs: SSHHost): string[] =>
  (Object.keys(FIELD_NAMES) as (keyof typeof FIELD_NAMES)[])
    .filter((field) => canonical(mine[field]) !== canonical(theirs[field]))
    .map((field) => FIELD_NAMES[field]);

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
