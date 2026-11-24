const COMMAND_HISTORY_STORAGE_KEY = 'putty_plus_command_history';
const MAX_ENTRIES_PER_KEY = 100;
const MAX_KEYS = 50;

// Key order of the stored object encodes recency (least recently used first).
// Note: integer-like keys are always enumerated first by JS objects.
type HistoryStore = Map<string, string[]>;

function sanitizeEntries(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const entries: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const command = item.trimEnd();
    if (!command) continue;
    const existing = entries.indexOf(command);
    if (existing !== -1) entries.splice(existing, 1);
    entries.push(command);
  }
  return entries.slice(-MAX_ENTRIES_PER_KEY);
}

function readStore(): HistoryStore {
  const store: HistoryStore = new Map();
  try {
    const raw = localStorage.getItem(COMMAND_HISTORY_STORAGE_KEY);
    if (!raw) return store;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return store;
    for (const [key, value] of Object.entries(parsed)) {
      const entries = sanitizeEntries(value);
      if (entries.length > 0) store.set(key, entries);
    }
  } catch {
    return new Map();
  }
  while (store.size > MAX_KEYS) {
    store.delete(store.keys().next().value as string);
  }
  return store;
}

function writeStore(store: HistoryStore): void {
  try {
    localStorage.setItem(COMMAND_HISTORY_STORAGE_KEY, JSON.stringify(Object.fromEntries(store)));
  } catch {
    // Ignore storage quota errors
  }
}

/** Returns the history for `key`, newest entry last. */
export function loadCommandHistory(key: string): string[] {
  return [...(readStore().get(key) ?? [])];
}

export function addCommandHistoryEntry(key: string, command: string): string[] {
  const store = readStore();
  const current = store.get(key) ?? [];
  const entry = command.trimEnd();
  if (!entry) return [...current];

  const next = current.filter((item) => item !== entry);
  next.push(entry);
  const capped = next.slice(-MAX_ENTRIES_PER_KEY);

  // Re-insert to mark the key as most recently used.
  store.delete(key);
  store.set(key, capped);
  while (store.size > MAX_KEYS) {
    store.delete(store.keys().next().value as string);
  }
  writeStore(store);
  return [...capped];
}

export function clearCommandHistory(key: string): void {
  const store = readStore();
  if (!store.delete(key)) return;
  writeStore(store);
}
