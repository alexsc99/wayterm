import { LAYOUT_GRID, paneCount } from '../components/terminal/model';
import type { Pane, SplitLayout, Workspace } from '../components/terminal/model';
import type { SerialConfig, SSHHost, SSHSession, TerminalSessionType } from '../types';
import { hostName } from './hostGroups';

/** Also part of the backup. */
export const SAVED_WORKSPACES_STORAGE_KEY = 'putty_plus_workspaces';
export const MAX_WORKSPACE_NAME_LENGTH = 60;

/** What it takes to open a tab again: references only (never host objects or secrets). */
export interface SavedTab {
  type: TerminalSessionType;
  title: string;
  /** The user has chosen the title. */
  titleLocked?: boolean;
  hostId?: string;
  serialConfig?: SerialConfig;
}

/** „Tab-Gruppe“: tabs that are opened together, and how they share the screen. */
export interface SavedWorkspace {
  id: string;
  name: string;
  tabs: SavedTab[];
  layout: SplitLayout;
  /** Index in `tabs` for every pane of the layout, null for an empty one. */
  panes: (number | null)[];
  focused: Pane;
}

type WorkspaceContent = Omit<SavedWorkspace, 'id' | 'name'>;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

const oneOf = <T>(value: unknown, allowed: readonly T[]): T | undefined => allowed.find((candidate) => candidate === value);

function parseSerialConfig(value: unknown): SerialConfig | null {
  if (!isRecord(value) || typeof value.path !== 'string' || !value.path) return null;
  if (typeof value.baudRate !== 'number' || !Number.isInteger(value.baudRate) || value.baudRate <= 0) return null;
  const dataBits = oneOf(value.dataBits, [5, 6, 7, 8] as const);
  const stopBits = oneOf(value.stopBits, [1, 1.5, 2] as const);
  const parity = oneOf(value.parity, ['none', 'even', 'mark', 'odd', 'space'] as const);
  const flowControl = oneOf(value.flowControl, ['none', 'rtscts', 'xonxoff'] as const);
  return {
    path: value.path,
    baudRate: value.baudRate,
    ...(dataBits ? { dataBits } : {}),
    ...(stopBits ? { stopBits } : {}),
    ...(parity ? { parity } : {}),
    ...(flowControl ? { flowControl } : {}),
  };
}

/** Null for anything that is not a tab. */
export function parseSavedTab(value: unknown): SavedTab | null {
  if (!isRecord(value) || typeof value.title !== 'string') return null;
  const common = { title: value.title, ...(value.titleLocked === true ? { titleLocked: true } : {}) };
  if (value.type === 'local') return { type: 'local', ...common };
  if (value.type === 'ssh') return typeof value.hostId === 'string' ? { type: 'ssh', ...common, hostId: value.hostId } : null;
  const serialConfig = value.type === 'serial' ? parseSerialConfig(value.serialConfig) : null;
  return serialConfig && { type: 'serial', ...common, serialConfig };
}

export const describeTab = ({ type, title, titleLocked, host, serialConfig }: SSHSession): SavedTab => ({
  type,
  title,
  ...(titleLocked ? { titleLocked } : {}),
  ...(type === 'ssh' ? { hostId: host?.id } : {}),
  ...(type === 'serial' ? { serialConfig } : {}),
});

const findHost = ({ hostId }: SavedTab, hosts: readonly SSHHost[]): SSHHost | undefined => hosts.find(({ id }) => id === hostId);

/** Without a title of its own the tab is called what its host is called today. */
const titleOf = ({ title, titleLocked }: SavedTab, host: SSHHost | undefined): string => (host && !titleLocked ? hostName(host) : title);

/** The tab, still without a connection. Null if its host does not exist any more. */
export function createSession(tab: SavedTab, id: string, hosts: readonly SSHHost[]): SSHSession | null {
  const { type, titleLocked, serialConfig } = tab;
  const host = type === 'ssh' ? findHost(tab, hosts) : undefined;
  if (type === 'ssh' && !host) return null;
  return { id, type, title: titleOf(tab, host), titleLocked, host, serialConfig, connected: false };
}

/** The open tabs and their split view. `shown` is null if nobody knows how they are shown. */
export function captureWorkspace(sessions: readonly SSHSession[], shown: Workspace | null): WorkspaceContent {
  const tabs = sessions.map(describeTab);
  if (!shown) return { tabs, layout: 'single', panes: [0], focused: 0 };
  const panes = shown.panes.map((sessionId) => {
    const index = sessions.findIndex(({ id }) => id === sessionId);
    return index >= 0 ? index : null;
  });
  return { tabs, layout: shown.layout, panes, focused: shown.focused };
}

/** Split view for the tabs once they are open. `sessionIds`: one for every saved tab, null if it was skipped. */
export function arrangeSessions({ layout, panes, focused }: WorkspaceContent, sessionIds: readonly (string | null)[]): Workspace {
  const placed = panes.map((tab) => (tab === null ? null : sessionIds[tab] ?? null));
  const filled = placed.findIndex((id) => id !== null);
  if (filled < 0) return { layout: 'single', panes: [sessionIds.find((id) => id !== null) ?? null], focused: 0 };
  return { layout, panes: placed, focused: placed[focused] === null ? filled : focused };
}

function parseWorkspace(value: unknown): SavedWorkspace | null {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id || typeof value.name !== 'string') return null;
  const name = normalizeWorkspaceName(value.name);
  if (!name || !Array.isArray(value.tabs)) return null;
  const parsed = value.tabs.map(parseSavedTab);
  const tabs = parsed.filter((tab) => tab !== null);
  if (tabs.length === 0) return null;

  const layout = (Object.keys(LAYOUT_GRID) as SplitLayout[]).find((candidate) => candidate === value.layout) ?? 'single';
  const savedPanes: unknown[] = Array.isArray(value.panes) ? value.panes : [];
  const panes: (number | null)[] = [];
  for (let pane = 0; pane < paneCount(layout); pane += 1) {
    const saved = savedPanes[pane];
    const tab = typeof saved === 'number' ? parsed[saved] : null;
    // Dropped tabs move the others up, and no tab can be in two panes.
    const index = tab ? tabs.indexOf(tab) : -1;
    panes.push(index >= 0 && !panes.includes(index) ? index : null);
  }
  const focused = Math.max(0, panes.findIndex((_, pane) => pane === value.focused));
  return { id: value.id, name, tabs, layout, panes, focused };
}

/** Whatever is not a valid tab group is left out. */
export function parseSavedWorkspaces(raw: string | null): SavedWorkspace[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const byId = new Map<string, SavedWorkspace>();
  for (const workspace of parsed.map(parseWorkspace)) {
    if (workspace && !byId.has(workspace.id)) byId.set(workspace.id, workspace);
  }
  return Array.from(byId.values());
}

export function loadSavedWorkspaces(): SavedWorkspace[] {
  try {
    return parseSavedWorkspaces(localStorage.getItem(SAVED_WORKSPACES_STORAGE_KEY));
  } catch {
    return [];
  }
}

/** False if there is no space left: everything stays as it was. */
export function storeSavedWorkspaces(workspaces: readonly SavedWorkspace[]): boolean {
  try {
    localStorage.setItem(SAVED_WORKSPACES_STORAGE_KEY, JSON.stringify(workspaces));
    return true;
  } catch {
    return false;
  }
}

export const normalizeWorkspaceName = (name: string): string =>
  name.replace(/\s+/g, ' ').trim().slice(0, MAX_WORKSPACE_NAME_LENGTH).trim();

/** Why a tab group cannot be called like that, or null. `ownId`: the group that gets the name. */
export function findNameProblem(name: string, workspaces: readonly SavedWorkspace[], ownId?: string): string | null {
  const wanted = normalizeWorkspaceName(name).toLocaleLowerCase('de');
  if (!wanted) return 'Gib einen Namen ein.';
  const isTaken = workspaces.some((other) => other.id !== ownId && other.name.toLocaleLowerCase('de') === wanted);
  return isTaken ? 'Eine Tab-Gruppe mit diesem Namen gibt es schon. Wähle einen anderen Namen.' : null;
}

/** One line about the content, e.g. `3 Tabs: web1, web2, db1`. */
export function summarizeWorkspace({ tabs }: SavedWorkspace, hosts: readonly SSHHost[]): string {
  const titles = tabs.map((tab) => titleOf(tab, findHost(tab, hosts)));
  return `${tabs.length} ${tabs.length === 1 ? 'Tab' : 'Tabs'}: ${titles.join(', ')}`;
}
