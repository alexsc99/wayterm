import { IS_WINDOWS } from './platform';

// Shortcuts are written down as on a Mac. On Windows they are translated, because there Ctrl does two jobs: ⌘C is
// Ctrl+C, but in a terminal Ctrl+C, Ctrl+D and the like belong to the shell. So with the focus in a shell Shift comes
// in addition, as in Windows Terminal. Ctrl+Alt is never used: it is AltGr, which types characters.

interface Command {
  code: string;
  shiftKey?: boolean;
  altKey?: boolean;
}

/** Ctrl+Shift and this key → the shortcut on a Mac. */
const WITH_SHIFT: Readonly<Record<string, Command>> = {
  KeyA: { code: 'KeyA', shiftKey: true },
  KeyC: { code: 'KeyC' },
  KeyD: { code: 'KeyD' },
  KeyE: { code: 'KeyE' },
  KeyF: { code: 'KeyF' },
  KeyG: { code: 'KeyG', altKey: true },
  KeyK: { code: 'KeyK' },
  KeyL: { code: 'KeyP', altKey: true },
  KeyN: { code: 'KeyN', shiftKey: true },
  KeyP: { code: 'KeyP', shiftKey: true },
  KeyS: { code: 'KeyD', shiftKey: true },
  KeyT: { code: 'KeyT' },
  KeyV: { code: 'KeyV' },
  KeyW: { code: 'KeyW' },
  ArrowUp: { code: 'ArrowUp' },
  ArrowDown: { code: 'ArrowDown' },
};

/** The part of a keyboard event that shortcuts are recognised by. */
export type ShortcutKeys = Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'code' | 'key'>;

interface ShortcutContext {
  /** The focus is in a terminal. */
  isInShell: boolean;
  /** Text is selected there, which Ctrl+C copies instead of interrupting the program. */
  hasSelection?: boolean;
  /** There are several panes, between which Alt and the arrow keys move. */
  isSplit?: boolean;
}

/** The keys as they would have been pressed on a Mac for the same shortcut. */
export function shortcutKeys(event: ShortcutKeys, context: ShortcutContext, isWindows = IS_WINDOWS): ShortcutKeys {
  const { metaKey, ctrlKey, altKey, shiftKey, code, key } = event;
  if (!isWindows) return { metaKey, ctrlKey, altKey, shiftKey, code, key };
  const command = (as: Command): ShortcutKeys =>
    ({ metaKey: true, ctrlKey: false, altKey: as.altKey === true, shiftKey: as.shiftKey === true, code: as.code, key });

  if (ctrlKey && !altKey) {
    const isZoom = ['+', '-', '=', '0'].includes(key);
    if (shiftKey) {
      if (WITH_SHIFT[code]) return command(WITH_SHIFT[code]);
      if (isZoom) return command({ code });
    } else if (isZoom || /^Digit[1-9]$/.test(code) || code === 'KeyV' || code === 'Comma') {
      return command({ code });
    } else if (code === 'KeyC' ? context.hasSelection : !context.isInShell && code !== 'Tab') {
      return command({ code });
    }
  }
  if (altKey && !ctrlKey && !shiftKey && context.isSplit && code.startsWith('Arrow')) return command({ code, altKey: true });
  // The Windows key belongs to the system.
  return { metaKey: false, ctrlKey, altKey, shiftKey, code, key };
}

/** Whether the key for commands is held: ⌘ or Ctrl. For clicks as well. */
export const hasCommandKey = (event: Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'altKey'>, isWindows = IS_WINDOWS): boolean =>
  isWindows ? event.ctrlKey && !event.altKey : event.metaKey;

/** What a shortcut is called on Windows with the focus in a terminal, if it is not the same key with Ctrl. */
const IN_SHELL: Readonly<Record<string, string>> = {
  '⌘C': 'Strg+Umschalt+C',
  '⌘D': 'Strg+Umschalt+D',
  '⌘E': 'Strg+Umschalt+E',
  '⌘F': 'Strg+Umschalt+F',
  '⌘K': 'Strg+Umschalt+K',
  '⌘W': 'Strg+Umschalt+W',
  '⌘⇧A': 'Strg+Umschalt+A',
  '⌘⇧D': 'Strg+Umschalt+S',
  '⌘⌥G': 'Strg+Umschalt+G',
  '⌘⌥P': 'Strg+Umschalt+L',
  '⌘↑': 'Strg+Umschalt+↑',
  '⌘↓': 'Strg+Umschalt+↓',
};

const ELSEWHERE: Readonly<Record<string, string>> = { '⌘⌫': 'Entf', '⌘↑': 'Alt+↑' };

const WINDOWS_KEYS: Readonly<Record<string, string>> = { '⌘': 'Strg', '⌃': 'Strg', '⌥': 'Alt', '⇧': 'Umschalt', '↵': 'Eingabe' };

/** Name of a shortcut for the user. `mac` as in the menus of macOS, e.g. `⌘⇧P`. */
export function shortcutName(mac: string, where: 'shell' | 'elsewhere' = 'elsewhere', isWindows = IS_WINDOWS): string {
  if (!isWindows) return mac;
  const special = (where === 'shell' ? IN_SHELL : ELSEWHERE)[mac];
  return special ?? Array.from(mac, (key) => WINDOWS_KEYS[key] ?? key).join('+');
}
