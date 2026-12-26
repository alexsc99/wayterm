import { afterEach, describe, expect, it, vi } from 'vitest';
import { reconcileWorkspace } from '../src/components/terminal/workspace';
import type { SSHHost, SSHSession } from '../src/types';
import {
  arrangeSessions,
  captureWorkspace,
  createSession,
  findNameProblem,
  loadSavedWorkspaces,
  MAX_WORKSPACE_NAME_LENGTH,
  normalizeWorkspaceName,
  parseSavedTab,
  parseSavedWorkspaces,
  SAVED_WORKSPACES_STORAGE_KEY,
  storeSavedWorkspaces,
  summarizeWorkspace,
  type SavedWorkspace,
} from '../src/utils/savedWorkspaces';

const host = (id: string, extra: Partial<SSHHost> = {}): SSHHost => ({
  id,
  label: id,
  hostname: `${id}.example.com`,
  port: 22,
  username: 'root',
  authType: 'password',
  ...extra,
} as SSHHost);

const web = host('web', { password: 'geheim-1', jumpSecrets: { jump: { server: 'a', password: 'geheim-2' } } });
const db = host('db', { passphrase: 'geheim-3' });

const sessions: SSHSession[] = [
  { id: 's1', type: 'ssh', host: web, connected: true, title: 'web' },
  { id: 's2', type: 'local', connected: true, title: 'Mac', titleLocked: true },
  { id: 's3', type: 'ssh', host: db, connected: false, title: 'Datenbank', titleLocked: true, neededUser: true },
  { id: 's4', type: 'serial', serialConfig: { path: '/dev/cu.usb', baudRate: 9600, parity: 'mark' }, connected: true, title: 'usb (9600)' },
];

const workspace = (extra: Partial<SavedWorkspace> = {}): SavedWorkspace => ({
  id: 'w1',
  name: 'Morgenrunde',
  ...captureWorkspace(sessions, { layout: 'columns', panes: ['s3', 's1'], focused: 1 }),
  ...extra,
});

/** What is left after it was saved and read again. */
const reload = (...workspaces: unknown[]) => parseSavedWorkspaces(JSON.stringify(workspaces));

const ids = ['n1', 'n2', 'n3', 'n4'];

describe('captureWorkspace', () => {
  it('keeps order, own titles, type and split view of the tabs', () => {
    expect(reload(workspace())).toEqual([
      {
        id: 'w1',
        name: 'Morgenrunde',
        tabs: [
          { type: 'ssh', title: 'web', hostId: 'web' },
          { type: 'local', title: 'Mac', titleLocked: true },
          { type: 'ssh', title: 'Datenbank', titleLocked: true, hostId: 'db' },
          { type: 'serial', title: 'usb (9600)', serialConfig: { path: '/dev/cu.usb', baudRate: 9600, parity: 'mark' } },
        ],
        layout: 'columns',
        panes: [2, 0],
        focused: 1,
      },
    ]);
  });

  it('saves neither hosts nor secrets', () => {
    const saved = JSON.stringify(workspace());
    expect(saved).not.toContain('geheim');
    expect(saved).not.toContain('example.com');
    expect(saved).not.toContain('root');
  });

  it('keeps empty panes, also of tabs that are gone', () => {
    const { panes } = captureWorkspace(sessions, { layout: 'grid', panes: ['s1', null, 'gone', 's2'], focused: 0 });
    expect(panes).toEqual([0, null, null, 1]);
  });

  it('falls back to a single pane if the split view is unknown', () => {
    expect(captureWorkspace(sessions, null)).toMatchObject({ layout: 'single', panes: [0], focused: 0 });
  });
});

describe('createSession', () => {
  it('opens the host as it is saved today, under its present name', () => {
    const renamed = { ...web, label: 'web-neu', port: 2222 };
    expect(createSession({ type: 'ssh', title: 'web', hostId: 'web' }, 'n1', [db, renamed])).toMatchObject({
      id: 'n1',
      type: 'ssh',
      host: renamed,
      connected: false,
      title: 'web-neu',
    });
  });

  it('keeps a title the user has chosen', () => {
    const session = createSession({ type: 'ssh', title: 'Mein Server', titleLocked: true, hostId: 'web' }, 'n1', [web]);
    expect(session).toMatchObject({ title: 'Mein Server', titleLocked: true });
  });

  it('gives null for a deleted host, but opens other tabs without one', () => {
    expect(createSession({ type: 'ssh', title: 'web', hostId: 'web' }, 'n1', [db])).toBeNull();
    expect(createSession({ type: 'local', title: 'Mac' }, 'n2', [])).toMatchObject({ type: 'local', title: 'Mac' });
    expect(createSession({ type: 'serial', title: 'usb', serialConfig: { path: '/dev/cu.usb', baudRate: 9600 } }, 'n3', []))
      .toMatchObject({ type: 'serial', serialConfig: { path: '/dev/cu.usb', baudRate: 9600 } });
  });
});

describe('arrangeSessions', () => {
  it('puts the new tabs into the panes of the old ones', () => {
    expect(arrangeSessions(workspace(), ids)).toEqual({ layout: 'columns', panes: ['n3', 'n1'], focused: 1 });
  });

  it('is not changed by the tab list that follows', () => {
    const shown = arrangeSessions(workspace(), ids);
    const known = new Set(['old', ...ids]);
    expect(reconcileWorkspace(shown, { ids: known, active: 'n1' }, ['old', ...ids], 'n1')).toBe(shown);
  });

  it('leaves the pane of a skipped tab empty and focuses one with a tab', () => {
    expect(arrangeSessions(workspace(), [null, 'n2', 'n3', 'n4'])).toEqual({ layout: 'columns', panes: ['n3', null], focused: 0 });
  });

  it('shows another tab if all in the panes were skipped', () => {
    expect(arrangeSessions(workspace(), [null, 'n2', null, 'n4'])).toEqual({ layout: 'single', panes: ['n2'], focused: 0 });
    expect(arrangeSessions(workspace(), [null, null, null, null])).toEqual({ layout: 'single', panes: [null], focused: 0 });
  });
});

describe('parseSavedWorkspaces', () => {
  it('survives anything that is not a list of tab groups', () => {
    for (const raw of [null, '', '{', 'null', '5', '{"id":"w1"}', '"text"']) expect(parseSavedWorkspaces(raw)).toEqual([]);
    expect(reload(null, 5, 'x', [], {}, { id: 'w', name: 'Ohne Tabs' }, workspace({ id: '' }), workspace({ name: '  ' }), workspace({ tabs: [] })))
      .toEqual([]);
  });

  it('drops invalid tabs and keeps the others in their panes', () => {
    const [web1, mac, db1] = workspace().tabs;
    const broken = { ...workspace(), tabs: [{ type: 'ssh', title: 'ohne Host' }, web1, null, mac, db1], layout: 'grid', panes: [4, 0, 1, 3], focused: 2 };
    expect(reload(broken)).toEqual([
      { id: 'w1', name: 'Morgenrunde', tabs: [web1, mac, db1], layout: 'grid', panes: [2, null, 0, 1], focused: 2 },
    ]);
  });

  it('corrects panes that do not fit the layout', () => {
    expect(reload({ ...workspace(), panes: [0] })[0].panes).toEqual([0, null]);
    expect(reload({ ...workspace(), panes: [0, 1, 2, 3] })[0].panes).toEqual([0, 1]);
    expect(reload({ ...workspace(), panes: 'length' })[0].panes).toEqual([null, null]);
    expect(reload({ ...workspace(), panes: ['length', -1] })[0].panes).toEqual([null, null]);
    // A tab can only be on the screen once.
    expect(reload({ ...workspace(), panes: [1, 1] })[0].panes).toEqual([1, null]);
  });

  it('corrects an unknown layout and focus', () => {
    expect(reload({ ...workspace(), layout: 'constructor' })[0]).toMatchObject({ layout: 'single', panes: [2], focused: 0 });
    for (const focused of [2, -1, 0.5, '1', null]) expect(reload({ ...workspace(), focused })[0].focused).toBe(0);
  });

  it('keeps the first of several groups with the same id', () => {
    expect(reload(workspace(), workspace({ name: 'Doppelt' }), workspace({ id: 'w2' })).map(({ id, name }) => [id, name])).toEqual([
      ['w1', 'Morgenrunde'],
      ['w2', 'Morgenrunde'],
    ]);
  });

  it('takes over nothing but known fields', () => {
    const extra = { ...workspace(), secret: 'x', tabs: [{ type: 'ssh', title: 'web', hostId: 'web', host: web, password: 'geheim' }] };
    expect(JSON.stringify(reload(extra))).not.toMatch(/geheim|secret/);
  });
});

describe('parseSavedTab', () => {
  it('needs a usable serial port', () => {
    const tab = (serialConfig: unknown) => parseSavedTab({ type: 'serial', title: 'usb', serialConfig });
    for (const config of [undefined, {}, { path: '', baudRate: 9600 }, { path: '/dev/x', baudRate: 0 }, { path: '/dev/x', baudRate: '9600' }]) {
      expect(tab(config)).toBeNull();
    }
    expect(tab({ path: '/dev/x', baudRate: 9600, dataBits: 9, stopBits: 1.5, parity: 'maybe', flowControl: 'rtscts' })?.serialConfig)
      .toEqual({ path: '/dev/x', baudRate: 9600, stopBits: 1.5, flowControl: 'rtscts' });
  });

  it('refuses unknown types', () => {
    expect(parseSavedTab({ type: 'telnet', title: 'x' })).toBeNull();
    expect(parseSavedTab({ type: 'local' })).toBeNull();
  });
});

describe('storage', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('writes and reads the groups', () => {
    const items = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => items.set(key, value) });
    expect(loadSavedWorkspaces()).toEqual([]);
    expect(storeSavedWorkspaces([workspace()])).toBe(true);
    expect([...items.keys()]).toEqual([SAVED_WORKSPACES_STORAGE_KEY]);
    expect(loadSavedWorkspaces()).toEqual(reload(workspace()));
  });

  it('reports that there is no space left', () => {
    vi.stubGlobal('localStorage', { setItem: () => { throw new Error('QuotaExceededError'); } });
    expect(storeSavedWorkspaces([workspace()])).toBe(false);
    expect(loadSavedWorkspaces()).toEqual([]);
  });
});

describe('names', () => {
  it('are tidied up and shortened', () => {
    expect(normalizeWorkspaceName('  Morgen \n runde ')).toBe('Morgen runde');
    expect(normalizeWorkspaceName('x'.repeat(200))).toHaveLength(MAX_WORKSPACE_NAME_LENGTH);
  });

  it('must be there and unique', () => {
    const saved = [workspace(), workspace({ id: 'w2', name: 'Übergabe' })];
    expect(findNameProblem('  ', saved)).toBe('Gib einen Namen ein.');
    expect(findNameProblem('morgenrunde ', saved)).toContain('gibt es schon');
    expect(findNameProblem('übergabe', saved)).toContain('gibt es schon');
    expect(findNameProblem('Abendrunde', saved)).toBeNull();
    // A group may keep its own name.
    expect(findNameProblem('MORGENRUNDE', saved, 'w1')).toBeNull();
    expect(findNameProblem('Morgenrunde', saved, 'w2')).toContain('gibt es schon');
  });
});

describe('summarizeWorkspace', () => {
  it('names the tabs as they will be called', () => {
    expect(summarizeWorkspace(workspace(), [{ ...web, label: 'web-neu' }])).toBe('4 Tabs: web-neu, Mac, Datenbank, usb (9600)');
    expect(summarizeWorkspace(workspace({ tabs: [{ type: 'local', title: 'Mac' }] }), [])).toBe('1 Tab: Mac');
  });
});
