import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addCommandHistoryEntry,
  clearCommandHistory,
  loadCommandHistory,
} from '../src/utils/commandHistory';

const STORAGE_KEY = 'putty_plus_command_history';

function createMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key) => data.get(key) ?? null,
    key: (index) => Array.from(data.keys())[index] ?? null,
    removeItem: (key) => {
      data.delete(key);
    },
    setItem: (key, value) => {
      data.set(key, String(value));
    },
  };
}

let storage: Storage;

beforeEach(() => {
  storage = createMemoryStorage();
  vi.stubGlobal('localStorage', storage);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const storedKeys = () => Object.keys(JSON.parse(storage.getItem(STORAGE_KEY) ?? '{}'));

describe('command history', () => {
  it('starts empty', () => {
    expect(loadCommandHistory('host-a')).toEqual([]);
  });

  it('appends entries newest last and persists them per key', () => {
    addCommandHistoryEntry('host-a', 'ls');
    expect(addCommandHistoryEntry('host-a', 'pwd')).toEqual(['ls', 'pwd']);
    addCommandHistoryEntry('host-b', 'whoami');
    expect(loadCommandHistory('host-a')).toEqual(['ls', 'pwd']);
    expect(loadCommandHistory('host-b')).toEqual(['whoami']);
  });

  it('trims trailing whitespace and ignores empty commands', () => {
    expect(addCommandHistoryEntry('k', '  echo hi \n\n')).toEqual(['  echo hi']);
    expect(addCommandHistoryEntry('k', '   \n')).toEqual(['  echo hi']);
    expect(addCommandHistoryEntry('k', '')).toEqual(['  echo hi']);
  });

  it('moves duplicates to the end', () => {
    addCommandHistoryEntry('k', 'a');
    addCommandHistoryEntry('k', 'b');
    addCommandHistoryEntry('k', 'c');
    expect(addCommandHistoryEntry('k', 'a ')).toEqual(['b', 'c', 'a']);
  });

  it('caps entries per key at 100, dropping the oldest', () => {
    for (let i = 0; i < 105; i++) addCommandHistoryEntry('k', `cmd ${i}`);
    const history = loadCommandHistory('k');
    expect(history).toHaveLength(100);
    expect(history[0]).toBe('cmd 5');
    expect(history[99]).toBe('cmd 104');
  });

  it('keeps at most 50 keys and drops the least recently used one', () => {
    for (let i = 0; i < 50; i++) addCommandHistoryEntry(`key-${i}`, 'x');
    // Touch key-0 so key-1 becomes the least recently used.
    addCommandHistoryEntry('key-0', 'y');
    addCommandHistoryEntry('key-50', 'z');

    const keys = storedKeys();
    expect(keys).toHaveLength(50);
    expect(keys).not.toContain('key-1');
    expect(keys).toContain('key-0');
    expect(keys[keys.length - 1]).toBe('key-50');
    expect(loadCommandHistory('key-1')).toEqual([]);
    expect(loadCommandHistory('key-0')).toEqual(['x', 'y']);
  });

  it('clears the history of a single key', () => {
    addCommandHistoryEntry('a', 'ls');
    addCommandHistoryEntry('b', 'pwd');
    clearCommandHistory('a');
    expect(loadCommandHistory('a')).toEqual([]);
    expect(loadCommandHistory('b')).toEqual(['pwd']);
  });

  it('falls back to empty history on corrupt JSON', () => {
    storage.setItem(STORAGE_KEY, '{not json');
    expect(loadCommandHistory('k')).toEqual([]);
    expect(addCommandHistoryEntry('k', 'ls')).toEqual(['ls']);
  });

  it('ignores non-object storage values', () => {
    storage.setItem(STORAGE_KEY, JSON.stringify(['ls']));
    expect(loadCommandHistory('0')).toEqual([]);
    storage.setItem(STORAGE_KEY, 'null');
    expect(loadCommandHistory('k')).toEqual([]);
  });

  it('sanitizes invalid entries', () => {
    storage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        good: ['ls', 42, null, '   ', 'pwd  ', 'ls', { cmd: 'x' }],
        bad: 'not-an-array',
        empty: [],
      })
    );
    expect(loadCommandHistory('good')).toEqual(['pwd', 'ls']);
    expect(loadCommandHistory('bad')).toEqual([]);
    addCommandHistoryEntry('good', 'whoami');
    expect(storedKeys()).toEqual(['good']);
  });

  it('survives storage write failures', () => {
    storage.setItem = () => {
      throw new Error('QuotaExceededError');
    };
    expect(addCommandHistoryEntry('k', 'ls')).toEqual(['ls']);
  });
});
