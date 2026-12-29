import React, { useEffect, useState } from 'react';
import { AlertTriangle, IdCard } from 'lucide-react';
import type { AssignmentLoss, SavedLogin, SSHHost, SSHKeyFile } from '../../types';
import { countHosts } from '../../utils/backup';
import { hostName } from '../../utils/hostGroups';
import { describeLogin, findLogin, keyName } from '../../utils/logins';
import { HostDialog } from './HostDialog';

interface AssignLoginDialogProps {
  hosts: SSHHost[];
  /** Sorted. */
  logins: SavedLogin[];
  keys: SSHKeyFile[];
  /** Why the logins could not be read. Then there seem to be none. */
  problem: string | null;
  /** Without a login the hosts keep a copy of what they have as data of their own. */
  onAssign: (login: SavedLogin | undefined) => Promise<boolean>;
  /** Opens the dialog that manages them. */
  onOpenLogins: () => void;
  onClose: () => void;
}

/** Stands for data of their own. No login has an empty id. */
const OWN = '';

/** Hosts of `losses`, each with what `detailOf` says about it. */
const HostNames: React.FC<{ hosts: readonly SSHHost[]; losses: readonly AssignmentLoss[]; detailOf?: (loss: AssignmentLoss) => string | undefined }> = ({
  hosts, losses, detailOf,
}) => (
  <span className="block max-h-16 overflow-y-auto text-zinc-400">
    {losses.map((loss) => {
      const host = hosts.find(({ id }) => id === loss.hostId);
      const detail = detailOf?.(loss);
      return `${host ? hostName(host) : loss.hostId}${detail ? ` (${detail})` : ''}`;
    }).join(', ')}
  </span>
);

/** Gives several hosts the same login. Says before what they would lose. */
export const AssignLoginDialog: React.FC<AssignLoginDialogProps> = ({ hosts, logins, keys, problem: loginsProblem, onAssign, onOpenLogins, onClose }) => {
  const [first] = hosts;
  const former = hosts.map((host) => findLogin(logins, host)?.id ?? OWN);
  const common = former.every((id) => id === former[0]) ? former[0] : undefined;
  const [chosenId, setChosenId] = useState<string | undefined>(common);
  /** Where the arrow keys start. Data of their own cannot be chosen if they have nothing else. */
  const [focusedId] = useState(common || logins[0]?.id);
  /** Null as long as they are not known. */
  const [losses, setLosses] = useState<AssignmentLoss[] | null>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const isChange = chosenId !== undefined && chosenId !== common;

  const choose = (id: string) => {
    setChosenId(id);
    setProblem(null);
    setLosses(id === OWN || id === common ? [] : null);
  };

  useEffect(() => {
    if (losses !== null || !chosenId || !window.electronAPI) return;
    let isCurrent = true;
    window.electronAPI.getAssignmentLosses(chosenId, hosts.map(({ id }) => id)).then(
      (found) => isCurrent && setLosses(found),
      (reason: unknown) => isCurrent && setProblem(reason instanceof Error ? reason.message : String(reason)),
    );
    return () => {
      isCurrent = false;
    };
  }, [losses, chosenId, hosts]);

  if (logins.length === 0) {
    return (
      <HostDialog
        icon={IdCard}
        title="Zugangsdaten zuweisen"
        submitLabel={loginsProblem ? 'Zugangsdaten öffnen …' : 'Zugangsdaten anlegen …'}
        isQuestion
        onSubmit={() => {
          // First, so that the focus goes back to where it was, and from there into the next dialog.
          onClose();
          onOpenLogins();
          return Promise.resolve(true);
        }}
        onClose={onClose}
      >
        <p>
          {loginsProblem ?? 'Du hast noch keine Zugangsdaten gespeichert. Leg zuerst einen Benutzer mit Passwort oder Key an, den mehrere Hosts benutzen sollen.'}
        </p>
      </HostDialog>
    );
  }

  const losingSecret = losses?.filter(({ losesSecret }) => losesSecret) ?? [];
  const losingKey = losses?.filter(({ keyPath }) => keyPath !== undefined) ?? [];
  const gettingUser = losses?.filter(({ username }) => username !== undefined) ?? [];
  const chosen = findLogin(logins, { loginId: chosenId });
  const option = (id: string, label: string, detail: React.ReactNode) => (
    <label
      key={id}
      className={`flex items-start gap-2.5 rounded-lg border px-3 py-2 cursor-pointer transition-colors ${
        chosenId === id ? 'border-blue-500 bg-blue-500/10' : 'border-zinc-800 bg-zinc-950/60 hover:border-zinc-700'
      }`}
    >
      <input
        type="radio"
        name="assigned-login"
        checked={chosenId === id}
        data-initial-focus={id === focusedId ? '' : undefined}
        onChange={() => choose(id)}
        className="mt-0.5 accent-blue-500"
      />
      <span className="min-w-0">
        <span className="block truncate font-medium text-zinc-100">{label}</span>
        <span className="block truncate text-[11px] text-zinc-400">{detail}</span>
      </span>
    </label>
  );
  return (
    <HostDialog
      icon={IdCard}
      title={hosts.length === 1 ? `Zugangsdaten von „${hostName(first)}“` : `Zugangsdaten für ${hosts.length} Hosts`}
      submitLabel="Zuweisen"
      isSubmitDisabled={!isChange || losses === null}
      isDangerous={losingSecret.length > 0}
      onSubmit={() => onAssign(chosen)}
      onClose={onClose}
    >
      <div role="radiogroup" aria-label="Zugangsdaten" className="space-y-1.5 max-h-64 overflow-y-auto">
        {logins.map((login) => option(login.id, login.name, (
          <><span className="font-mono">{login.username}</span> · {describeLogin(login, keys)}</>
        )))}
        {/* Whoever has only data of their own has nothing to choose here. */}
        {common !== OWN && option(OWN, 'Eigene Daten', 'Benutzer und Passwort oder Key bleiben als Kopie im Host')}
      </div>
      {/* What gets lost comes first: with many hosts the rest may be out of sight. */}
      <div role="status" className="space-y-2">
        {losingSecret.length > 0 && (
          <div className="flex items-start gap-2 text-amber-300">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <p className="min-w-0">
              {losingSecret.length === 1 ? 'Ein Host hat' : `${losingSecret.length} Hosts haben`} ein anderes Passwort oder eine andere Passphrase
              gespeichert. Das wird gelöscht:
              <HostNames hosts={hosts} losses={losingSecret} />
            </p>
          </div>
        )}
        {losingKey.length > 0 && (
          <p>
            {losingKey.length === 1 ? 'Ein Host meldet' : `${losingKey.length} Hosts melden`} sich danach nicht mehr mit dem eigenen Key an:
            <HostNames hosts={hosts} losses={losingKey} detailOf={({ keyPath }) => keyName(keyPath, keys)} />
          </p>
        )}
        {gettingUser.length > 0 && (
          <p>
            Bei {gettingUser.length === 1 ? 'einem Host' : countHosts(gettingUser.length)} ändert sich der Benutzer, danach gilt „{chosen?.username}“:
            <HostNames hosts={hosts} losses={gettingUser} detailOf={({ username }) => username} />
          </p>
        )}
      </div>
      {problem && <p role="alert" className="text-red-400">{problem}</p>}
    </HostDialog>
  );
};
