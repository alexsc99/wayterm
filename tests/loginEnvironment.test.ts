import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { forgetLoginEnvironment, loginEnvironment } from '../electron/services/loginEnvironment';

let home: string;
/** /bin/sh reads ~/.profile as login shell. */
const setProfile = (content: string) => fs.writeFileSync(path.join(home, '.profile'), content);
const processes = () => fs.readFileSync(path.join(home, 'processes'), 'utf8').split('\n').filter(Boolean).map(Number);

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'wayterm-shell-'));
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('SHELL', '/bin/sh');
  vi.stubEnv('PATH', '/usr/bin:/bin');
  // These would lead the shells to the startup files of the real user.
  for (const name of ['ENV', 'BASH_ENV', 'ZDOTDIR', 'AWS_PROFILE']) vi.stubEnv(name, undefined);
  forgetLoginEnvironment();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  forgetLoginEnvironment();
  fs.rmSync(home, { recursive: true, force: true });
});

it('takes over what the startup files set, whatever they print', async () => {
  setProfile('echo Willkommen\nprintf "ohne Zeilenende"\nexport AWS_PROFILE=arbeit ZEILEN="a\nb=c"\nexport PATH="$HOME/bin:$PATH"\n');
  const env = await loginEnvironment();
  expect(env).toMatchObject({ AWS_PROFILE: 'arbeit', ZEILEN: 'a\nb=c' });
  expect(env.PATH).toMatch(new RegExp(`^${home}/bin:`));
});

it.each([
  ['.zshrc', '/bin/zsh', 'export AWS_PROFILE=arbeit'],
  ['.bash_profile', '/bin/bash', 'export AWS_PROFILE=arbeit'],
  ['.tcshrc', '/bin/tcsh', 'setenv AWS_PROFILE arbeit'],
])('reads %s, where users of %s set their variables', async (file, shell, content) => {
  vi.stubEnv('SHELL', shell);
  fs.writeFileSync(path.join(home, file), `${content}\n`);
  expect((await loginEnvironment()).AWS_PROFILE).toBe('arbeit');
});

it('reads the startup files once, until it is told to forget them', async () => {
  setProfile('export AWS_PROFILE=alt\n');
  expect((await loginEnvironment()).AWS_PROFILE).toBe('alt');
  setProfile('export AWS_PROFILE=neu\n');
  expect((await loginEnvironment()).AWS_PROFILE).toBe('alt');
  forgetLoginEnvironment();
  expect((await loginEnvironment()).AWS_PROFILE).toBe('neu');
});

it('does not wait for the end of a program that the startup files leave running', async () => {
  setProfile('sleep 8 &\necho $! > "$HOME/processes"\nexport AWS_PROFILE=arbeit\n');
  expect((await loginEnvironment()).AWS_PROFILE).toBe('arbeit');
  process.kill(processes()[0]);
});

it.each([
  ['the startup files end the shell', () => setProfile('exit 1\n')],
  ['they leave no PATH', () => setProfile('unset PATH\n')],
  ['the shell does not exist', () => vi.stubEnv('SHELL', '/gibt/es/nicht')],
])('falls back to its own environment if %s', async (_case, prepare) => {
  prepare();
  expect((await loginEnvironment()).PATH).toBe('/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin');
});

it('does not wait forever for the startup files and leaves no process behind', async () => {
  setProfile('echo $$ > "$HOME/processes"\nsh -c \'echo $$ >> "$HOME/processes"; exec sleep 60\'\n');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const env = loginEnvironment();
  await vi.waitFor(() => expect(processes()).toHaveLength(2));
  await vi.advanceTimersByTimeAsync(10000);
  expect((await env).PATH).toBe('/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin');
  for (const id of processes()) await vi.waitFor(() => expect(() => process.kill(id, 0)).toThrow());
});
