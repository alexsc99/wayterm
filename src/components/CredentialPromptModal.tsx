import React, { useState } from 'react';
import { AlertCircle, Eye, EyeOff, Lock, Server, X } from 'lucide-react';
import type { SecretAnswer, SecretRequest } from '../utils/credentials';

interface CredentialPromptModalProps {
  request: SecretRequest;
  /** null: the user gave up. */
  onAnswer: (answer: SecretAnswer | null) => void;
}

const describeRejection = ({ host, kind }: SecretRequest): string => {
  if (kind === 'passphrase') return 'Die Passphrase für den privaten Schlüssel fehlt oder ist falsch.';
  if (host.authType === 'key') {
    return 'Der Server hat den SSH-Schlüssel abgelehnt. Falls er Passwörter erlaubt, kannst du dich damit anmelden.';
  }
  return 'Authentifizierung fehlgeschlagen. Bitte überprüfe dein Passwort.';
};

/** Asks for the password or key passphrase of one host. */
export const CredentialPromptModal: React.FC<CredentialPromptModalProps> = ({ request, onAnswer }) => {
  const { host, target, kind, rejected } = request;
  const [secret, setSecret] = useState('');
  const [save, setSave] = useState(true);
  const [isVisible, setIsVisible] = useState(false);
  const secretName = kind === 'passphrase' ? 'Passphrase' : 'Passwort';

  return (
    <div
      className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center z-50 p-4"
      onKeyDown={(e) => {
        if (e.key === 'Escape') onAnswer(null);
      }}
    >
      <div
        role="dialog"
        aria-labelledby="credential-title"
        className="bg-zinc-900 border border-zinc-700 rounded-2xl w-full max-w-sm shadow-2xl overflow-hidden"
      >
        <div className="px-5 py-4 border-b border-zinc-800 flex items-center justify-between">
          <h3 id="credential-title" className="font-semibold text-sm text-zinc-100 flex items-center gap-2">
            <Lock className="w-4 h-4 text-blue-400" />
            {kind === 'passphrase' ? 'Schlüssel-Passphrase' : 'SSH-Passwort erforderlich'}
          </h3>
          <button
            type="button"
            aria-label="Schließen"
            onClick={() => onAnswer(null)}
            className="p-1 hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 rounded-md"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            onAnswer({ secret, save });
          }}
          className="p-5 space-y-4"
        >
          <div className="flex items-center gap-2">
            <div className="w-6 h-6 shrink-0 rounded bg-blue-500/10 flex items-center justify-center text-blue-400">
              <Server className="w-3.5 h-3.5" />
            </div>
            <div className="min-w-0">
              <p className="text-xs font-mono text-zinc-200 truncate">
                {host.username}@{host.hostname}:{host.port}
              </p>
              {host.id !== target.id && (
                <p className="text-xs text-zinc-400 truncate">
                  Jump-Host „{host.label || host.hostname}“ für „{target.label || target.hostname}“
                </p>
              )}
            </div>
          </div>

          {rejected && (
            <div className="p-2.5 rounded-lg bg-red-500/10 border border-red-500/20 flex items-start gap-2 text-xs text-red-300">
              <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
              <span>{describeRejection(request)}</span>
            </div>
          )}

          <div>
            <label htmlFor="credential-secret" className="block text-xs font-medium text-zinc-400 mb-1">
              {kind === 'passphrase' ? 'Passphrase für den privaten SSH-Schlüssel' : 'Passwort'}
            </label>
            <div className="relative">
              <input
                id="credential-secret"
                type={isVisible ? 'text' : 'password'}
                autoFocus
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

          <div className="flex items-center justify-end gap-2 pt-3 border-t border-zinc-800">
            <button
              type="button"
              onClick={() => onAnswer(null)}
              className="px-3 py-1.5 text-xs text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 rounded-lg transition-colors"
            >
              Abbrechen
            </button>
            <button
              type="submit"
              className="px-4 py-1.5 text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-lg transition-colors"
            >
              Verbinden
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
