import React, { useRef, useState } from 'react';
import { Braces, ChevronDown } from 'lucide-react';
import { useAnchoredMenu } from '../../hooks/useAnchoredMenu';
import type { CommandSnippet } from '../../types';
import { COMMAND_PRESETS } from '../../utils/commandPresets';
import { extractSnippetVariables, loadSnippets, type SnippetVariable } from '../../utils/snippets';
import { HostListMenu } from '../hosts/HostListMenu';
import { SnippetVariablesModal } from '../SnippetVariablesModal';

interface SnippetPickerProps {
  /** The command of a snippet, with its placeholders filled in. */
  onPick: (command: string) => void;
}

const Heading: React.FC<{ children: string }> = ({ children }) => (
  <div role="presentation" className="px-3 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wide text-zinc-500">{children}</div>
);

const Item: React.FC<{ title: string; command: string; onClick: () => void }> = ({ title, command, onClick }) => (
  <button type="button" role="menuitem" onClick={onClick} title={command} className="block w-full px-3 py-1.5 text-left hover:bg-zinc-800">
    <span className="block truncate text-zinc-100">{title}</span>
    <span className="block truncate font-mono text-[11px] text-zinc-400">{command}</span>
  </button>
);

/** Button with a menu of ready-made commands and the saved snippets. */
export const SnippetPicker: React.FC<SnippetPickerProps> = ({ onPick }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const { menuAnchor, setMenuAnchor, menuRef, menuPosition } = useAnchoredMenu(containerRef);
  const [snippets, setSnippets] = useState<CommandSnippet[]>([]);
  const [asking, setAsking] = useState<{ snippet: CommandSnippet; variables: SnippetVariable[] } | null>(null);

  const closeMenu = () => {
    setMenuAnchor(null);
    buttonRef.current?.focus();
  };

  const pick = (snippet: CommandSnippet) => {
    closeMenu();
    const variables = extractSnippetVariables(snippet.command);
    // Here nothing runs yet, whatever the snippet does in a terminal.
    if (variables.length > 0) setAsking({ snippet: { ...snippet, sendEnter: false }, variables });
    else onPick(snippet.command);
  };

  return (
    <div ref={containerRef} className="shrink-0">
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={menuAnchor !== null}
        onClick={(e) => {
          // The list belongs to the terminal and may have changed there.
          setSnippets(loadSnippets());
          setMenuAnchor(menuAnchor ? null : e.currentTarget);
        }}
        className="flex items-center gap-1.5 px-2 py-1 rounded-lg border border-zinc-700 text-xs text-zinc-300 hover:bg-zinc-800 transition-colors"
      >
        <Braces className="w-3.5 h-3.5" />
        Fertige Befehle
        <ChevronDown className="w-3 h-3" />
      </button>
      {menuAnchor && (
        <HostListMenu menuRef={menuRef} position={menuPosition} label="Befehl einfügen" onClose={closeMenu}>
          <Heading>Fertige Befehle</Heading>
          {COMMAND_PRESETS.map((preset) => (
            <Item
              key={preset.id}
              {...preset}
              onClick={() => {
                closeMenu();
                onPick(preset.command);
              }}
            />
          ))}
          <Heading>Schnellbefehle</Heading>
          {snippets.length === 0 && (
            <button type="button" role="menuitem" onClick={closeMenu} className="w-full px-3 py-2 text-left text-zinc-400">
              Keine Schnellbefehle gespeichert.
            </button>
          )}
          {snippets.map((snippet) => (
            <Item key={snippet.id} title={snippet.title} command={snippet.command} onClick={() => pick(snippet)} />
          ))}
        </HostListMenu>
      )}
      {asking && (
        <SnippetVariablesModal
          snippet={asking.snippet}
          variables={asking.variables}
          onSubmit={(command) => {
            setAsking(null);
            onPick(command);
          }}
          onCancel={() => {
            setAsking(null);
            buttonRef.current?.focus();
          }}
        />
      )}
    </div>
  );
};
