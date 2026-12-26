import React, { useRef, useState } from 'react';
import { Braces, ChevronDown } from 'lucide-react';
import { useAnchoredMenu } from '../../hooks/useAnchoredMenu';
import type { CommandSnippet } from '../../types';
import { extractSnippetVariables, loadSnippets, type SnippetVariable } from '../../utils/snippets';
import { HostListMenu } from '../hosts/HostListMenu';
import { SnippetVariablesModal } from '../SnippetVariablesModal';

interface SnippetPickerProps {
  /** The command of a snippet, with its placeholders filled in. */
  onPick: (command: string) => void;
}

/** Button with a menu of the saved snippets. */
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
        Schnellbefehl
        <ChevronDown className="w-3 h-3" />
      </button>
      {menuAnchor && (
        <HostListMenu menuRef={menuRef} position={menuPosition} label="Schnellbefehl einfügen" onClose={closeMenu}>
          {snippets.length === 0 && (
            <button type="button" role="menuitem" onClick={closeMenu} className="w-full px-3 py-2 text-left text-zinc-400">
              Keine Schnellbefehle gespeichert.
            </button>
          )}
          {snippets.map((snippet) => (
            <button
              key={snippet.id}
              type="button"
              role="menuitem"
              onClick={() => pick(snippet)}
              className="block w-full px-3 py-1.5 text-left hover:bg-zinc-800"
            >
              <span className="block truncate text-zinc-100">{snippet.title}</span>
              <span className="block truncate font-mono text-[11px] text-zinc-400">{snippet.command}</span>
            </button>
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
