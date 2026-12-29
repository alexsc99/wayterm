import React, { useState } from 'react';
import { Eye, EyeOff, Lock } from 'lucide-react';
import { isSecretOfLogin, type SecretAnswer, type SecretRequest } from '../utils/credentials';
import { LoginDialogError, LoginDialogFrame, ServerText } from './LoginDialogFrame';

interface CredentialPromptModalProps {
  request: SecretRequest;
  /** This question or another one about the same login tells that its password is wrong everywhere. */
  isLoginWrong?: boolean;
  /** The user has begun to type. */
  onType?: () => void;
  /** null: the user gave up. */
  onAnswer: (answer: SecretAnswer | null) => void;
}

const describeRejection = ({ host, kind, isKeyFileMissing, isHeldBack, isLoginWrong, isRepeated, login }: SecretRequest): string => {
  if (isRepeated && kind === 'password') return 'Der Server hat auch das eingegebene Passwort abgelehnt. Bitte überprüfe es.';
  if (login && (isHeldBack || isLoginWrong)) {
    return `${isHeldBack ? 'Andere' : 'Auch andere'} Server haben das Passwort der Zugangsdaten „${login.name}“ abgelehnt. Gib das richtige ein.`;
  }
  if (isKeyFileMissing) return `Die Schlüsseldatei ${host.keyPath} gibt es nicht. Falls der Server Passwörter erlaubt, kannst du dich damit anmelden.`;
  if (kind === 'passphrase') return 'Die Passphrase für den privaten Schlüssel fehlt oder ist falsch.';
  if (host.authType === 'key' && !host.password) {
    return 'Der Server hat den SSH-Schlüssel abgelehnt. Falls er Passwörter erlaubt, kannst du dich damit anmelden.';
  }
  return 'Authentifizierung fehlgeschlagen. Bitte überprüfe dein Passwort.';
};

/**
 * What happens to the secret if the user does not choose. A login that has one already keeps it: perhaps only this server
 * has another password, and all other hosts would lose theirs. Unless it is wrong everywhere, or cannot be read.
 */
function defaultSave(request: SecretRequest, isLoginWrong: boolean): SecretAnswer['save'] {
  const { login, isUnsaved, formerSave } = request;
  // Who has only mistyped something does not look at the choice again.
  if (formerSave !== undefined && (formerSave !== 'login' || isSecretOfLogin(request))) return formerSave;
  if (!login) return !isUnsaved;
  const isLoginToBlame = !login.hasSecret || login.isUnreadable === true || isLoginWrong;
  return isSecretOfLogin(request) && isLoginToBlame && 'login';
}

/** Asks for the password or key passphrase of one host. */
export const CredentialPromptModal: React.FC<CredentialPromptModalProps> = ({
  request, isLoginWrong = request.isLoginWrong ?? false, onType, onAnswer,
}) => {
  const { host, target, kind, rejected, serverText, login, loginHostCount = 1, isUnsaved } = request;
  const [secret, setSecret] = useState('');
  const [chosen, setChosen] = useState<SecretAnswer['save']>();
  const [isVisible, setIsVisible] = useState(false);
  const secretName = kind === 'passphrase' ? 'Passphrase' : 'Passwort';
  const save = chosen ?? defaultSave(request, isLoginWrong);
  const places: { save: SecretAnswer['save']; label: string; note?: string }[] = login ? [
    ...(isSecretOfLogin(request) ? [{
      save: 'login' as const,
      label: loginHostCount > 1 ? `Für alle ${loginHostCount} Hosts mit „${login.name}“` : `In den Zugangsdaten „${login.name}“`,
      note: login.hasSecret && !login.isUnreadable
        ? `${kind === 'passphrase' ? 'Die bisherige Passphrase' : 'Das bisherige Passwort'} wird ersetzt.` : undefined,
    }] : []),
    { save: true, label: 'Nur für diesen Host', note: `Er verlässt dafür die Zugangsdaten „${login.name}“.` },
    { save: false, label: 'Nicht speichern' },
  ] : [];

  const type = (typed: string): void => {
    setSecret(typed);
    // What is chosen by now stays, whatever other servers say while the user types.
    setChosen(save);
    onType?.();
  };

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
            onChange={(e) => type(e.target.value)}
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

      {login ? (
        <fieldset className="space-y-1.5 text-xs text-zinc-300">
          <legend className="mb-1.5 text-zinc-400">{secretName} nach erfolgreicher Anmeldung speichern:</legend>
          {places.map((place) => (
            <label key={String(place.save)} className="flex items-start gap-2 cursor-pointer">
              <input
                type="radio"
                name="credential-save"
                checked={save === place.save}
                onChange={() => setChosen(place.save)}
                className="mt-0.5 bg-zinc-950 border-zinc-700 text-blue-600 focus:ring-0"
              />
              <span className="min-w-0 break-words">
                {place.label}
                {place.note && save === place.save && <span className="block text-[11px] text-zinc-500">{place.note}</span>}
              </span>
            </label>
          ))}
        </fieldset>
      ) : !isUnsaved && (
        <label className="flex items-center gap-2 text-xs text-zinc-400 cursor-pointer">
          <input
            type="checkbox"
            checked={save !== false}
            onChange={(e) => setChosen(e.target.checked)}
            className="rounded bg-zinc-950 border-zinc-700 text-blue-600 focus:ring-0"
          />
          <span>{secretName} nach erfolgreicher Anmeldung für diesen Host speichern</span>
        </label>
      )}
    </LoginDialogFrame>
  );
};
