import React from 'react';
import { AlertCircle, CheckCircle, Info, X } from 'lucide-react';
import type { BannerMessage } from './useBanner';

const STYLES = {
  error: { icon: AlertCircle, frame: 'bg-red-500/10 border-red-500/30 text-red-300', iconColor: 'text-red-400' },
  success: { icon: CheckCircle, frame: 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300', iconColor: 'text-emerald-400' },
  info: { icon: Info, frame: 'bg-blue-500/10 border-blue-500/30 text-blue-300', iconColor: 'text-blue-400' },
} as const;

export const Banner: React.FC<{ message: BannerMessage; onClose: () => void }> = ({ message: { type, text }, onClose }) => {
  const { icon: Icon, frame, iconColor } = STYLES[type];
  return (
    <div
      role={type === 'error' ? 'alert' : 'status'}
      className={`shrink-0 flex items-start justify-between gap-2 px-4 py-2 rounded-xl border text-xs ${frame}`}
    >
      <div className="flex items-start gap-2 min-w-0">
        <Icon aria-hidden className={`w-4 h-4 shrink-0 ${iconColor}`} />
        <span className="min-w-0 break-words max-h-24 overflow-y-auto">{text}</span>
      </div>
      <button
        type="button"
        onClick={onClose}
        aria-label="Meldung schließen"
        title="Schließen"
        className="shrink-0 p-0.5 rounded text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800/60"
      >
        <X aria-hidden className="w-3.5 h-3.5" />
      </button>
    </div>
  );
};
