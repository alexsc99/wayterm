import React, { useEffect, useId } from 'react';
import { Key, Lock } from 'lucide-react';
import type { SSHKeyFile } from '../../types';
import type { LoginDraft } from '../../utils/logins';

interface LoginFieldsProps {
  value: Partial<LoginDraft>;
  keys: SSHKeyFile[];
  onChange: (patch: Partial<LoginDraft>) => void;
  /** In place of the usual text if there is a secret already that the form does not know. */
  secretPlaceholder?: string;
  /** The dialog starts with the focus in the password or passphrase. */
  startsAtSecret?: boolean;
}

const METHODS = [
  { authType: 'key', label: 'SSH-Key (~/.ssh)', icon: Key },
  { authType: 'password', label: 'Passwort', icon: Lock },
] as const;

const LABEL = 'block text-xs font-medium text-zinc-400 mb-1';
const FIELD = 'w-full border border-zinc-700 rounded-lg px-3 py-2 text-xs text-zinc-100 focus:outline-none focus:border-blue-500';

/** User and password or key, for a host or for a login that several hosts share. */
export const LoginFields: React.FC<LoginFieldsProps> = ({ value, keys, onChange, secretPlaceholder, startsAtSecret = false }) => {
  const id = useId();
  const { authType, keyPath } = value;
  /** From another Mac, or from a folder that is not listed here. Without an option of its own the first key would seem to be chosen. */
  const isKeyUnlisted = !!keyPath && !keys.some(({ path }) => path === keyPath);
  const firstKey = keys[0]?.path;

  // Only for a login with a key: another one would be changed by just opening and saving it.
  useEffect(() => {
    if (authType === 'key' && !keyPath && firstKey) onChange({ keyPath: firstKey });
  });

  return (
    <>
      <div>
        <label htmlFor={`${id}-username`} className={LABEL}>Benutzername *</label>
        <input
          id={`${id}-username`}
          type="text"
          required
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          placeholder="root oder ubuntu"
          value={value.username || ''}
          onChange={(event) => onChange({ username: event.target.value })}
          className={`${FIELD} bg-zinc-950 font-mono`}
        />
      </div>

      <div role="group" aria-labelledby={`${id}-method`}>
        <span id={`${id}-method`} className="block text-xs font-medium text-zinc-400 mb-1.5">Authentifizierungsmethode</span>
        <div className="grid grid-cols-2 gap-2">
          {METHODS.map(({ authType: method, label, icon: Icon }) => (
            <button
              key={method}
              type="button"
              aria-pressed={authType === method}
              onClick={() => onChange({ authType: method })}
              className={`py-2 px-3 rounded-lg border text-xs font-medium flex items-center justify-center gap-1.5 transition-all ${
                authType === method
                  ? 'border-blue-500 bg-blue-500/10 text-blue-400'
                  : 'border-zinc-800 bg-zinc-950 text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              {label}
            </button>
          ))}
        </div>
      </div>

      {authType === 'key' ? (
        <div className="space-y-3 p-3 bg-zinc-950/60 rounded-xl border border-zinc-800">
          <div>
            <label htmlFor={`${id}-key`} className={LABEL}>Schlüssel aus ~/.ssh auswählen</label>
            {keys.length === 0 && !isKeyUnlisted ? (
              <p className="text-xs text-amber-300">
                Keine Keys in ~/.ssh gefunden. Erstelle zuerst einen im Bereich „SSH-Keys“.
              </p>
            ) : (
              <select
                id={`${id}-key`}
                value={keyPath || firstKey || ''}
                onChange={(event) => onChange({ keyPath: event.target.value })}
                className={`${FIELD} bg-zinc-900`}
              >
                {isKeyUnlisted && <option value={keyPath}>{keyPath} (nicht in ~/.ssh gefunden)</option>}
                {keys.map((key) => (
                  <option key={key.path} value={key.path}>
                    {key.name} ({key.type.toUpperCase()}) {key.isEncrypted ? '🔒 Passphrase' : ''}
                  </option>
                ))}
              </select>
            )}
          </div>
          <div>
            <label htmlFor={`${id}-passphrase`} className={LABEL}>
              Key-Passphrase (nur nötig, wenn der Schlüssel geschützt ist und nicht im ssh-agent liegt)
            </label>
            <input
              id={`${id}-passphrase`}
              type="password"
              data-initial-focus={startsAtSecret ? '' : undefined}
              placeholder={secretPlaceholder ?? 'Passphrase für Schlüssel'}
              value={value.passphrase || ''}
              onChange={(event) => onChange({ passphrase: event.target.value })}
              className={`${FIELD} bg-zinc-900`}
            />
          </div>
        </div>
      ) : (
        <div className="p-3 bg-zinc-950/60 rounded-xl border border-zinc-800">
          <label htmlFor={`${id}-password`} className={LABEL}>
            Passwort (optional, wird sonst beim Verbinden abgefragt)
          </label>
          <input
            id={`${id}-password`}
            type="password"
            data-initial-focus={startsAtSecret ? '' : undefined}
            placeholder={secretPlaceholder ?? 'SSH-Passwort für Login...'}
            value={value.password || ''}
            onChange={(event) => onChange({ password: event.target.value })}
            className={`${FIELD} bg-zinc-900`}
          />
        </div>
      )}
    </>
  );
};
