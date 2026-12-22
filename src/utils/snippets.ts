import { CommandSnippet } from '../types';

const SNIPPETS_STORAGE_KEY = 'putty_plus_snippets';

export const DEFAULT_SNIPPETS: CommandSnippet[] = [
  {
    id: 'snip_df',
    title: 'Festplattenbelegung (df -h)',
    command: 'df -h',
    category: 'System',
    sendEnter: true,
  },
  {
    id: 'snip_ss',
    title: 'Offene Ports (ss -tulpn)',
    command: 'ss -tulpn',
    category: 'Netzwerk',
    sendEnter: true,
  },
  {
    id: 'snip_docker_ps',
    title: 'Laufende Container (docker ps)',
    command: 'docker ps --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"',
    category: 'Docker',
    sendEnter: true,
  },
  {
    id: 'snip_journalctl',
    title: 'System-Logs live (journalctl -f)',
    command: 'journalctl -n 50 -f',
    category: 'Logs',
    sendEnter: true,
  },
  {
    id: 'snip_systemctl_failed',
    title: 'Fehlgeschlagene Dienste',
    command: 'systemctl --failed',
    category: 'System',
    sendEnter: true,
  },
];

export function loadSnippets(): CommandSnippet[] {
  try {
    const raw = localStorage.getItem(SNIPPETS_STORAGE_KEY);
    if (!raw) return [...DEFAULT_SNIPPETS];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...DEFAULT_SNIPPETS];
    return parsed.filter(
      (item): item is CommandSnippet =>
        Boolean(item && typeof item.id === 'string' && typeof item.title === 'string' && typeof item.command === 'string')
    );
  } catch {
    return [...DEFAULT_SNIPPETS];
  }
}

export function saveSnippets(snippets: CommandSnippet[]): void {
  try {
    localStorage.setItem(SNIPPETS_STORAGE_KEY, JSON.stringify(snippets));
  } catch {
    // Ignore storage quota errors
  }
}

export interface SnippetVariable {
  name: string;
  defaultValue: string;
}

// {{name}} or {{name:default}}; anything else (e.g. docker's {{.Names}}) stays literal.
const PLACEHOLDER_PATTERN = /\{\{\s*([A-Za-z_][A-Za-z0-9_-]*)\s*(?::([^{}]*))?\}\}/g;

export function extractSnippetVariables(command: string): SnippetVariable[] {
  const variables = new Map<string, { defaultValue: string; hasDefault: boolean }>();
  for (const match of command.matchAll(PLACEHOLDER_PATTERN)) {
    const name = match[1];
    const hasDefault = match[2] !== undefined;
    const defaultValue = hasDefault ? match[2].trim() : '';
    const existing = variables.get(name);
    if (!existing) {
      variables.set(name, { defaultValue, hasDefault });
    } else if (!existing.hasDefault && hasDefault) {
      // The first occurrence that specifies a default wins.
      variables.set(name, { defaultValue, hasDefault });
    }
  }
  return Array.from(variables, ([name, { defaultValue }]) => ({ name, defaultValue }));
}

export function fillSnippetTemplate(command: string, values: Record<string, string>): string {
  const defaults = new Map(extractSnippetVariables(command).map((v) => [v.name, v.defaultValue]));
  return command.replace(PLACEHOLDER_PATTERN, (_match, name: string) => {
    const value = Object.prototype.hasOwnProperty.call(values, name) ? values[name] : undefined;
    return typeof value === 'string' ? value : defaults.get(name) ?? '';
  });
}

/**
 * Escapes a local file path for safe insertion into POSIX shells (zsh/bash).
 */
export function quoteShellPath(filePath: string): string {
  if (/^[a-zA-Z0-9_./-]+$/.test(filePath)) {
    return filePath;
  }
  if (/\p{Cc}/u.test(filePath)) {
    // Typed as they are, control characters act as key presses: ⌃C leaves the quotes, Return runs the rest.
    const escaped = filePath
      .replace(/[\\']/g, '\\$&')
      .replace(/\p{Cc}/gu, (char) =>
        Array.from(new TextEncoder().encode(char), (byte) => `\\${byte.toString(8).padStart(3, '0')}`).join('')
      );
    return `$'${escaped}'`;
  }
  return `'${filePath.replace(/'/g, `'\\''`)}'`;
}
