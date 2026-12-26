import React, { useId, useState } from 'react';
import { Layers, Pencil, Replace, Trash2 } from 'lucide-react';
import { findNameProblem, MAX_WORKSPACE_NAME_LENGTH, normalizeWorkspaceName, type SavedWorkspace } from '../../utils/savedWorkspaces';
import { HostDialog } from '../hosts/HostDialog';
import type { SavedWorkspaceRequest } from './SavedWorkspacesMenu';

const countTabs = (count: number): string => (count === 1 ? '1 Tab' : `${count} Tabs`);
const describeOpenTabs = (count: number): string => (count === 1 ? 'den offenen Tab' : `die ${count} offenen Tabs und ihre Aufteilung`);

interface SavedWorkspaceDialogProps {
  request: SavedWorkspaceRequest;
  workspaces: SavedWorkspace[];
  openTabCount: number;
  /** `name` is only there for saving and renaming. False if nothing was saved. */
  onConfirm: (request: SavedWorkspaceRequest, name: string) => boolean;
  onClose: () => void;
}

/** Asks for the name of a tab group, or whether it may be replaced or deleted. */
export const SavedWorkspaceDialog: React.FC<SavedWorkspaceDialogProps> = ({ request, workspaces, openTabCount, onConfirm, onClose }) => {
  const fieldId = useId();
  const [name, setName] = useState(request.action === 'rename' ? request.workspace.name : '');
  const common = { onSubmit: () => Promise.resolve(onConfirm(request, normalizeWorkspaceName(name))), onClose };

  // The titles do without the name: they are cut off if there is no room, and with a long one nobody could read the question.
  if (request.action === 'delete') {
    return (
      <HostDialog {...common} icon={Trash2} title="Tab-Gruppe löschen?" submitLabel="Löschen" isDangerous>
        <p>„{request.workspace.name}“ wird gelöscht. Offene Tabs und gespeicherte Hosts bleiben erhalten.</p>
      </HostDialog>
    );
  }

  if (request.action === 'replace') {
    return (
      <HostDialog
        {...common}
        icon={Replace}
        title="Tab-Gruppe ersetzen?"
        submitLabel="Ersetzen"
        isSubmitDisabled={openTabCount === 0}
        isDangerous
      >
        <p>
          „{request.workspace.name}“ enthält bisher {countTabs(request.workspace.tabs.length)}. Danach enthält die Gruppe{' '}
          {describeOpenTabs(openTabCount)}.
        </p>
      </HostDialog>
    );
  }

  const isRename = request.action === 'rename';
  const problem = findNameProblem(name, workspaces, isRename ? request.workspace.id : undefined);
  return (
    <HostDialog
      {...common}
      icon={isRename ? Pencil : Layers}
      title={isRename ? 'Tab-Gruppe umbenennen' : 'Offene Tabs als Tab-Gruppe speichern'}
      submitLabel={isRename ? 'Umbenennen' : 'Speichern'}
      isSubmitDisabled={problem !== null || (!isRename && openTabCount === 0)}
    >
      {!isRename && (
        <p>
          Die Gruppe merkt sich {describeOpenTabs(openTabCount)}. Passwörter und Inhalte der Terminals gehören nicht dazu.
        </p>
      )}
      <div>
        <label htmlFor={fieldId} className="block text-xs font-medium text-zinc-400 mb-1">
          Name der Tab-Gruppe
        </label>
        <input
          id={fieldId}
          type="text"
          data-initial-focus="select"
          maxLength={MAX_WORKSPACE_NAME_LENGTH}
          spellCheck={false}
          autoComplete="off"
          placeholder="z. B. Morgenrunde"
          value={name}
          onChange={(event) => setName(event.target.value)}
          className="w-full bg-zinc-950 border border-zinc-700 rounded-lg px-3 py-2 text-xs text-zinc-100 focus:outline-none focus:border-blue-500"
        />
        <p role="status" className={name && problem ? 'mt-2 text-xs text-amber-400' : ''}>{name && problem}</p>
      </div>
    </HostDialog>
  );
};
