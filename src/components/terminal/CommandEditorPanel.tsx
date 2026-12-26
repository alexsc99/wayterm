import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Radio, SendHorizontal, SquareTerminal, Trash2, X } from 'lucide-react';
import {
  addCommandHistoryEntry,
  clearCommandHistory,
  loadCommandHistory,
} from '../../utils/commandHistory';
import { ProductionBadge } from '../hosts/ProductionBadge';
import { shortcutName } from '../../utils/shortcuts';

interface CommandEditorPanelProps {
  targetLabel: string;
  historyKey: string;
  broadcastCount: number;
  /** A production server gets what is sent, as the target or through the broadcast. */
  isProduction: boolean;
  onSend: (text: string) => void;
  onClose: () => void;
  focusRequest: number;
}

const MAX_ROWS = 10;

export const CommandEditorPanel: React.FC<CommandEditorPanelProps> = ({
  targetLabel,
  historyKey,
  broadcastCount,
  isProduction,
  onSend,
  onClose,
  focusRequest,
}) => {
  const [text, setText] = useState('');
  const [history, setHistory] = useState<string[]>(() => loadCommandHistory(historyKey));
  // null = editing the draft; otherwise index into `history`.
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);
  const draftRef = useRef('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const moveCaretToEndRef = useRef(false);

  useEffect(() => {
    setHistory(loadCommandHistory(historyKey));
    setHistoryIndex(null);
  }, [historyKey]);

  useEffect(() => {
    textareaRef.current?.focus();
  }, [focusRequest]);

  useLayoutEffect(() => {
    if (!moveCaretToEndRef.current) return;
    moveCaretToEndRef.current = false;
    const el = textareaRef.current;
    if (!el) return;
    el.setSelectionRange(text.length, text.length);
    el.scrollTop = el.scrollHeight;
  }, [text]);

  const rows = Math.min(MAX_ROWS, Math.max(1, text.split('\n').length));
  const canSend = text.trim().length > 0;

  const recall = (value: string, index: number | null) => {
    moveCaretToEndRef.current = true;
    setHistoryIndex(index);
    setText(value);
  };

  const send = () => {
    if (!canSend) return;
    onSend(text);
    setHistory(addCommandHistoryEntry(historyKey, text));
    draftRef.current = '';
    setHistoryIndex(null);
    setText('');
    textareaRef.current?.focus();
  };

  const clearHistory = () => {
    clearCommandHistory(historyKey);
    setHistory([]);
    setHistoryIndex(null);
    textareaRef.current?.focus();
  };

  const handleHistoryKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
    const el = e.currentTarget;
    if (el.selectionStart !== el.selectionEnd) return;
    const caret = el.selectionStart;

    if (e.key === 'ArrowUp' && !text.slice(0, caret).includes('\n')) {
      if (history.length === 0) return;
      if (historyIndex === null) {
        draftRef.current = text;
        e.preventDefault();
        recall(history[history.length - 1], history.length - 1);
      } else if (historyIndex > 0) {
        e.preventDefault();
        recall(history[historyIndex - 1], historyIndex - 1);
      }
      return;
    }

    if (e.key === 'ArrowDown' && historyIndex !== null && !text.slice(caret).includes('\n')) {
      e.preventDefault();
      if (historyIndex < history.length - 1) {
        recall(history[historyIndex + 1], historyIndex + 1);
      } else {
        recall(draftRef.current, null);
      }
    }
  };

  const handleTextareaKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      send();
      return;
    }
    handleHistoryKey(e);
  };

  const handlePanelKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    // Global terminal shortcuts listen on window; keep them quiet while typing here.
    e.stopPropagation();
    if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      onClose();
    }
  };

  return (
    <div
      role="region"
      aria-label="Befehlseditor"
      className="shrink-0 border-t border-zinc-800 bg-zinc-900/95 px-3 py-2 space-y-1.5 text-xs text-zinc-200"
      onKeyDown={handlePanelKeyDown}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <SquareTerminal className="w-3.5 h-3.5 text-blue-400 shrink-0" />
          <span className="font-medium text-zinc-300 truncate">Befehlseditor → {targetLabel}</span>
          {isProduction && <ProductionBadge />}
          {broadcastCount > 1 && (
            <span className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30 text-[10px] shrink-0">
              <Radio className="w-3 h-3" />
              Broadcast an {broadcastCount} Sitzungen
            </span>
          )}
          {historyIndex !== null && (
            <span className="text-[10px] text-zinc-500 shrink-0">
              Verlauf {historyIndex + 1}/{history.length}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={send}
            disabled={!canSend}
            className="flex items-center gap-1 px-2 py-1 rounded-lg bg-blue-600 hover:bg-blue-500 text-white font-medium disabled:opacity-40 disabled:hover:bg-blue-600"
            title={`Senden (${shortcutName('⌘↵', 'shell')})`}
          >
            <SendHorizontal className="w-3 h-3" />
            <span>Senden</span>
            <kbd className="text-[10px] text-blue-200/80 font-sans">{shortcutName('⌘↵')}</kbd>
          </button>
          <button
            type="button"
            onClick={clearHistory}
            disabled={history.length === 0}
            className="flex items-center gap-1 px-2 py-1 rounded-lg text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 border border-zinc-700 disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-zinc-400"
            title="Befehlsverlauf für dieses Ziel löschen"
          >
            <Trash2 className="w-3 h-3" />
            <span>Verlauf leeren</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800"
            title="Schließen (Esc)"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
      <textarea
        ref={textareaRef}
        value={text}
        rows={rows}
        onChange={(e) => {
          setText(e.target.value);
          setHistoryIndex(null);
        }}
        onKeyDown={handleTextareaKeyDown}
        placeholder={`Befehl eingeben … (${shortcutName('⌘↵', 'shell')} senden, ↑/↓ Verlauf, Esc schließen)`}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        autoComplete="off"
        className="w-full bg-zinc-950 border border-zinc-700 rounded-lg px-2.5 py-1.5 text-xs font-mono text-zinc-100 outline-none focus:border-blue-500 resize-none overflow-y-auto"
      />
    </div>
  );
};
