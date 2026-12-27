import React, { useEffect } from 'react';
import type { Terminal } from '@xterm/xterm';
import type { Pane, SplitLayout, Workspace } from '../components/terminal/model';
import { neighborPane, type PaneDirection } from '../components/terminal/workspace';
import { IS_WINDOWS } from '../utils/platform';
import { shortcutKeys } from '../utils/shortcuts';

const ARROW_DIRECTIONS: Record<string, PaneDirection> = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };

/** macOS text navigation mapped to readline/zle sequences (as in iTerm's "natural text editing"). */
const CMD_TEXT_KEYS: Record<string, string> = { ArrowLeft: '\x01', ArrowRight: '\x05', Backspace: '\x15' };
const ALT_TEXT_KEYS: Record<string, string> = { ArrowLeft: '\x1bb', ArrowRight: '\x1bf' };

type FontSizeUpdate = (updater: number | ((prev: number) => number)) => void;

/** Actions the xterm key handler dispatches to; refs are read at key time. */
export interface TerminalKeyActions {
  switchSessionByKey: (event: KeyboardEvent) => boolean;
  onOpenCommandPaletteRef: React.MutableRefObject<(() => void) | undefined>;
  changeLayout: (layout: SplitLayout) => void;
  workspaceRef: React.MutableRefObject<Workspace>;
  focusPane: (pane: Pane) => void;
  copyTextToClipboard: (text: string, showBadge?: boolean) => Promise<void>;
  readTextFromClipboard: () => Promise<string>;
  pasteWithGuard: (sessionId: string, text: string) => void;
  onNewLocalSessionRef: React.MutableRefObject<() => void>;
  onCloseSessionRef: React.MutableRefObject<(id: string) => void>;
  openSearchOverlay: () => void;
  closeSearchOverlay: () => void;
  isSearchOpenRef: React.MutableRefObject<boolean>;
  setFontSize: FontSizeUpdate;
  /** Scrolls to the previous (-1) / next (+1) shell prompt; false without shell integration. */
  jumpToPrompt: (sessionId: string, direction: -1 | 1) => boolean;
  copyLastOutput: (sessionId: string) => void;
  sendPassword: (sessionId: string) => void;
  openCommandEditor: () => void;
  /** Gives the terminal a window of its own, or takes it back into the main one. */
  toggleWindow: (sessionId: string) => void;
}

/**
 * Shortcuts for one xterm instance (attachCustomKeyEventHandler); actions are read at key time. They are described as
 * on macOS, `shortcutKeys` knows those of Windows.
 */
export function createTerminalKeyHandler(term: Terminal, sessionId: string, actionsRef: { readonly current: TerminalKeyActions }) {
  return (e: KeyboardEvent) => {
    if (e.type !== 'keydown') return true;
    const actions = actionsRef.current;
    if (actions.switchSessionByKey(e)) return false;

    const keys = shortcutKeys(e, {
      isInShell: true,
      hasSelection: term.hasSelection(),
      isSplit: actions.workspaceRef.current.layout !== 'single',
    });

    // Cmd+Left/Right/Backspace, Alt+Left/Right: line start/end, delete line, word jumps
    const plainModifiers = !keys.shiftKey && !keys.ctrlKey;
    const textKey = plainModifiers && keys.metaKey && !keys.altKey
      ? CMD_TEXT_KEYS[keys.code]
      : plainModifiers && keys.altKey && !keys.metaKey ? ALT_TEXT_KEYS[keys.code] : undefined;
    if (textKey) {
      e.preventDefault();
      term.input(textKey, true);
      return false;
    }

    // Cmd+Up/Down: previous/next prompt (shell integration), otherwise top/bottom of the scrollback
    if (plainModifiers && keys.metaKey && !keys.altKey && (keys.code === 'ArrowUp' || keys.code === 'ArrowDown')) {
      e.preventDefault();
      const direction = keys.code === 'ArrowUp' ? -1 : 1;
      if (!actions.jumpToPrompt(sessionId, direction)) {
        if (direction < 0) term.scrollToTop();
        else term.scrollToBottom();
      }
      return false;
    }

    // Cmd+Shift+A: copy the output of the last command
    if (keys.metaKey && keys.shiftKey && !keys.altKey && keys.code === 'KeyA') {
      e.preventDefault();
      actions.copyLastOutput(sessionId);
      return false;
    }

    // Cmd+Alt+P: send the stored password of the SSH host (e.g. at a sudo prompt)
    if (keys.metaKey && keys.altKey && !keys.shiftKey && keys.code === 'KeyP') {
      e.preventDefault();
      e.stopPropagation();
      actions.sendPassword(sessionId);
      return false;
    }

    // Cmd+E: command editor
    if (keys.metaKey && !keys.altKey && !keys.shiftKey && keys.code === 'KeyE') {
      e.preventDefault();
      e.stopPropagation();
      actions.openCommandEditor();
      return false;
    }

    // Cmd+Shift+P: Open Command Palette
    if (keys.metaKey && keys.shiftKey && keys.code === 'KeyP') {
      e.preventDefault();
      e.stopPropagation();
      actions.onOpenCommandPaletteRef.current?.();
      return false;
    }

    // Cmd+D / Cmd+Shift+D: Split terminal columns / rows
    if (keys.metaKey && !keys.altKey && keys.code === 'KeyD') {
      e.preventDefault();
      e.stopPropagation();
      actions.changeLayout(keys.shiftKey ? 'rows' : 'columns');
      return false;
    }

    // Cmd+Shift+N: into a window of its own and back
    if (keys.metaKey && keys.shiftKey && !keys.altKey && keys.code === 'KeyN') {
      e.preventDefault();
      e.stopPropagation();
      actions.toggleWindow(sessionId);
      return false;
    }

    // Cmd+Alt+G: 2x2 grid
    if (keys.metaKey && keys.altKey && !keys.shiftKey && keys.code === 'KeyG') {
      e.preventDefault();
      e.stopPropagation();
      actions.changeLayout('grid');
      return false;
    }

    // Cmd+Alt+Arrows: Move focus to the neighbouring split pane
    const direction = ARROW_DIRECTIONS[keys.code];
    if (keys.metaKey && keys.altKey && direction && actions.workspaceRef.current.layout !== 'single') {
      e.preventDefault();
      e.stopPropagation();
      const workspace = actions.workspaceRef.current;
      const targetPane = neighborPane(workspace, workspace.focused, direction);
      if (targetPane !== null) actions.focusPane(targetPane);
      return false;
    }

    // Cmd+C: Copy if selection exists, otherwise let it pass
    if (keys.metaKey && keys.code === 'KeyC') {
      if (term.hasSelection()) {
        void actions.copyTextToClipboard(term.getSelection(), true);
        // So that the next Ctrl+C interrupts the program again.
        if (IS_WINDOWS) term.clearSelection();
        return false;
      }
    }

    // Cmd+V: Paste from clipboard (with multiline guard), and only once: the menu bar has the same shortcut
    if (keys.metaKey && keys.code === 'KeyV') {
      e.preventDefault();
      void actions.readTextFromClipboard().then((text) => {
        if (text) {
          actions.pasteWithGuard(sessionId, text);
        }
      });
      return false;
    }

    // Cmd+K: Clear screen
    if (keys.metaKey && keys.code === 'KeyK') {
      e.preventDefault();
      e.stopPropagation();
      term.clear();
      return false;
    }

    // Cmd+T: New tab (Local Terminal)
    if (keys.metaKey && keys.code === 'KeyT') {
      e.preventDefault();
      e.stopPropagation();
      actions.onNewLocalSessionRef.current();
      return false;
    }

    // Cmd+W: Close current session tab
    if (keys.metaKey && keys.code === 'KeyW') {
      e.preventDefault();
      e.stopPropagation();
      actions.onCloseSessionRef.current(sessionId);
      return false;
    }

    // Cmd+F: Open in-terminal search overlay
    if (keys.metaKey && keys.code === 'KeyF') {
      e.preventDefault();
      actions.openSearchOverlay();
      return false;
    }

    // Escape: Close search overlay if open
    if (keys.key === 'Escape' && actions.isSearchOpenRef.current) {
      e.preventDefault();
      actions.closeSearchOverlay();
      return false;
    }

    // Cmd+= or Cmd+Plus: Zoom In
    if (keys.metaKey && (keys.key === '=' || keys.key === '+' || keys.code === 'Equal')) {
      e.preventDefault();
      actions.setFontSize((prev) => Math.min(24, prev + 1));
      return false;
    }

    // Cmd+- or Cmd+Minus: Zoom Out
    if (keys.metaKey && (keys.key === '-' || keys.code === 'Minus')) {
      e.preventDefault();
      actions.setFontSize((prev) => Math.max(10, prev - 1));
      return false;
    }

    // Cmd+0: Reset Zoom
    if (keys.metaKey && (keys.key === '0' || keys.code === 'Digit0')) {
      e.preventDefault();
      actions.setFontSize(13);
      return false;
    }

    return true;
  };
}

interface GlobalShortcutActions {
  switchSessionByKey: (event: KeyboardEvent) => boolean;
  isSearchOpenRef: React.MutableRefObject<boolean>;
  closeSearchOverlay: () => void;
  closePopovers: () => void;
  changeLayout: (layout: SplitLayout) => void;
  openSearchOverlay: () => void;
  setFontSize: FontSizeUpdate;
  /** For the active terminal. */
  toggleActiveWindow: () => void;
}

/** Window-level shortcuts while the terminal view is visible and xterm did not consume the key. */
export function useTerminalShortcuts(isVisible: boolean, actions: GlobalShortcutActions) {
  useEffect(() => {
    if (!isVisible) return;
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (e.defaultPrevented || (target?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]') && !target.closest('.xterm'))) return;
      if (actions.switchSessionByKey(e)) return;
      if (e.key === 'Escape') {
        if (actions.isSearchOpenRef.current) {
          e.preventDefault();
          actions.closeSearchOverlay();
          return;
        }
        actions.closePopovers();
      }
      const keys = shortcutKeys(e, { isInShell: Boolean(target?.closest('.xterm')) });
      if (keys.metaKey && !keys.altKey && keys.code === 'KeyD') {
        e.preventDefault();
        actions.changeLayout(keys.shiftKey ? 'rows' : 'columns');
        return;
      }
      if (keys.metaKey && keys.altKey && !keys.shiftKey && keys.code === 'KeyG') {
        e.preventDefault();
        actions.changeLayout('grid');
        return;
      }
      if (keys.metaKey && keys.shiftKey && !keys.altKey && keys.code === 'KeyN') {
        e.preventDefault();
        actions.toggleActiveWindow();
        return;
      }
      if (keys.metaKey && keys.code === 'KeyF') {
        e.preventDefault();
        actions.openSearchOverlay();
        return;
      }
      const activeElem = document.activeElement;
      const isInsideTerm = activeElem?.closest('.xterm');
      if (!isInsideTerm) {
        if (keys.metaKey && (keys.key === '=' || keys.key === '+' || keys.code === 'Equal')) {
          e.preventDefault();
          actions.setFontSize((prev) => Math.min(24, prev + 1));
        } else if (keys.metaKey && (keys.key === '-' || keys.code === 'Minus')) {
          e.preventDefault();
          actions.setFontSize((prev) => Math.max(10, prev - 1));
        } else if (keys.metaKey && (keys.key === '0' || keys.code === 'Digit0')) {
          e.preventDefault();
          actions.setFontSize(13);
        }
      }
    };
    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => {
      window.removeEventListener('keydown', handleGlobalKeyDown);
    };
  }, [isVisible]);
}
