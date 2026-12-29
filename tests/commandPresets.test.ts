import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { COMMAND_PRESETS } from '../src/utils/commandPresets';
import { extractSnippetVariables } from '../src/utils/snippets';

/** Runs a preset with only these programs besides `sh`. */
function run(id: string, programs: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayterm-presets-'));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, script] of Object.entries(programs)) fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  fs.symlinkSync('/bin/sh', path.join(dir, 'sh'));
  const { command } = COMMAND_PRESETS.find((preset) => preset.id === id)!;
  // Throws if the exit status is not 0.
  return execFileSync('/bin/sh', ['-c', command], { env: { PATH: dir }, encoding: 'utf8' });
}

describe('COMMAND_PRESETS', () => {
  it.each(COMMAND_PRESETS)('is a complete command: $title', ({ command }) => {
    execFileSync('/bin/sh', ['-n', '-c', command]);
    expect(extractSnippetVariables(command)).toEqual([]);
  });

  it('has each of them once', () => {
    expect(new Set(COMMAND_PRESETS.map(({ id }) => id)).size).toBe(COMMAND_PRESETS.length);
  });

  it('finds the updates of every package manager', () => {
    expect(run('preset_updates', { apt: 'echo "apt $*"' })).toBe('apt list --upgradable\n');
    // dnf reports updates with this status, and pacman that there are none.
    expect(run('preset_updates', { dnf: 'echo "dnf $*"; exit 100' })).toBe('dnf -q check-update\n');
    expect(run('preset_updates', { pacman: 'exit 1' })).toBe('');
    expect(run('preset_updates', { apk: 'echo "apk $*"' })).toBe('apk version -l <\n');
    expect(run('preset_updates', {})).toBe('Keine bekannte Paketverwaltung gefunden.\n');
  });

  it('only says that no restart is needed where that can be known', () => {
    expect(run('preset_reboot', { apt: '' })).toBe('Kein Neustart nötig\n');
    expect(run('preset_reboot', { 'needs-restarting': 'echo "Reboot is required"; exit 1' })).toBe('Reboot is required\n');
    expect(run('preset_reboot', {})).toBe('Dieses System gibt dazu keine Auskunft.\n');
  });
});
