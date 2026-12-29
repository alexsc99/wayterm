import React, { useId } from 'react';
import { IdCard, Info } from 'lucide-react';
import type { SavedLogin, SSHHost, SSHKeyFile } from '../../types';
import { chooseLogin, describeLogin, findLogin } from '../../utils/logins';
import { LoginFields } from './LoginFields';

interface HostLoginFieldsProps {
  value: Partial<SSHHost>;
  /** The host as it was opened, null for a new one. */
  opened: SSHHost | null;
  /** Sorted. */
  logins: SavedLogin[];
  keys: SSHKeyFile[];
  onChange: (patch: Partial<SSHHost>) => void;
}

/** Part of the host form that is about the login: a saved one, or data of its own. */
export const HostLoginFields: React.FC<HostLoginFieldsProps> = ({ value, opened, logins, keys, onChange }) => {
  const id = useId();
  const login = findLogin(logins, value);
  const losesSecret = opened !== null && !findLogin(logins, opened) && !!(opened.password || opened.passphrase);

  return (
    <>
      {logins.length > 0 && (
        <div>
          <label htmlFor={id} className="block text-xs font-medium text-zinc-400 mb-1">Zugangsdaten</label>
          <select
            id={id}
            value={login?.id ?? ''}
            onChange={(event) => onChange(chooseLogin(value, opened, event.target.value || undefined, logins))}
            className="w-full bg-zinc-950 border border-zinc-700 rounded-lg px-3 py-2 text-xs text-zinc-100 focus:outline-none focus:border-blue-500"
          >
            <option value="">Eigene Daten nur für diesen Host</option>
            {logins.map(({ id: loginId, name, username }) => (
              <option key={loginId} value={loginId}>{name} ({username})</option>
            ))}
          </select>
        </div>
      )}
      {login ? (
        <div role="status" className="p-3 bg-zinc-950/60 rounded-xl border border-zinc-800 space-y-1.5 text-xs">
          <p className="flex items-center gap-2 text-zinc-200">
            <IdCard className="w-4 h-4 shrink-0 text-blue-400" />
            <span className="font-mono truncate">{login.username}</span>
            <span className={`truncate ${login.isUnreadable ? 'text-amber-300' : 'text-zinc-400'}`}>{describeLogin(login, keys)}</span>
          </p>
          {losesSecret && (
            <p className="flex items-start gap-2 text-amber-300">
              <Info className="w-4 h-4 shrink-0" />
              Was dieser Host bisher als eigenes Passwort oder eigene Passphrase gespeichert hat, wird beim Speichern gelöscht.
            </p>
          )}
        </div>
      ) : (
        <LoginFields value={value} keys={keys} onChange={onChange} />
      )}
    </>
  );
};
