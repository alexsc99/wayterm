import React, { useState } from 'react';
import { Eye, EyeOff, Lock } from 'lucide-react';
import type { SecretAnswer, SecretRequest } from '../utils/credentials';
import { LoginDialogError, LoginDialogFrame, ServerText } from './LoginDialogFrame';

interface CredentialPromptModalProps {
  request: SecretRequest;
  /** null: the user gave up. */
  onAnswer: (answer: SecretAnswer | null) => void;
}

const describeRejection = ({ host, kind, isKeyFileMissing }: SecretRequest): string => {
  if (isKeyFileMissing) return `Die Schlüsseldatei ${host.keyPath} gibt es nicht. Falls der Server Passwörter erlaubt, kannst du dich damit anmelden.`;
  if (kind === 'passphrase') return 'Die Passphrase für den privaten Schlüssel fehlt oder ist falsch.';
  if (host.authType === 'key' && !host.password) {
    return 'Der Server hat den SSH-Schlüssel abgelehnt. Falls er Passwörter erlaubt, kannst du dich damit anmelden.';
  }
  return 'Authentifizierung fehlgeschlagen. Bitte überprüfe dein Passwort.';
};

/** Asks for the password or key passphrase of one host. */
export const CredentialPromptModal: React.FC<CredentialPromptModalProps> = ({ request, onAnswer }) => {
  const { host, target, kind, rejected, serverText } = request;
  const [secret, setSecret] = useState('');
  const [save, setSave] = useState(true);
  const [isVisible, setIsVisible] = useState(false);
  const secretName = kind === 'passphrase' ? 'Passphrase' : 'Passwort';

  return (
    <LoginDialogFrame
      icon={Lock}
      title={kind === 'passphrase' ? 'Schlüssel-Passphrase' : 'SSH-Passwort erforderlich'}
      host={host}
      purpose={host.id === target.id ? undefined : `Jump-Host „${host.label || host.hostname}“ für „${target.label || target.hostname}“`}
      submitLabel="Verbinden"
      onCancel={() => onAnswer(null)}
      onSubmit={() => onAnswer({ secret, save })}
    >
      {rejected && <LoginDialogError>{describeRejection(request)}</LoginDialogError>}
      {!rejected && host.authType === 'key' && (
        <p className="text-xs text-zinc-300">Der Server verlangt zusätzlich zum SSH-Schlüssel dein Passwort.</p>
      )}
      {serverText && <ServerText text={serverText} />}

      <div>
        <label htmlFor="credential-secret" className="block text-xs font-medium text-zinc-400 mb-1">
          {kind === 'passphrase' ? 'Passphrase für den privaten SSH-Schlüssel' : 'Passwort'}
        </label>
        <div className="relative">
          <input
            id="credential-secret"
            type={isVisible ? 'text' : 'password'}
            required
            placeholder={`${secretName} eingeben...`}
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            className="w-full bg-zinc-950 border border-zinc-700 rounded-lg pl-3 pr-10 py-2 text-xs text-zinc-100 focus:outline-none focus:border-blue-500"
          />
          <button
            type="button"
            aria-label={isVisible ? `${secretName} verbergen` : `${secretName} anzeigen`}
            onClick={() => setIsVisible((prev) => !prev)}
            className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-200"
          >
            {isVisible ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
          </button>
        </div>
      </div>

      <label className="flex items-center gap-2 text-xs text-zinc-400 cursor-pointer">
        <input
          type="checkbox"
          checked={save}
          onChange={(e) => setSave(e.target.checked)}
          className="rounded bg-zinc-950 border-zinc-700 text-blue-600 focus:ring-0"
        />
        <span>{secretName} nach erfolgreicher Anmeldung für diesen Host speichern</span>
      </label>
    </LoginDialogFrame>
  );
};
