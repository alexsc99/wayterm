import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AlertCircle, Check, Copy, RefreshCw } from 'lucide-react';
import type { SSHHost } from '../../types';
import type { ServerContainer } from '../../types/monitor';
import { MonitorDialog } from './MonitorDialog';

interface ContainerLogsDialogProps {
  host: SSHHost;
  container: ServerContainer;
  lineCount: number;
  /** Null if the user has cancelled the login. */
  loadLogs: () => Promise<string | null>;
  onClose: () => void;
}

const COPIED_MS = 1500;

/** The last lines that a container has written. */
export const ContainerLogsDialog: React.FC<ContainerLogsDialogProps> = ({ host, container, lineCount, loadLogs, onClose }) => {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Counts how often the logs were asked for. */
  const [attempt, setAttempt] = useState(1);
  const [isLoading, setIsLoading] = useState(true);
  const [isCopied, setIsCopied] = useState(false);
  const outputRef = useRef<HTMLPreElement>(null);
  const loadLogsRef = useRef(loadLogs);

  useEffect(() => {
    loadLogsRef.current = loadLogs;
  });

  useEffect(() => {
    let isCurrent = true;
    const show = (action: () => void) => {
      if (!isCurrent) return;
      setIsLoading(false);
      action();
    };
    loadLogsRef.current().then(
      (logs) => show(() => (logs === null ? setError('Die Anmeldung wurde abgebrochen.') : setText(logs))),
      (reason) => show(() => setError(reason instanceof Error ? reason.message : String(reason))),
    );
    return () => {
      isCurrent = false;
    };
  }, [attempt]);

  // The newest lines are at the end.
  useLayoutEffect(() => {
    outputRef.current?.scrollTo({ top: outputRef.current.scrollHeight });
  }, [text]);

  useEffect(() => {
    if (!isCopied) return;
    const timer = setTimeout(() => setIsCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [isCopied]);

  const refresh = () => {
    if (isLoading) return;
    setIsLoading(true);
    setError(null);
    setAttempt((prev) => prev + 1);
  };

  const copy = async () => {
    if (!text) return;
    try {
      await window.electronAPI?.writeClipboard(text);
      setIsCopied(true);
    } catch {
      setError('Die Logs ließen sich nicht kopieren.');
    }
  };

  const CopyIcon = isCopied ? Check : Copy;
  return (
    <MonitorDialog title={`Logs von ${container.name}`} host={host} className="max-w-4xl h-[85vh]" onClose={onClose}>
      {error && (
        <div role="alert" className="shrink-0 px-5 py-2 bg-red-500/10 border-b border-red-500/20 text-xs text-red-300 flex items-start gap-2">
          <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      )}
      <pre
        ref={outputRef}
        data-initial-focus
        tabIndex={0}
        aria-label={`Ausgabe von ${container.name}`}
        aria-busy={isLoading}
        className="flex-1 min-h-0 overflow-auto bg-zinc-950 p-3 font-mono text-[11px] leading-4 text-zinc-300 whitespace-pre-wrap break-words select-text focus-visible:outline-none"
      >
        {text || <span className="text-zinc-500">{text === null ? isLoading && 'Logs werden gelesen …' : 'Der Container hat noch nichts ausgegeben.'}</span>}
      </pre>
      <div className="shrink-0 px-5 py-3 border-t border-zinc-800 flex items-center gap-2">
        <span className="mr-auto text-[11px] text-zinc-500">Höchstens die letzten {lineCount} Zeilen</span>
        <button
          type="button"
          onClick={() => void copy()}
          disabled={!text}
          className="flex items-center gap-1.5 px-3 py-1.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-medium rounded-lg transition-colors disabled:opacity-40"
        >
          <CopyIcon className="w-3.5 h-3.5" />
          <span aria-live="polite">{isCopied ? 'Kopiert' : 'Kopieren'}</span>
        </button>
        <button
          type="button"
          onClick={refresh}
          aria-disabled={isLoading}
          className="flex items-center gap-1.5 px-3 py-1.5 bg-blue-600 hover:bg-blue-500 text-white text-xs font-medium rounded-lg transition-colors"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
          Aktualisieren
        </button>
      </div>
    </MonitorDialog>
  );
};
