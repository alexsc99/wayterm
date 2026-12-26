import React, { useEffect, useRef, useState } from 'react';
import { AlertCircle, Check, Copy, Send, Terminal } from 'lucide-react';
import type { SSHHost } from '../../types';
import { isLoginRequired, LOGIN_REQUIRED } from '../../utils/credentials';

const INSTALL_COMMAND = 'sudo apt update && sudo apt install -y openssh-sftp-server';

interface RemoteNoticeProps {
  host: SSHHost;
  error: string;
  onRetry: () => void;
  onOpenTerminal?: (host: SSHHost) => void;
  onOpenSCP?: (host: SSHHost) => void;
}

const isSubsystemMissing = (error: string): boolean =>
  ['SFTP-Subsystem', 'subsystem: sftp', 'sftp-server'].some((text) => error.includes(text));

const SubsystemNotice: React.FC<RemoteNoticeProps> = ({ host, onRetry, onOpenTerminal, onOpenSCP }) => {
  const [isCopied, setIsCopied] = useState(false);

  useEffect(() => {
    if (!isCopied) return;
    const timer = setTimeout(() => setIsCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [isCopied]);

  return (
    <div className="min-h-full flex flex-col items-center justify-center p-5 text-center max-w-lg mx-auto">
      <div className="w-12 h-12 rounded-2xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-400 mb-3">
        <AlertCircle aria-hidden className="w-6 h-6" />
      </div>
      <h4 className="text-sm font-semibold text-zinc-100 mb-1">SFTP-Subsystem auf diesem Server nicht verfügbar</h4>
      <p className="text-xs text-zinc-400 mb-4 leading-relaxed">
        Der SSH-Server hat den Start des SFTP-Dienstes verweigert (<span className="text-amber-300 font-mono text-[11px]">Unable to start subsystem: sftp</span>).
      </p>

      <div className="w-full bg-zinc-950 border border-zinc-800 rounded-xl p-3 text-left mb-4 space-y-2">
        <div className="text-[11px] font-medium text-zinc-300 flex items-center justify-between">
          <span>Lösung 1 (Debian/Ubuntu/Linux Server):</span>
          <button
            type="button"
            onClick={() => {
              void window.electronAPI?.writeClipboard(INSTALL_COMMAND);
              setIsCopied(true);
            }}
            className="text-[10px] text-zinc-400 hover:text-zinc-200 flex items-center gap-1 bg-zinc-800 px-2 py-0.5 rounded transition-colors"
          >
            {isCopied ? <Check aria-hidden className="w-3 h-3 text-emerald-400" /> : <Copy aria-hidden className="w-3 h-3" />}
            <span>{isCopied ? 'Kopiert' : 'Kopieren'}</span>
          </button>
        </div>
        <pre className="text-[11px] font-mono text-emerald-400 bg-zinc-900/80 p-2 rounded border border-zinc-800/80 overflow-x-auto select-all">
          {INSTALL_COMMAND}
        </pre>

        <div className="text-[11px] font-medium text-zinc-300 pt-1 border-t border-zinc-800/60">
          <span>Lösung 2 (/etc/ssh/sshd_config):</span>
        </div>
        <pre className="text-[11px] font-mono text-zinc-300 bg-zinc-900/80 p-2 rounded border border-zinc-800/80 overflow-x-auto select-all">
          Subsystem sftp internal-sftp
        </pre>
        <p className="text-[10px] text-zinc-500">
          Danach sshd neu starten: <code className="text-zinc-400 font-mono">sudo systemctl restart ssh</code>
        </p>
      </div>

      <div className="flex items-center gap-2 flex-wrap justify-center">
        {onOpenTerminal && (
          <button
            type="button"
            onClick={() => onOpenTerminal(host)}
            className="px-3 py-1.5 bg-blue-600 hover:bg-blue-500 text-white rounded-lg text-xs font-medium flex items-center gap-1.5 transition-colors shadow-sm"
            title="Terminal mit diesem Host öffnen, um den Befehl auszuführen"
          >
            <Terminal aria-hidden className="w-3.5 h-3.5" />
            <span>Im Terminal ausführen</span>
          </button>
        )}
        {onOpenSCP && (
          <button
            type="button"
            onClick={() => onOpenSCP(host)}
            className="px-3 py-1.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-700 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-colors"
            title="SCP nutzen (funktioniert auch ohne SFTP-Subsystem)"
          >
            <Send aria-hidden className="w-3.5 h-3.5 text-purple-400" />
            <span>SCP nutzen</span>
          </button>
        )}
        <button
          type="button"
          onClick={onRetry}
          className="px-3 py-1.5 hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 rounded-lg text-xs transition-colors"
        >
          Erneut prüfen
        </button>
      </div>
    </div>
  );
};

/** In the place of the list if there is none: login, missing SFTP or any other reason. */
export const RemoteNotice: React.FC<RemoteNoticeProps> = (props) => {
  const { error, onRetry } = props;
  const buttonRef = useRef<HTMLButtonElement>(null);

  // The list had the focus, and it is gone.
  useEffect(() => {
    if (document.activeElement === document.body && buttonRef.current?.offsetParent) buttonRef.current.focus();
  }, []);

  if (isLoginRequired(error)) {
    return (
      <div className="flex-1 min-h-0 overflow-y-auto p-4 flex flex-col items-center justify-center gap-3 text-xs text-zinc-400 text-center">
        <p>{LOGIN_REQUIRED}</p>
        <button
          ref={buttonRef}
          type="button"
          onClick={onRetry}
          className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white font-medium rounded-lg transition-colors"
        >
          Anmelden
        </button>
      </div>
    );
  }
  if (isSubsystemMissing(error)) {
    return (
      <div className="flex-1 min-h-0 overflow-y-auto">
        <SubsystemNotice {...props} />
      </div>
    );
  }
  return (
    <div role="alert" className="flex-1 min-h-0 overflow-y-auto p-4 flex flex-col items-center text-center text-xs">
      <div className="my-auto max-w-sm w-full">
        <AlertCircle aria-hidden className="w-8 h-8 mb-2 mx-auto text-red-400" />
        <p className="font-semibold text-zinc-200 mb-1">Fehler beim Laden des Verzeichnisses</p>
        <p className="text-zinc-400 mb-3 break-words">{error}</p>
        <button
          ref={buttonRef}
          type="button"
          onClick={onRetry}
          className="px-3 py-1.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 rounded-lg text-xs"
        >
          Erneut versuchen
        </button>
      </div>
    </div>
  );
};
