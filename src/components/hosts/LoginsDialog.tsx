import React, { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, AlertTriangle, ArrowLeft, IdCard, Pencil, Plus, Star, Trash2, X } from 'lucide-react';
import type { LoginEdit, SavedLogin, SSHHost, SSHKeyFile } from '../../types';
import { countHosts } from '../../utils/backup';
import { cleanGroupName } from '../../utils/hostEdit';
import { compareHosts, hostName } from '../../utils/hostGroups';
import { describeLogin, findLogin, hostsWithSameData, MAX_LOGIN_NAME_LENGTH, sortLogins, type LoginDraft } from '../../utils/logins';
import { LoginFields } from './LoginFields';
import { handleModalKeys, ignoreSecondClick } from './modalFocus';
import { ProductionBadge } from './ProductionBadge';

interface LoginsDialogProps {
  logins: SavedLogin[];
  hosts: SSHHost[];
  keys: SSHKeyFile[];
  /** Why the logins could not be read. Then there seem to be none. */
  problem?: string | null;
  /** Starts with the form of this one, or that of a new one, and is over after it. */
  start?: LoginsStart;
  /** Rejects with a message for the user. `assignTo`: hosts that get it as well. */
  onSave: (edit: LoginEdit, assignTo: string[]) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onClose: () => void;
}

export interface LoginsStart {
  /** Missing for a new one. */
  loginId?: string;
  /** Its password was refused by several servers. */
  isRefused?: boolean;
}

type Step = { name: 'list' } | { name: 'edit'; login?: SavedLogin } | { name: 'delete'; login: SavedLogin };

const LIST: Step = { name: 'list' };

const hostsOf = (hosts: readonly SSHHost[], { id }: SavedLogin): SSHHost[] =>
  hosts.filter(({ loginId }) => loginId === id).sort(compareHosts);

const HostNames: React.FC<{ hosts: SSHHost[] }> = ({ hosts }) => (
  <ul tabIndex={0} aria-label="Hosts" className="max-h-40 overflow-y-auto rounded-lg bg-zinc-950 border border-zinc-800 px-3 py-2 space-y-1">
    {hosts.map((host) => (
      <li key={host.id} className="flex items-center gap-2 min-w-0">
        <span className="truncate" title={hostName(host)}>{hostName(host)}</span>
        {host.isProduction && <ProductionBadge />}
      </li>
    ))}
  </ul>
);

const LoginList: React.FC<Pick<LoginsDialogProps, 'logins' | 'hosts' | 'keys' | 'problem' | 'onClose'> & { onShow: (step: Step) => void }> = ({
  logins, hosts, keys, problem, onClose, onShow,
}) => (
  <>
    <div className="min-h-0 overflow-y-auto p-5 space-y-3 text-xs text-zinc-300">
      <p className="text-zinc-400 leading-relaxed">
        Ein Benutzer mit Passwort oder Key für mehrere Hosts. Änderst du ihn hier, gilt das für alle Hosts, die ihn benutzen. In einem Host
        wählst du ihn unter „Zugangsdaten“ aus.
      </p>
      {problem ? (
        <p role="alert" className="flex items-start gap-2 p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-300 leading-relaxed">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span className="min-w-0 break-words">
            {problem} Ersetze die Datei durch eine ältere Fassung oder lösche sie. Bis dahin fragen Hosts mit Zugangsdaten nach dem Passwort.
          </span>
        </p>
      ) : logins.length === 0 ? (
        <p className="px-4 py-6 rounded-xl border border-dashed border-zinc-800 text-center text-zinc-500">Noch keine Zugangsdaten gespeichert.</p>
      ) : (
        <ul className="space-y-2">
          {sortLogins(logins).map((login) => (
            <li key={login.id} className="flex items-center gap-2 rounded-xl border border-zinc-800 bg-zinc-950/60 pl-3 pr-1.5 py-2">
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="truncate font-semibold text-zinc-100" title={login.name}>{login.name}</span>
                  {login.isDefault && (
                    <span className="shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border border-blue-500/30 bg-blue-500/10 text-blue-400 text-[10px] font-medium">
                      <Star className="w-3 h-3" />
                      Standard
                    </span>
                  )}
                </div>
                <p className="truncate">
                  <span className="font-mono">{login.username}</span>
                  <span className={login.isUnreadable || (login.authType === 'password' && !login.hasSecret) ? 'text-amber-300' : 'text-zinc-400'}>
                    {' · '}{describeLogin(login, keys)}
                  </span>
                </p>
                <p className="text-[11px] text-zinc-500">
                  {hostsOf(hosts, login).length === 0 ? 'Noch von keinem Host benutzt' : `Von ${countHosts(hostsOf(hosts, login).length)} benutzt`}
                </p>
              </div>
              <button
                type="button"
                onClick={() => onShow({ name: 'edit', login })}
                aria-label={`Zugangsdaten „${login.name}“ bearbeiten`}
                title="Bearbeiten"
                className="shrink-0 p-1.5 hover:bg-zinc-800 rounded-lg text-zinc-400 hover:text-zinc-200 transition-colors"
              >
                <Pencil className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => onShow({ name: 'delete', login })}
                aria-label={`Zugangsdaten „${login.name}“ löschen`}
                title="Löschen"
                className="shrink-0 p-1.5 hover:bg-red-500/10 rounded-lg text-zinc-400 hover:text-red-400 transition-colors"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
    <div className="shrink-0 mx-5 pt-3 pb-5 border-t border-zinc-800 flex items-center justify-between gap-2">
      {/* They could not be saved. */}
      {!problem && (
        <button
          type="button"
          data-initial-focus
          onClick={() => onShow({ name: 'edit' })}
          className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-lg transition-colors"
        >
          <Plus className="w-3.5 h-3.5" />
          Neue Zugangsdaten
        </button>
      )}
      <button
        type="button"
        data-initial-focus={problem ? true : undefined}
        onClick={onClose}
        className="ml-auto px-3 py-1.5 text-xs text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 rounded-lg transition-colors"
      >
        Fertig
      </button>
    </div>
  </>
);

const NEW_LOGIN: LoginDraft = { username: '', authType: 'password' };

const LoginForm: React.FC<Pick<LoginsDialogProps, 'logins' | 'hosts' | 'keys'> & {
  /** Missing for a new one. */
  login?: SavedLogin;
  isRefused: boolean;
  isBusy: boolean;
  onSubmit: (edit: LoginEdit, assignTo: string[]) => void;
  onCancel: () => void;
}> = ({ logins, hosts, keys, login, isRefused, isBusy, onSubmit, onCancel }) => {
  const id = useId();
  const [name, setName] = useState(login?.name ?? '');
  /** The secret is only in it if it was typed or copied from a host. */
  const [draft, setDraft] = useState<LoginDraft>(login ? { username: login.username, authType: login.authType, keyPath: login.keyPath } : NEW_LOGIN);
  const [isDefault, setIsDefault] = useState(login?.isDefault === true);
  const [isAssigning, setIsAssigning] = useState(true);
  const [isRemoving, setIsRemoving] = useState(false);

  const cleaned = cleanGroupName(name);
  const isNameTaken = logins.some((other) => other.id !== login?.id && other.name.toLocaleLowerCase('de') === cleaned.toLocaleLowerCase('de'));
  const users = login ? hostsOf(hosts, login) : [];
  const secretName = draft.authType === 'key' ? 'Passphrase' : 'Passwort';
  const typed = (draft.authType === 'key' ? draft.passphrase : draft.password) || '';
  /** A secret does not stay with another kind of login or another key. */
  const isSameKind = login?.authType === draft.authType && (draft.authType === 'password' || login.keyPath === draft.keyPath);
  const hasStoredSecret = login?.hasSecret === true && isSameKind;
  /** Whoever has a login of their own is not offered: they have just been given another one on purpose. */
  const sources = hosts.filter((host) => !findLogin(logins, host)).sort(compareHosts);
  const twins = login ? [] : hostsWithSameData(hosts, logins, draft).sort(compareHosts);

  const copyFrom = (hostId: string) => {
    const host = sources.find((other) => other.id === hostId);
    if (!host) return;
    const { username, authType, password, keyPath, passphrase } = host;
    setDraft(authType === 'key' ? { username, authType, keyPath, passphrase } : { username, authType, password });
    // Also in place of the one that came with another host.
    if (!cleaned || cleaned === draft.username) setName(username);
  };

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (isBusy || !cleaned || isNameTaken || !draft.username.trim()) return;
    onSubmit({
      ...(login ? { id: login.id } : {}),
      name: cleaned,
      username: draft.username.trim(),
      authType: draft.authType,
      keyPath: draft.authType === 'key' ? draft.keyPath : undefined,
      isDefault: isDefault || undefined,
      secret: typed || (isRemoving ? '' : undefined),
    }, isAssigning ? twins.map((host) => host.id) : []);
  };

  return (
    <form onSubmit={submit} className="min-h-0 flex flex-col">
      <div className="min-h-0 overflow-y-auto p-5 space-y-4 text-xs text-zinc-300">
        {isRefused && (
          <p className="flex items-start gap-2 p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-300 leading-relaxed">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>
              Mehrere Server haben dieses Passwort abgelehnt. Damit keiner dein Konto sperrt, probiert Wayterm es bei den anderen nicht mehr von
              selbst aus. Gib das richtige ein. Stimmt es doch, dann öffne ein Terminal zu einem dieser Hosts: Klappt die Anmeldung dort,
              geht es überall weiter.
            </span>
          </p>
        )}
        {!login && sources.length > 0 && (
          <div>
            <label htmlFor={`${id}-source`} className="block text-xs font-medium text-zinc-400 mb-1">Daten übernehmen von (optional)</label>
            <select
              id={`${id}-source`}
              defaultValue=""
              onChange={(event) => copyFrom(event.target.value)}
              className="w-full bg-zinc-950 border border-zinc-700 rounded-lg px-3 py-2 text-xs text-zinc-100 focus:outline-none focus:border-blue-500"
            >
              <option value="">Host wählen …</option>
              {sources.map((host) => (
                <option key={host.id} value={host.id}>{hostName(host)} ({host.username})</option>
              ))}
            </select>
          </div>
        )}
        <div>
          <label htmlFor={`${id}-name`} className="block text-xs font-medium text-zinc-400 mb-1">Name *</label>
          <input
            id={`${id}-name`}
            type="text"
            data-initial-focus={isRefused ? undefined : ''}
            maxLength={MAX_LOGIN_NAME_LENGTH}
            spellCheck={false}
            autoComplete="off"
            placeholder="z. B. Admin Webserver"
            value={name}
            aria-invalid={isNameTaken}
            aria-describedby={`${id}-name-note`}
            onChange={(event) => setName(event.target.value)}
            className="w-full bg-zinc-950 border border-zinc-700 rounded-lg px-3 py-2 text-xs text-zinc-100 focus:outline-none focus:border-blue-500"
          />
          <p id={`${id}-name-note`} role="status" className={isNameTaken ? 'mt-1 text-amber-300' : ''}>
            {isNameTaken && 'Diesen Namen gibt es schon.'}
          </p>
        </div>
        <LoginFields
          value={draft}
          keys={keys}
          onChange={(patch) => setDraft((prev) => ({ ...prev, ...patch }))}
          startsAtSecret={isRefused}
          secretPlaceholder={
            !hasStoredSecret || isRemoving ? undefined
              : login.isUnreadable ? `${secretName} nicht lesbar, neu eingeben` : `${secretName} gespeichert, zum Ändern neu eingeben`
          }
        />
        {login?.hasSecret && !isSameKind && (
          <p role="status" className="flex items-start gap-2 text-amber-300">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            {login.authType === 'key' ? 'Die gespeicherte Passphrase' : 'Das gespeicherte Passwort'} wird beim Speichern gelöscht.
          </p>
        )}
        {hasStoredSecret && !typed && (
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={isRemoving} onChange={(event) => setIsRemoving(event.target.checked)} className="accent-blue-500" />
            Gespeicherte{draft.authType === 'key' ? '' : 's'} {secretName} löschen
          </label>
        )}
        <label className="flex items-start gap-2 cursor-pointer">
          <input type="checkbox" checked={isDefault} onChange={(event) => setIsDefault(event.target.checked)} className="mt-0.5 accent-blue-500" />
          <span>
            <span className="block font-medium">Standard für neue Hosts</span>
            <span className="block text-[11px] text-zinc-500">
              Beim Anlegen eines Hosts sind sie dann schon ausgewählt. Vorhandene Hosts ändert das nicht.
            </span>
          </span>
        </label>
        {twins.length > 0 && (
          <div className="space-y-2">
            <label className="flex items-start gap-2 cursor-pointer">
              <input type="checkbox" checked={isAssigning} onChange={(event) => setIsAssigning(event.target.checked)} className="mt-0.5 accent-blue-500" />
              <span>
                <span className="block font-medium">
                  {twins.length === 1 ? 'Dem Host mit denselben Daten zuweisen' : `Den ${twins.length} Hosts mit denselben Daten zuweisen`}
                </span>
                <span className="block text-[11px] text-zinc-500">
                  Für {twins.length === 1 ? 'ihn' : 'sie'} ändert sich nichts, außer dass du die Daten ab jetzt nur noch hier pflegst.
                </span>
              </span>
            </label>
            {isAssigning && <HostNames hosts={twins} />}
          </div>
        )}
        {users.length > 0 && (
          <div className="space-y-2">
            <p className="text-zinc-400">{users.length === 1 ? 'Eine Änderung gilt für diesen Host:' : `Eine Änderung gilt für diese ${users.length} Hosts:`}</p>
            <HostNames hosts={users} />
          </div>
        )}
      </div>
      <div className="shrink-0 mx-5 pt-3 pb-5 border-t border-zinc-800 flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="px-3 py-1.5 text-xs text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 rounded-lg transition-colors"
        >
          Abbrechen
        </button>
        <button
          type="submit"
          disabled={!cleaned || isNameTaken || !draft.username.trim()}
          className="px-4 py-1.5 text-xs font-medium bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white rounded-lg transition-colors"
        >
          {isBusy ? 'Wird gespeichert …' : login ? 'Änderungen speichern' : 'Anlegen'}
        </button>
      </div>
    </form>
  );
};

const DeleteLogin: React.FC<{ login: SavedLogin; hosts: SSHHost[]; onConfirm: () => void; onCancel: () => void }> = ({
  login, hosts, onConfirm, onCancel,
}) => {
  const users = hostsOf(hosts, login);
  return (
    <>
      <div className="min-h-0 overflow-y-auto p-5 space-y-3 text-xs text-zinc-300 leading-relaxed">
        {users.length === 0 ? (
          <p>
            Kein Host benutzt sie.
            {login.hasSecret && ` ${login.authType === 'key' ? 'Die gespeicherte Passphrase' : 'Das gespeicherte Passwort'} wird mitgelöscht.`}
          </p>
        ) : (
          <>
            <p>
              {users.length === 1 ? 'Dieser Host benutzt sie.' : `Diese ${users.length} Hosts benutzen sie.`}{' '}
              {!login.isUnreadable && (login.authType === 'key' || login.hasSecret)
                ? `Benutzer und ${login.authType === 'key' ? 'Key' : 'Passwort'} bleiben dort als eigene Daten erhalten, du kannst dich also weiter anmelden.`
                : 'Der Benutzer bleibt dort erhalten.'}
              {' '}Änderungen machst du danach in jedem Host einzeln.
            </p>
            {login.isUnreadable && (
              <p className="flex items-start gap-2 text-amber-300">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                {login.authType === 'key' ? 'Die Passphrase' : 'Das Passwort'} lässt sich nicht lesen und geht dabei verloren.
              </p>
            )}
            <HostNames hosts={users} />
          </>
        )}
      </div>
      <div className="shrink-0 mx-5 pt-3 pb-5 border-t border-zinc-800 flex items-center justify-end gap-2">
        <button
          type="button"
          data-initial-focus
          onClick={onCancel}
          className="px-3 py-1.5 text-xs text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 rounded-lg transition-colors"
        >
          Abbrechen
        </button>
        <button
          type="button"
          onClick={onConfirm}
          className="px-4 py-1.5 text-xs font-medium bg-red-600 hover:bg-red-500 text-white rounded-lg transition-colors"
        >
          Zugangsdaten löschen
        </button>
      </div>
    </>
  );
};

/** Creates, changes and deletes the logins that several hosts share. */
export const LoginsDialog: React.FC<LoginsDialogProps> = ({ logins, hosts, keys, problem, start, onSave, onDelete, onClose }) => {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const [step, setStep] = useState<Step>(() => {
    const login = start && findLogin(logins, start);
    // It may have been deleted since.
    return start && (login || start.loginId === undefined) ? { name: 'edit', login } : LIST;
  });
  /** Then it is only about this form. */
  const [isOnlyForm] = useState(step.name === 'edit');
  const [error, setError] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const busyRef = useRef(false);

  useEffect(() => {
    const formerFocus = document.activeElement;
    return () => {
      if (formerFocus instanceof HTMLElement && formerFocus.isConnected) formerFocus.focus();
    };
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    (dialog?.querySelector<HTMLElement>('[data-initial-focus]') ?? dialog)?.focus();
  }, [step]);

  // What has the focus may be disabled meanwhile, and keys must not reach the page behind.
  useEffect(() => {
    if (isBusy) dialogRef.current?.focus();
  }, [isBusy]);

  const showStep = (next: Step) => {
    setError(null);
    setStep(next);
  };

  const run = async (action: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setIsBusy(true);
    setError(null);
    try {
      await action();
      if (isOnlyForm) onClose();
      else setStep(LIST);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      busyRef.current = false;
      setIsBusy(false);
    }
  };

  const title = step.name === 'list' ? 'Zugangsdaten'
    : step.name === 'delete' ? `Zugangsdaten „${step.login.name}“ löschen?`
      : step.login ? `Zugangsdaten „${step.login.name}“` : 'Neue Zugangsdaten';
  const goBack = () => !isBusy && showStep(LIST);
  const leaveStep = () => {
    if (isBusy) return;
    if (step.name === 'list' || isOnlyForm) onClose();
    else goBack();
  };
  return createPortal(
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-busy={isBusy}
      tabIndex={-1}
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 outline-none"
      onClickCapture={ignoreSecondClick}
      onKeyDown={(event) => handleModalKeys(event, leaveStep)}
    >
      <div className="w-full max-w-lg max-h-[90vh] flex flex-col bg-zinc-900 border border-zinc-700 rounded-2xl shadow-2xl overflow-hidden">
        <div className="shrink-0 px-5 py-4 border-b border-zinc-800 flex items-center justify-between gap-2">
          <div className="min-w-0 flex items-center gap-2">
            {step.name !== 'list' && !isOnlyForm && (
              <button
                type="button"
                aria-label="Zurück zur Liste"
                title="Zurück zur Liste"
                onClick={goBack}
                className="shrink-0 p-1 -ml-1 hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 rounded-md"
              >
                <ArrowLeft className="w-4 h-4" />
              </button>
            )}
            <h3 id={titleId} className="min-w-0 font-semibold text-sm text-zinc-100 flex items-center gap-2">
              {step.name === 'delete' ? <AlertTriangle className="w-4 h-4 shrink-0 text-red-400" /> : <IdCard className="w-4 h-4 shrink-0 text-blue-400" />}
              <span className="truncate" title={title}>{title}</span>
            </h3>
          </div>
          <button
            type="button"
            aria-label="Schließen"
            onClick={() => !isBusy && onClose()}
            className="shrink-0 p-1 hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 rounded-md"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        {error && (
          <div role="alert" className="shrink-0 mx-5 mt-4 p-2.5 rounded-lg bg-red-500/10 border border-red-500/20 flex items-start gap-2 text-xs text-red-300">
            <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
            <div className="min-w-0 break-words">{error}</div>
          </div>
        )}
        {step.name === 'list' && <LoginList logins={logins} hosts={hosts} keys={keys} problem={problem} onClose={onClose} onShow={showStep} />}
        {step.name === 'edit' && (
          <LoginForm
            key={step.login?.id ?? 'new'}
            logins={logins}
            hosts={hosts}
            keys={keys}
            login={step.login}
            isRefused={isOnlyForm && start?.isRefused === true}
            isBusy={isBusy}
            onSubmit={(edit, assignTo) => void run(() => onSave(edit, assignTo))}
            onCancel={leaveStep}
          />
        )}
        {step.name === 'delete' && (
          <DeleteLogin login={step.login} hosts={hosts} onConfirm={() => void run(() => onDelete(step.login.id))} onCancel={goBack} />
        )}
      </div>
    </div>,
    document.body
  );
};
