import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import type { TunnelState } from '../types';
import { describeForward, EXPOSED_FORWARD, isExposed } from '../utils/tunnels';

interface TunnelIndicatorProps {
  tunnels: TunnelState[];
  /** Connects again at once, and tries failed forwards again. */
  onStart: (hostId: string) => void;
  onStop: (hostId: string) => void;
}

const STATUS_TEXT: Record<TunnelState['status'], string> = {
  connecting: 'Verbindet …',
  active: 'Verbunden',
  retrying: 'Unterbrochen – neuer Versuch folgt',
  login: 'Unterbrochen',
  failed: 'Unterbrochen',
};

const hasFailedForward = ({ forwards }: TunnelState): boolean => forwards.some(({ state }) => state === 'error');

function startLabel(tunnel: TunnelState): string | undefined {
  if (tunnel.status === 'login') return 'Anmelden';
  if (tunnel.status === 'retrying') return 'Jetzt verbinden';
  return tunnel.status === 'failed' || hasFailedForward(tunnel) ? 'Erneut versuchen' : undefined;
}

function dotColor(tunnels: TunnelState[]): string {
  if (tunnels.some((tunnel) => tunnel.status === 'failed' || hasFailedForward(tunnel))) return 'bg-red-500';
  return tunnels.every(({ status }) => status === 'active') ? 'bg-emerald-500' : 'bg-amber-400';
}

/** Entry in the status bar for the tunnels, which run without a tab, with a menu to control them. */
export const TunnelIndicator: React.FC<TunnelIndicatorProps> = ({ tunnels, onStart, onStop }) => {
  const [isOpen, setIsOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    const formerFocus = document.activeElement;
    // Not one of the buttons: a key that was meant for the terminal could stop a tunnel.
    menuRef.current?.focus();
    const closeOutside = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setIsOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setIsOpen(false);
    };
    document.addEventListener('pointerdown', closeOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOutside);
      document.removeEventListener('keydown', closeOnEscape);
      if (formerFocus instanceof HTMLElement) formerFocus.focus();
    };
  }, [isOpen]);

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        aria-expanded={isOpen}
        // The terminal keeps the focus, and gets it back when the menu closes.
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => setIsOpen((prev) => !prev)}
        className="flex items-center gap-1.5 px-1.5 rounded text-zinc-300 hover:bg-zinc-800 transition-colors"
        title="Tunnel anzeigen und stoppen"
      >
        <span className={`w-1.5 h-1.5 rounded-full ${dotColor(tunnels)}`} />
        {tunnels.length} Tunnel{tunnels.some(({ status }) => status === 'login') && ' – Anmeldung nötig'}
      </button>
      {isOpen && (
        <div
          ref={menuRef}
          role="group"
          aria-label="Tunnel"
          tabIndex={-1}
          // Above the toasts, which appear in the same corner.
          className="absolute bottom-6 right-0 z-[60] w-96 max-h-[60vh] overflow-y-auto rounded-xl border border-zinc-700 bg-zinc-900 shadow-2xl p-3 space-y-3 font-sans text-xs text-zinc-300 focus-visible:outline-none"
        >
          {tunnels.map((tunnel) => {
            const { hostId, label, status, message, forwards } = tunnel;
            const start = startLabel(tunnel);
            return (
              <section key={hostId} aria-label={`Tunnel zu ${label}`}>
                <div className="flex items-center gap-2">
                  <span className={`w-2 h-2 rounded-full shrink-0 ${dotColor([tunnel])}`} />
                  <span className="min-w-0 flex-1 truncate font-semibold text-zinc-100" title={label}>{label}</span>
                  {start && (
                    <button type="button" onClick={() => onStart(hostId)} className="px-2 py-0.5 rounded bg-blue-600 hover:bg-blue-500 text-white transition-colors">
                      {start}
                    </button>
                  )}
                  <button type="button" onClick={() => onStop(hostId)} className="px-2 py-0.5 rounded border border-zinc-700 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 transition-colors">
                    Stoppen
                  </button>
                </div>
                <div className="mt-0.5 pl-4 space-y-1 break-words">
                  <p className="text-zinc-400">{STATUS_TEXT[status]}</p>
                  {message && <p className="text-zinc-400">{message}</p>}
                  <ul className="space-y-1">
                    {forwards.map(({ forward, state, message: reason }) => (
                      <li key={forward.id}>
                        <span className={`font-mono ${state === 'active' ? 'text-zinc-200' : 'text-zinc-500'}`}>{describeForward(forward)}</span>
                        {isExposed(forward) && (
                          <p className="flex items-center gap-1 text-amber-400">
                            <AlertTriangle className="w-3 h-3 shrink-0" />
                            {EXPOSED_FORWARD}
                          </p>
                        )}
                        {reason && <p className="text-red-400">{reason}</p>}
                      </li>
                    ))}
                  </ul>
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
};
