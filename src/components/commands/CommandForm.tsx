import React, { useEffect, useId, useRef } from 'react';
import { Play } from 'lucide-react';
import { countServers } from '../../utils/hostCommandRun';
import { pressOnce } from './pressOnce';
import { SnippetPicker } from './SnippetPicker';
import { hasCommandKey, shortcutName } from '../../utils/shortcuts';

const TIME_LIMITS = [
  { ms: 30_000, label: '30 Sekunden' },
  { ms: 120_000, label: '2 Minuten' },
  { ms: 600_000, label: '10 Minuten' },
] as const;

export const DEFAULT_TIME_LIMIT_MS = TIME_LIMITS[0].ms;

interface CommandFormProps {
  command: string;
  onCommandChange: (command: string) => void;
  timeoutMs: number;
  onTimeoutChange: (timeoutMs: number) => void;
  hostCount: number;
  isRunning: boolean;
  /** Changes when the page was opened to type a command for chosen servers. */
  focusRequest: number | undefined;
  onRun: () => void;
}

export const CommandForm: React.FC<CommandFormProps> = ({
  command,
  onCommandChange,
  timeoutMs,
  onTimeoutChange,
  hostCount,
  isRunning,
  focusRequest,
  onRun,
}) => {
  const id = useId();
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  /** What is missing before it can start. */
  const obstacle = isRunning
    ? 'Der Befehl läuft noch.'
    : hostCount === 0
      ? 'Wähle links mindestens einen Server aus.'
      : !command.trim()
        ? 'Gib einen Befehl ein.'
        : undefined;

  useEffect(() => {
    if (focusRequest !== undefined) fieldRef.current?.focus();
  }, [focusRequest]);

  const replaceCommand = (text: string) => {
    const field = fieldRef.current;
    if (!field) return;
    field.focus();
    field.select();
    // Like typed, so that ⌘Z brings back what was there before.
    if (!document.execCommand('insertText', false, text)) onCommandChange(text);
  };

  const run = () => {
    if (!obstacle) onRun();
  };

  return (
    <section aria-label="Befehl" className="shrink-0 p-4 space-y-2.5 border-b border-zinc-800">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={`${id}-command`} className="text-xs font-medium text-zinc-300">Befehl</label>
        <SnippetPicker onPick={replaceCommand} />
      </div>
      <textarea
        id={`${id}-command`}
        ref={fieldRef}
        rows={3}
        value={command}
        onChange={(e) => onCommandChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || !hasCommandKey(e)) return;
          e.preventDefault();
          if (!e.repeat) run();
        }}
        placeholder="z. B. uptime"
        aria-describedby={`${id}-hint`}
        spellCheck={false}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        className="block w-full min-h-16 max-h-64 resize-y bg-zinc-950 border border-zinc-700 rounded-lg px-3 py-2 text-xs leading-5 font-mono text-zinc-100 outline-none focus:border-blue-500"
      />
      <p id={`${id}-hint`} className="text-[11px] text-zinc-500 leading-snug">
        Der Befehl läuft ohne Terminal. Programme, die etwas fragen, funktionieren deshalb nicht, zum Beispiel{' '}
        <code className="font-mono">sudo</code> mit Passwort.
      </p>
      <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
        <label className="mr-auto flex items-center gap-2 text-xs text-zinc-400">
          Zeitlimit je Server
          <select
            value={timeoutMs}
            onChange={(e) => onTimeoutChange(Number(e.target.value))}
            className="bg-zinc-950 border border-zinc-700 rounded-lg px-2 py-1 text-xs text-zinc-200 outline-none focus:border-blue-500"
          >
            {TIME_LIMITS.map(({ ms, label }) => <option key={ms} value={ms}>{label}</option>)}
          </select>
        </label>
        {/* While it runs the results say so. In a narrow window the text would push everything below down at each start. */}
        {obstacle && <span id={`${id}-obstacle`} className={isRunning ? 'sr-only' : 'text-[11px] text-zinc-500'}>{obstacle}</span>}
        <button
          type="button"
          {...pressOnce(run)}
          // Not `disabled`: the focus would be lost as soon as the command starts.
          aria-disabled={obstacle !== undefined}
          aria-describedby={obstacle && `${id}-obstacle`}
          title={shortcutName('⌘↵')}
          className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-blue-600 text-white transition-colors ${
            obstacle ? 'opacity-50 cursor-default' : 'hover:bg-blue-500'
          }`}
        >
          <Play className="w-3.5 h-3.5" />
          {hostCount === 0 ? 'Ausführen' : `Auf ${countServers(hostCount)} ausführen`}
        </button>
      </div>
    </section>
  );
};
