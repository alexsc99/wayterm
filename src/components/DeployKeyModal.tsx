import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, CheckCircle2, Info, Loader2, Search, Upload, X } from 'lucide-react';
import type { WithCredentials } from '../hooks/useLoginDialogs';
import type { SavedLogin, SSHHost, SSHKeyFile } from '../types';
import { splitServerText } from '../utils/credentials';
import { filterHosts } from '../utils/hostFilter';
import { groupHosts, hostName } from '../utils/hostGroups';
import { hostWithKey, keyTestHost, messageOf, testKeyLogin, usesKey, type LoginCheck } from '../utils/keyDeployment';
import { findLogin } from '../utils/logins';
import { HostName } from './commands/HostName';
import { handleModalKeys, useModalFocus } from './hosts/modalFocus';
import { LoginDialogError, ServerText } from './LoginDialogFrame';
import { SYSTEM_WORDS } from '../utils/platform';

interface DeployKeyModalProps {
  sshKey: SSHKeyFile;
  hosts: SSHHost[];
  logins: SavedLogin[];
  withCredentials: WithCredentials;
  onSaveHost: (host: SSHHost) => Promise<boolean>;
  onClose: () => void;
  /** What became of the key if the dialog was closed before that was clear. */
  onLateResult: (message: string, isError: boolean) => void;
}

type Progress =
  | { step: 'choose'; error?: string }
  | { step: 'deploying' }
  /** `account`: the host with everything that the user has entered for its login. */
  | { step: 'testing'; account: SSHHost; wasThere: boolean }
  | { step: 'done'; account: SSHHost; wasThere: boolean; check: LoginCheck; passphrase?: string };

const addressOf = ({ username, hostname, port }: SSHHost): string => `${username}@${hostname}:${port || 22}`;

const HostChoice: React.FC<{
  hosts: SSHHost[];
  /** Those the search has left. */
  shown: SSHHost[];
  query: string;
  onQueryChange: (query: string) => void;
  selectedId?: string;
  onSelect: (id: string) => void;
  keyPath: string;
}> = ({ hosts, shown, query, onQueryChange, selectedId, onSelect, keyPath }) => {
  const listRef = useRef<HTMLDivElement>(null);
  const radioName = useId();
  const groups = useMemo(() => groupHosts(shown), [shown]);
  const hasGroups = groups.some(({ name }) => name !== '');

  // After a failure the list is a new one, and the next attempt goes to the host that is still chosen.
  useEffect(() => {
    listRef.current?.querySelector('input:checked')?.scrollIntoView({ block: 'center' });
  }, []);

  return (
    <>
      <div className="relative">
        <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
        <input
          type="text"
          data-initial-focus
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'ArrowDown') return;
            e.preventDefault();
            const radio = listRef.current?.querySelector<HTMLInputElement>('input:checked') ?? listRef.current?.querySelector('input');
            radio?.focus();
            radio?.click();
          }}
          placeholder="Host suchen …"
          aria-label="Host suchen"
          spellCheck={false}
          autoComplete="off"
          className="w-full bg-zinc-950 border border-zinc-700 rounded-lg pl-8 pr-3 py-2 text-xs text-zinc-100 focus:outline-none focus:border-blue-500"
        />
      </div>
      <div
        ref={listRef}
        role="radiogroup"
        aria-label="Host auswählen"
        className="h-64 overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-950 px-1 pb-1"
      >
        {shown.length === 0 && (
          <p className="px-3 py-8 text-center text-xs text-zinc-500 break-words">
            {hosts.length === 0 ? 'Du hast noch keine Hosts gespeichert. Lege zuerst unter „Hosts“ einen an.' : `Kein Host passt zu „${query.trim()}“.`}
          </p>
        )}
        {groups.map(({ name, hosts: members }) => (
          <div key={name} role="group" aria-label={name || 'Ohne Ordner'} className="pt-1">
            {hasGroups && (
              <p className="sticky top-0 z-10 px-2 py-1 bg-zinc-950 text-[11px] font-semibold text-zinc-400 truncate" title={name || undefined}>
                {name || 'Ohne Ordner'}
              </p>
            )}
            {members.map((host) => (
              <label
                key={host.id}
                className={`flex items-start gap-2 px-2 py-1.5 rounded-lg cursor-pointer ${host.id === selectedId ? 'bg-blue-600/20' : 'hover:bg-zinc-800/70'}`}
              >
                <input
                  type="radio"
                  name={radioName}
                  checked={host.id === selectedId}
                  onChange={() => onSelect(host.id)}
                  className="mt-0.5 shrink-0 accent-blue-500"
                />
                <span className="min-w-0 flex-1 text-xs text-zinc-200">
                  <HostName host={host} />
                  <span className="block truncate font-mono text-[11px] text-zinc-500">{addressOf(host)}</span>
                </span>
                {usesKey(host, keyPath) && <span className="shrink-0 text-[11px] text-zinc-500">nutzt ihn schon</span>}
              </label>
            ))}
          </div>
        ))}
      </div>
    </>
  );
};

const STEP_ICONS = {
  running: <Loader2 className="w-4 h-4 shrink-0 animate-spin text-blue-400" />,
  good: <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />,
  bad: <AlertCircle className="w-4 h-4 shrink-0 text-amber-400" />,
};

const Step: React.FC<{ state: keyof typeof STEP_ICONS; title: string; children?: React.ReactNode }> = ({ state, title, children }) => (
  <li className="flex items-start gap-2 text-xs">
    {STEP_ICONS[state]}
    <div className="min-w-0 flex-1 space-y-1.5">
      <p className="font-medium text-zinc-100">{title}</p>
      {children}
    </div>
  </li>
);

const Detail: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <p className="text-zinc-400 leading-relaxed break-words">{children}</p>
);

/** The key is not on the server. */
const Failure: React.FC<{ error: string }> = ({ error }) => {
  const { message, serverText } = splitServerText(error);
  return (
    <>
      <LoginDialogError>{message}</LoginDialogError>
      {serverText && <ServerText text={serverText} />}
    </>
  );
};

const NOTHING_CHANGED = 'Der Schlüssel bleibt auf dem Server, am Host ändert sich nichts.';

const CheckStep: React.FC<{ check: LoginCheck }> = ({ check }) => {
  const { message, serverText } = splitServerText(check.state === 'failed' ? check.message : '');
  switch (check.state) {
    case 'works':
      return <Step state="good" title="Die Anmeldung mit diesem Schlüssel klappt." />;
    case 'needsPassword':
      return <Step state="good" title="Der Schlüssel passt, der Server will aber zusätzlich das Passwort." />;
    case 'rejected':
      return (
        <Step state="bad" title="Der Server lässt dich mit diesem Schlüssel nicht hinein.">
          <Detail>
            Oft dürfen auf dem Server auch andere in dein Home-Verzeichnis oder in ~/.ssh schreiben, dann beachtet er die Schlüssel
            darin nicht. Dort hilft <code className="font-mono text-zinc-300">chmod go-w ~ ~/.ssh ~/.ssh/authorized_keys</code>. Oder er
            erlaubt die Anmeldung mit Schlüssel gar nicht.
          </Detail>
          <Detail>{NOTHING_CHANGED}</Detail>
          {check.serverText && <ServerText text={check.serverText} />}
        </Step>
      );
    case 'failed':
      return (
        <Step state="bad" title="Die Anmeldung mit dem Schlüssel ließ sich nicht testen.">
          <Detail>{message}</Detail>
          {serverText && <ServerText text={serverText} />}
          <Detail>{NOTHING_CHANGED}</Detail>
        </Step>
      );
    case 'cancelled':
      return <Step state="bad" title="Du hast den Test der Anmeldung abgebrochen."><Detail>{NOTHING_CHANGED}</Detail></Step>;
  }
};

/** Puts a public key on a server, tries it out and offers to use it for the host from now on. */
export const DeployKeyModal: React.FC<DeployKeyModalProps> = ({ sshKey, hosts, logins, withCredentials, onSaveHost, onClose, onLateResult }) => {
  const titleId = useId();
  const wrapperRef = useModalFocus(true);
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string>();
  const [progress, setProgress] = useState<Progress>({ step: 'choose' });
  const [saving, setSaving] = useState<'idle' | 'running' | 'saved' | 'failed'>('idle');
  const [savesPassphrase, setSavesPassphrase] = useState(true);
  /** Aborted when the dialog is closed. */
  const [controller] = useState(() => new AbortController());
  const [runId] = useState(() => `key_${crypto.randomUUID()}`);
  const isBusyRef = useRef(false);
  const { signal } = controller;

  const shown = useMemo(() => filterHosts(hosts, 'all', query), [hosts, query]);
  const { step } = progress;
  // What the search has hidden is not chosen, or Return would take a host that nobody sees. The host may have been saved meanwhile.
  const host = (step === 'choose' ? shown : hosts).find(({ id }) => id === selectedId);

  // The control with the focus may be gone with the last step, and with it Escape.
  useEffect(() => {
    if (document.activeElement === document.body) wrapperRef.current?.focus();
  }, [step, saving, wrapperRef]);

  const close = () => {
    controller.abort();
    // A login that is under way must not ask for a code any more. A key that is just being added gets there.
    window.electronAPI?.cancelHostCommand(runId);
    onClose();
  };

  const test = async (account: SSHHost, wasThere: boolean) => {
    const api = window.electronAPI;
    if (!api) return;
    setProgress({ step: 'testing', account, wasThere });
    // After a typed password the account has no login any more, but the saved host still has.
    const loginId = hosts.find(({ id }) => id === account.id)?.loginId;
    const result = await testKeyLogin({ ...account, loginId }, sshKey.path, { withCredentials, testLogin: (current) => api.testLogin(current, runId), signal });
    if (!signal.aborted) setProgress({ step: 'done', account, wasThere, ...result });
  };

  const deploy = async (target: SSHHost, publicKey: string) => {
    const api = window.electronAPI;
    if (!api) return;
    setProgress({ step: 'deploying' });
    let account = target;
    let result: 'added' | 'present' | null;
    try {
      result = await withCredentials(target, async (current) => {
        if (signal.aborted) return null;
        account = current;
        return api.deployKey(current, publicKey, runId);
      }, signal);
    } catch (error) {
      const message = messageOf(error);
      if (signal.aborted) onLateResult(`Der Schlüssel „${sshKey.name}“ konnte nicht auf „${hostName(target)}“ eingetragen werden: ${message}`, true);
      else setProgress({ step: 'choose', error: message });
      return;
    }
    if (signal.aborted) {
      const place = `Der Schlüssel „${sshKey.name}“ ist`;
      if (result) onLateResult(`${place} auf „${hostName(target)}“ eingetragen. Die Anmeldung damit wurde nicht getestet.`, false);
      else onLateResult(`${place} nicht auf „${hostName(target)}“ eingetragen, du hast vorher abgebrochen.`, true);
    } else if (result) {
      await test(account, result === 'present');
    } else {
      setProgress({ step: 'choose' });
    }
  };

  /** Neither a double click nor a held Return starts anything twice. */
  const once = async (action: () => Promise<void>) => {
    if (isBusyRef.current) return;
    isBusyRef.current = true;
    try {
      await action();
    } finally {
      isBusyRef.current = false;
    }
  };

  const isUsable = step === 'done' && (progress.check.state === 'works' || progress.check.state === 'needsPassword');
  const isOffered = isUsable && host !== undefined && !usesKey(host, sshKey.path);
  /** The host leaves it, because only its own server has got the key. */
  const formerLogin = host && findLogin(logins, host);

  const typedPassphrase = step === 'done' ? progress.passphrase : undefined;
  /** The question for it could not offer to save it, because the host still has another key or a login. */
  const isPassphraseNew = isOffered && !!typedPassphrase && keyTestHost(host, sshKey.path).id !== host.id &&
    hostWithKey(host, sshKey.path, typedPassphrase).passphrase !== typedPassphrase;

  const saveHost = async () => {
    if (step !== 'done' || !host) return;
    setSaving('running');
    const updated = hostWithKey(host, sshKey.path, typedPassphrase);
    const isSaved = await onSaveHost(isPassphraseNew && savesPassphrase ? { ...updated, passphrase: typedPassphrase } : updated);
    if (!signal.aborted) setSaving(isSaved ? 'saved' : 'failed');
  };

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const { publicKey } = sshKey;
    if (step === 'choose' && host && publicKey) void once(() => deploy(host, publicKey));
    else if (isOffered) void once(saveHost);
    else if (step === 'done' && !isUsable) void once(() => test(progress.account, progress.wasThere));
  };

  const submitLabel = step === 'choose'
    ? 'Auf Server bringen'
    : isOffered
      ? (saving === 'running' ? 'Wird gespeichert …' : 'Host künftig mit diesem Schlüssel anmelden')
      : step === 'done' && !isUsable ? 'Noch einmal testen' : undefined;

  return createPortal(
    <div
      ref={wrapperRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      tabIndex={-1}
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 outline-none"
      onKeyDown={(event) => handleModalKeys(event, close)}
    >
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-lg max-h-full flex flex-col bg-zinc-900 border border-zinc-700 rounded-2xl shadow-2xl overflow-hidden"
      >
        <div className="shrink-0 px-5 py-4 border-b border-zinc-800 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h3 id={titleId} className="font-semibold text-sm text-zinc-100 flex items-center gap-2">
              <Upload className="w-4 h-4 shrink-0 text-blue-400" />
              <span className="truncate">Schlüssel auf einen Server bringen</span>
            </h3>
            <p className="mt-0.5 text-xs font-mono text-zinc-400 truncate" title={sshKey.path}>{sshKey.name}</p>
          </div>
          <button
            type="button"
            aria-label="Schließen"
            onClick={close}
            className="shrink-0 p-1 hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 rounded-md"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="min-h-0 overflow-y-auto p-5 space-y-3">
          {step === 'choose' ? (
            <>
              <p className="text-xs text-zinc-400 leading-relaxed">
                Wayterm trägt den öffentlichen Schlüssel auf dem Server in ~/.ssh/authorized_keys ein. Der private Schlüssel bleibt auf{' '}
                {SYSTEM_WORDS.thisComputer}.
              </p>
              {progress.error && <Failure error={progress.error} />}
              <HostChoice
                hosts={hosts}
                shown={shown}
                query={query}
                onQueryChange={setQuery}
                selectedId={selectedId}
                onSelect={setSelectedId}
                keyPath={sshKey.path}
              />
            </>
          ) : (
            <>
              {host && (
                <div className="px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-zinc-200">
                  <HostName host={host} />
                  <p className="font-mono text-[11px] text-zinc-500 truncate">{addressOf(host)}</p>
                </div>
              )}
              <div role="status">
                <ul className="space-y-3">
                  {step === 'deploying' ? (
                    <Step state="running" title="Der Schlüssel wird eingetragen …" />
                  ) : (
                    <Step state="good" title={progress.wasThere ? 'Der Schlüssel war schon eingetragen.' : 'Der Schlüssel ist eingetragen.'} />
                  )}
                  {step === 'testing' && <Step state="running" title="Die Anmeldung mit dem Schlüssel wird getestet …" />}
                  {step === 'done' && <CheckStep check={progress.check} />}
                  {saving === 'saved' && <Step state="good" title="Der Host meldet sich künftig mit diesem Schlüssel an." />}
                  {isUsable && host && !isOffered && saving === 'idle' && (
                    <Step state="good" title="Der Host meldet sich schon mit diesem Schlüssel an." />
                  )}
                </ul>
              </div>
              {isOffered && (formerLogin || host?.password) && (
                <p className="flex items-start gap-2 text-xs text-zinc-400 leading-relaxed">
                  <Info className="w-4 h-4 shrink-0 text-blue-400" />
                  <span>
                    {formerLogin && `Der Host verlässt dafür die Zugangsdaten „${formerLogin.name}“, andere Hosts behalten sie. `}
                    {host?.password && 'Das gespeicherte Passwort bleibt bei ihm erhalten, zum Beispiel für „Passwort senden“.'}
                  </span>
                </p>
              )}
              {isPassphraseNew && (
                <label className="flex items-center gap-2 text-xs text-zinc-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={savesPassphrase}
                    onChange={(event) => setSavesPassphrase(event.target.checked)}
                    className="accent-blue-500"
                  />
                  Passphrase des Schlüssels im Host speichern
                </label>
              )}
              {isOffered && saving === 'failed' && (
                <LoginDialogError>Der Host konnte nicht gespeichert werden. Versuche es noch einmal.</LoginDialogError>
              )}
            </>
          )}
        </div>

        <div className="shrink-0 px-5 py-3 border-t border-zinc-800 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={close}
            className="px-3 py-1.5 text-xs text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 rounded-lg transition-colors"
          >
            {step === 'choose' ? 'Abbrechen' : 'Schließen'}
          </button>
          {submitLabel && (
            <button
              type="submit"
              disabled={step === 'choose' && !host}
              className="px-4 py-1.5 text-xs font-medium bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white rounded-lg transition-colors"
            >
              {submitLabel}
            </button>
          )}
        </div>
      </form>
    </div>,
    document.body
  );
};
