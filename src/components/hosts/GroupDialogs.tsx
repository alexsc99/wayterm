import React, { useId, useState } from 'react';
import { FolderPlus, FolderX, Pencil, Terminal } from 'lucide-react';
import type { SSHHost } from '../../types';
import { cleanGroupName, findGroup, MAX_GROUP_LENGTH } from '../../utils/hostEdit';
import { hostName } from '../../utils/hostGroups';
import { HostDialog } from './HostDialog';
import { ProductionBadge } from './ProductionBadge';

const countHosts = (count: number): string => (count === 1 ? '1 Host' : `${count} Hosts`);

interface GroupNameFieldProps {
  value: string;
  onChange: (value: string) => void;
  /** What happens if there is a folder with this name. */
  note?: string;
}

const GroupNameField: React.FC<GroupNameFieldProps> = ({ value, onChange, note }) => {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="block text-xs font-medium text-zinc-400 mb-1">
        Name des Ordners
      </label>
      <input
        id={id}
        type="text"
        data-initial-focus="select"
        maxLength={MAX_GROUP_LENGTH}
        spellCheck={false}
        autoComplete="off"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="w-full bg-zinc-950 border border-zinc-700 rounded-lg px-3 py-2 text-xs text-zinc-100 focus:outline-none focus:border-blue-500"
      />
      <p role="status" className={note ? 'mt-2 text-xs text-amber-300' : ''}>{note}</p>
    </div>
  );
};

interface RenameGroupDialogProps {
  name: string;
  /** Number of hosts in each folder. */
  groupSizes: ReadonlyMap<string, number>;
  onRename: (name: string) => Promise<boolean>;
  onClose: () => void;
}

export const RenameGroupDialog: React.FC<RenameGroupDialogProps> = ({ name, groupSizes, onRename, onClose }) => {
  const [typed, setTyped] = useState(name);
  const newName = cleanGroupName(typed);
  const existing = findGroup(newName, [...groupSizes.keys()].filter((group) => group !== name));
  return (
    <HostDialog
      icon={Pencil}
      title={`Ordner „${name}“ umbenennen`}
      submitLabel={existing ? 'Zusammenlegen' : 'Umbenennen'}
      isSubmitDisabled={!newName || newName === name}
      onSubmit={() => onRename(existing ?? newName)}
      onClose={onClose}
    >
      <GroupNameField
        value={typed}
        onChange={setTyped}
        note={existing && `Den Ordner „${existing}“ gibt es schon (${countHosts(groupSizes.get(existing) ?? 0)}). Beide werden zu einem zusammengelegt.`}
      />
    </HostDialog>
  );
};

interface NewGroupDialogProps {
  /** Come into the new folder. Without any it stays empty. */
  hosts: SSHHost[];
  groups: string[];
  onCreate: (group: string) => Promise<boolean>;
  onClose: () => void;
}

export const NewGroupDialog: React.FC<NewGroupDialogProps> = ({ hosts, groups, onCreate, onClose }) => {
  const [typed, setTyped] = useState('');
  const existing = findGroup(typed, groups);
  const isEmpty = hosts.length === 0;
  const isOne = hosts.length === 1;
  const note = existing && `Den Ordner „${existing}“ gibt es schon.${isEmpty ? '' : isOne ? ' Der Host kommt dazu.' : ' Die Hosts kommen dazu.'}`;
  return (
    <HostDialog
      icon={FolderPlus}
      title="Neuer Ordner"
      submitLabel={existing && !isEmpty ? 'Verschieben' : 'Anlegen'}
      isSubmitDisabled={!cleanGroupName(typed) || (isEmpty && existing !== undefined)}
      onSubmit={() => onCreate(existing ?? cleanGroupName(typed))}
      onClose={onClose}
    >
      {!isEmpty && <p>{isOne ? `„${hostName(hosts[0])}“ kommt` : `${hosts.length} Hosts kommen`} in diesen Ordner.</p>}
      <GroupNameField value={typed} onChange={setTyped} note={note} />
    </HostDialog>
  );
};

interface DissolveGroupDialogProps {
  name: string;
  hostCount: number;
  onDissolve: () => Promise<boolean>;
  onClose: () => void;
}

const whatStays = (hostCount: number): string => {
  if (hostCount === 0) return 'Der Ordner ist leer.';
  return hostCount === 1
    ? 'Der Host darin bleibt erhalten und gehört danach zu keinem Ordner.'
    : `Die ${hostCount} Hosts darin bleiben erhalten und gehören danach zu keinem Ordner.`;
};

export const DissolveGroupDialog: React.FC<DissolveGroupDialogProps> = ({ name, hostCount, onDissolve, onClose }) => (
  <HostDialog icon={FolderX} title={`Ordner „${name}“ löschen`} submitLabel="Ordner löschen" isQuestion onSubmit={onDissolve} onClose={onClose}>
    <p>{whatStays(hostCount)}</p>
  </HostDialog>
);

interface OpenHostsDialogProps {
  hosts: SSHHost[];
  onOpen: () => void;
  onClose: () => void;
}

/** Asked before many terminals open at once. */
export const OpenHostsDialog: React.FC<OpenHostsDialogProps> = ({ hosts, onOpen, onClose }) => (
  <HostDialog
    icon={Terminal}
    title={`${hosts.length} Terminals öffnen?`}
    submitLabel={`${hosts.length} Terminals öffnen`}
    isQuestion
    onSubmit={() => {
      onOpen();
      return Promise.resolve(true);
    }}
    onClose={onClose}
  >
    <p>Wayterm verbindet sich mit allen diesen Hosts gleichzeitig:</p>
    <ul className="max-h-48 overflow-y-auto rounded-lg bg-zinc-950 border border-zinc-800 px-3 py-2 space-y-1">
      {hosts.map((host) => (
        <li key={host.id} className="flex items-center gap-2 min-w-0">
          <span className="truncate" title={hostName(host)}>{hostName(host)}</span>
          {host.isProduction && <ProductionBadge />}
        </li>
      ))}
    </ul>
  </HostDialog>
);
