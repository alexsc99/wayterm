import React, { useState } from 'react';
import { Info, Loader2, ShieldCheck } from 'lucide-react';
import type { LoginDialogState, LoginReply } from '../types';
import { LoginDialogError, LoginDialogFrame, ServerText } from './LoginDialogFrame';

interface LoginPromptModalProps {
  login: LoginDialogState;
  onReply: (reply: LoginReply) => void;
}

/** What a server wants from the user during a login: a one-time code, or a confirmation on the phone. */
export const LoginPromptModal: React.FC<LoginPromptModalProps> = ({ login, onReply }) => {
  const { step, host, targetLabel, additional, phase, message } = login;
  const { serverText, prompts, refused } = login.question;
  const noAnswers = () => ({ step, answers: prompts.map(() => '') });
  const [typed, setTyped] = useState(noAnswers);
  // The answers stay visible while the server checks them; the next question starts with empty fields.
  if (phase === 'question' && typed.step !== step) setTyped(noAnswers());

  const isWaiting = phase === 'waiting';
  const hasEnded = phase === 'ended';
  const waitingHint = message ?? (serverText && prompts.length === 0 && 'Bestätige die Anmeldung auf deinem Gerät.');

  return (
    <LoginDialogFrame
      icon={ShieldCheck}
      title={`Anmeldung bei „${host.label || host.hostname}“`}
      host={host}
      purpose={targetLabel && `Jump-Host für „${targetLabel}“`}
      cancelLabel={hasEnded ? 'Schließen' : 'Abbrechen'}
      submitLabel={hasEnded ? 'Erneut versuchen' : prompts.length > 0 ? 'Anmelden' : undefined}
      isSubmitDisabled={isWaiting}
      onCancel={() => onReply({ kind: 'cancel' })}
      onSubmit={() => onReply(hasEnded ? { kind: 'retry' } : { kind: 'answers', answers: typed.answers })}
    >
      {additional && !hasEnded && (
        <p className="flex items-start gap-2 text-xs text-zinc-300">
          <Info className="w-4 h-4 text-blue-400 shrink-0" />
          Die bestehende Verbindung ist gerade nicht nutzbar. Melde dich für eine neue noch einmal an.
        </p>
      )}
      {hasEnded && <LoginDialogError>{message}</LoginDialogError>}
      {phase === 'question' && refused === 'input' && (
        <LoginDialogError>Der Server hat die Eingabe abgelehnt. Bitte versuche es noch einmal.</LoginDialogError>
      )}
      {phase === 'question' && refused === 'passwordOrInput' && (
        <LoginDialogError>
          Der Server hat die Anmeldung abgelehnt. Entweder war der Code falsch, oder das gespeicherte Passwort stimmt nicht mehr.{' '}
          <button type="button" onClick={() => onReply({ kind: 'changePassword' })} className="underline hover:text-red-200">
            Passwort neu eingeben
          </button>
        </LoginDialogError>
      )}
      {serverText && <ServerText text={serverText} />}
      {prompts.map(({ label, echo }, index) => (
        <label key={index} className="block text-xs font-medium text-zinc-400 break-words">
          {label || 'Antwort'}
          <input
            type={echo ? 'text' : 'password'}
            autoComplete="one-time-code"
            spellCheck={false}
            // Not disabled: that would take the focus away, and with it Escape.
            readOnly={isWaiting}
            value={typed.answers[index]}
            onChange={({ target }) => setTyped({ step, answers: typed.answers.with(index, target.value) })}
            className="mt-1 w-full bg-zinc-950 border border-zinc-700 rounded-lg px-3 py-2 text-sm font-mono text-zinc-100 focus:outline-none focus:border-blue-500 read-only:opacity-60"
          />
        </label>
      ))}
      {isWaiting && (
        <div role="status" className="flex items-start gap-2 text-xs text-zinc-300">
          <Loader2 className="w-4 h-4 shrink-0 animate-spin text-blue-400" />
          <div>
            <p>Warte auf den Server …</p>
            {waitingHint && <p className="mt-0.5 text-zinc-400">{waitingHint}</p>}
          </div>
        </div>
      )}
    </LoginDialogFrame>
  );
};
