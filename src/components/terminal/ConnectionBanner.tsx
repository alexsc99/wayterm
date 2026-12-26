import React from 'react';
import { CopyPlus, LogIn, RefreshCw, X, type LucideIcon } from 'lucide-react';
import { describeReconnect, type SessionConnectionState } from './model';

const NEUTRAL = 'bg-zinc-800/80 border-zinc-700 text-zinc-200';
const WARNING = 'bg-amber-950/80 border-amber-800/60 text-amber-200';
const ERROR = 'bg-red-950/80 border-red-800/60 text-red-200';
const PLAIN_BUTTON = 'px-2 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-700';
const WARNING_BUTTON = 'px-2.5 bg-amber-600 hover:bg-amber-500 text-white font-medium';
const ERROR_BUTTON = 'px-2.5 bg-red-600 hover:bg-red-500 text-white font-medium';

interface BannerProps {
  className: string;
  text: string;
  hint?: string;
  isBusy?: boolean;
  children: React.ReactNode;
}

const Banner: React.FC<BannerProps> = ({ className, text, hint, isBusy, children }) => (
  // In a narrow pane the buttons go below the text.
  <div className={`shrink-0 px-3 py-1.5 border-b flex flex-wrap items-center gap-x-2 gap-y-1.5 text-xs ${className}`}>
    <div className="flex-1 basis-32 min-w-0">
      <div className="flex items-center gap-1.5">
        {isBusy && <RefreshCw className="w-3 h-3 shrink-0 animate-spin" />}
        <span className="truncate" title={text}>{text}</span>
      </div>
      {hint && <p role="status" className="mt-0.5 text-zinc-400">{hint}</p>}
    </div>
    <div className="flex flex-wrap items-center gap-1.5">{children}</div>
  </div>
);

interface BannerButtonProps {
  icon: LucideIcon;
  label: string;
  className: string;
  disabled?: boolean;
  onClick?: () => void;
}

const BannerButton: React.FC<BannerButtonProps> = ({ icon: Icon, label, className, disabled, onClick }) =>
  onClick && (
    <button
      type="button"
      disabled={disabled}
      // The second click of a double click would hit the button that has taken the place of the first one.
      onClick={(event) => {
        if (event.detail < 2) onClick();
      }}
      className={`flex items-center gap-1 py-1 rounded transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${className}`}
    >
      <Icon className="w-3 h-3" />
      <span>{label}</span>
    </button>
  );

interface ConnectionBannerProps {
  title: string;
  state?: SessionConnectionState;
  onReconnect?: () => void;
  onCancel?: () => void;
  onDuplicate?: () => void;
}

/**
 * Line above the terminal of a session without connection: what is happening and what the user can do.
 * The keys keep the focus from staying on a button that has turned into another one.
 */
export const ConnectionBanner: React.FC<ConnectionBannerProps> = ({ title, state, onReconnect, onCancel, onDuplicate }) => {
  if (!state) {
    return (
      <Banner key="given-up" className={ERROR} text={`Verbindung getrennt (${title})`}>
        <BannerButton icon={RefreshCw} label="Neu verbinden" className={ERROR_BUTTON} onClick={onReconnect} />
        <BannerButton icon={CopyPlus} label="Duplizieren" className={PLAIN_BUTTON} onClick={onDuplicate} />
      </Banner>
    );
  }
  if (state.phase === 'connecting') {
    return (
      <Banner key="connecting" className={NEUTRAL} text={`Verbinde mit „${title}“ …`} hint={state.hint} isBusy>
        <BannerButton icon={X} label="Abbrechen" className={PLAIN_BUTTON} onClick={onCancel} />
      </Banner>
    );
  }
  if (state.phase === 'login') {
    return (
      <Banner key="login" className={WARNING} text={`„${title}“ ist nicht verbunden. Für die Anmeldung wirst du gebraucht.`}>
        <BannerButton icon={LogIn} label="Anmelden" className={WARNING_BUTTON} onClick={onReconnect} />
      </Banner>
    );
  }
  return (
    <Banner key="reconnecting" className={WARNING} text={`Verbindung getrennt (${title}) – ${describeReconnect(state)}`} isBusy>
      <BannerButton
        icon={RefreshCw}
        label="Jetzt verbinden"
        className={WARNING_BUTTON}
        disabled={state.phase === 'retrying'}
        onClick={onReconnect}
      />
      <BannerButton icon={X} label="Abbrechen" className={PLAIN_BUTTON} onClick={onCancel} />
    </Banner>
  );
};
