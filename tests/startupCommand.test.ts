import fs from 'fs';
import os from 'os';
import path from 'path';
import * as pty from 'node-pty';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { ServerChannel, Session } from 'ssh2';
import { SSHService } from '../electron/services/SSHService';
import type { SSHHost } from '../src/types';
import { isLoginQuestion, isTerminalReply, startupLine, visibleText } from '../src/utils/startupCommand';
import { testLinks } from './helpers/links';
import { recordingWindow, startSshServer, testHost } from './helpers/sshTestServer';
import passwordPrompts from './passwordPrompts.json';

vi.mock('electron', () => ({}));
delete process.env.SSH_AUTH_SOCK;

const COMMAND = 'tmux new -A -s main';
const MARK = '\x1b]133;A\x07';
/** Later than any time at which the command could still come. */
const LATE_MS = 2700;

// The tests mostly wait, so they run at the same time and share nothing.
const cleanups: (() => void)[] = [];
afterAll(() => cleanups.forEach((cleanUp) => cleanUp()));

/** Terminals of the app, connected to a server with these sessions. */
async function start(session: (session: Session) => void) {
  const { links } = testLinks();
  const service = new SSHService(links);
  const server = await startSshServer({ session });
  cleanups.push(() => {
    service.disconnectAll();
    links.closeAll();
    server.stop();
  });
  return { service, port: server.port };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A shell on the server and everything it has got so far. */
interface Shell {
  channel: ServerChannel;
  received: string;
}

/** Opens a terminal with a start command. `run` is the shell: it plays its part and sees what is typed. */
async function open(run: (shell: Shell) => unknown = () => {}, overrides: Partial<SSHHost> = {}) {
  const shells: Shell[] = [];
  const { service, port } = await start((session) => {
    session.on('pty', (accept) => accept());
    for (const event of ['shell', 'exec'] as const) {
      session.on(event as 'shell', (accept) => {
        const shell: Shell = { channel: accept(), received: '' };
        shells.push(shell);
        shell.channel.on('data', (chunk: Buffer) => { shell.received += String(chunk); });
        shell.channel.on('error', () => {});
        void run(shell);
      });
    }
  });
  const host = testHost(port, { startupCommand: COMMAND, ...overrides });
  const { window, events } = recordingWindow();
  const connect = () => service.connect('s', host, 80, 24, window);
  await connect();
  const received = () => shells.at(-1)?.received ?? '';
  return {
    service,
    shells,
    events,
    connect,
    received,
    type: (text: string) => service.write('s', text),
    /** Time until the shell has got something. */
    until: async (text: string, timeout = 4000): Promise<number> => {
      const begun = Date.now();
      await vi.waitFor(() => expect(received()).toContain(text), { timeout, interval: 10 });
      return Date.now() - begun;
    },
  };
}

it('reads a line like it is on the screen', () => {
  expect(visibleText('\x1b]0;max@web\x07\x1b[1;32mmax@web\x1b[0m:\x1b[34m~\x1b[0m$ \x1b[?2004h')).toBe('max@web:~$');
  // zsh hides its own mark for a missing line break that way.
  expect(visibleText('\x1b[1m\x1b[7m%\x1b[27m\x1b[1m\x1b[0m          \r \r')).toBe('');
  expect(visibleText(`${MARK}`)).toBe('');
  expect(visibleText('\x1b]133;A')).toBe('');
  expect(visibleText('\x1b(B\x1b[m❯ ')).toBe('❯');
});

it.each(passwordPrompts.map(([prompt]) => String(prompt).trim().split(/[\r\n]/).pop()!).filter((prompt) => /\w.*:$/.test(prompt) && prompt.length < 200 && prompt !== 'Passwords:'))(
  'recognises a question: %s', (prompt) => {
    expect(isLoginQuestion(prompt)).toBe(true);
  });

it.each([
  'login: ', 'Username:', 'Benutzername: ', "Enter passphrase for key '/home/max/.ssh/id': ", 'Continue? [y/N] ', 'Weiter (ja/nein): ',
  'Are you sure you want to continue connecting (yes/no/[fingerprint])? ', '--More--(50%)', 'Press any key to continue...', 'Drücke Enter, um fortzufahren',
])('recognises a question: %s', (text) => {
  expect(isLoginQuestion(text)).toBe(true);
});

it.each([
  '', 'max@login01:~$ ', 'max@web:', 'max@user:~/login: ', '~/code: ', 'C:\\Users\\max> ', 'root@otp:/# ', '❯ ', '[root@db user]# ', 'Last login: Thu Dec 24 from 10.0.0.1',
  'Username: max', 'Password expires in 3 days',
])('takes a prompt or a message for no question: %s', (text) => {
  expect(isLoginQuestion(text)).toBe(false);
});

it('is quick, whatever a server sends', () => {
  const begun = performance.now();
  for (const part of ['password ', 'a-', 'press ', '[yes/no', '\x1b]', '\x1b[1;', '--']) {
    isLoginQuestion(part.repeat(100_000));
    isTerminalReply(part.repeat(100_000));
    visibleText(part.repeat(1000));
  }
  expect(performance.now() - begun).toBeLessThan(500);
});

it('tells the answers of the terminal from keys', () => {
  for (const reply of ['\x1b[?1;2c', '\x1b[>0;276;0c', '\x1b[24;80R', '\x1b[I', '\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\', '\x1b[?1;2c\x1b[1;1R']) expect(isTerminalReply(reply)).toBe(true);
  for (const keys of ['a', '\r', '\x1b', '\x1b[A', '\x1bOP', '\x03', '\x1b[200~ls\x1b[201~', '\x1b[?1;2cls']) expect(isTerminalReply(keys)).toBe(false);
});

it('makes one line of a command', () => {
  expect(startupLine(' a\tb\r\nc\x03 ')).toBe('a b c');
  expect([startupLine(undefined), startupLine(' \n ')]).toEqual(['', '']);
});

describe.concurrent('the start command', () => {
  it('is typed once the prompt stands still, and only once', async () => {
    const { until, received } = await open(async ({ channel }) => {
      channel.write('Willkommen\r\n');
      await wait(600);
      channel.write('max@web:~$ ');
      await wait(300);
      channel.write(`${COMMAND}\r\nmax@web:~$ `);
    });
    const delay = await until(COMMAND);
    expect(delay).toBeGreaterThan(700);
    expect(delay).toBeLessThan(1900);
    await wait(LATE_MS - delay);
    expect(received()).toBe(`${COMMAND}\r`);
  });

  it('is not typed for a host without one', async () => {
    const { received, type, until } = await open(({ channel }) => channel.write('$ '), { startupCommand: undefined });
    await wait(LATE_MS);
    expect(received()).toBe('');
    type('ls\r');
    await until('ls\r');
  });

  it('is typed for every connection of a tab', async () => {
    const { until, connect, shells } = await open(({ channel }) => channel.write('$ '));
    await until(COMMAND);
    await connect();
    await until(COMMAND);
    expect(shells.map(({ received }) => received)).toEqual([`${COMMAND}\r`, `${COMMAND}\r`]);
  });

  it.each([
    ['says nothing at all', () => {}],
    ['has no prompt that can be seen', ({ channel }: Shell) => channel.write('Willkommen\r\n')],
    ['is still busy', async ({ channel }: Shell) => {
      for (let count = 0; count < 30; count++) {
        channel.write(`Zeile ${count}`);
        await wait(100);
      }
      channel.write('\r\n$ ');
    }],
  ])('does not wait longer than two seconds for a shell that %s', async (_case, run) => {
    const { until, received } = await open(run);
    const delay = await until(COMMAND);
    expect(delay).toBeGreaterThan(1700);
    expect(delay).toBeLessThan(2800);
    await wait(1500);
    expect(received()).toBe(`${COMMAND}\r`);
  });

  it('comes even if nobody reads the output any more', async () => {
    // The window has not acknowledged anything, so the output is paused long before the prompt.
    const { until, received, events } = await open(({ channel }) => {
      channel.write(Buffer.alloc(3 * 1024 * 1024, 'Zeile ohne Ende\r\n'));
      channel.write('$ ');
    });
    await until(COMMAND);
    await wait(500);
    expect(received()).toBe(`${COMMAND}\r`);
    const shown = events.filter(({ channel }) => channel === 'ssh:data:s').reduce((sum, { data }) => sum + (data as Buffer).length, 0);
    expect(shown).toBeLessThan(2 * 1024 * 1024);
  });

  it.each([0, 100])('is not typed into a shell that ends after %s ms', async (delay) => {
    const { events, received } = await open(async ({ channel }) => {
      channel.write('This account is currently not available.\r\n$ ');
      if (delay) await wait(delay);
      channel.exit(1);
      // The end of the connection may take a while.
      await wait(800);
      channel.end();
    });
    await vi.waitFor(() => expect(events.map(({ channel }) => channel)).toContain('ssh:closed'), { timeout: 2000 });
    await wait(300);
    expect(received()).toBe('');
  });

  it('is not typed after the tab was closed', async () => {
    const { service, received } = await open(({ channel }) => channel.write('$ '));
    service.disconnect('s');
    await wait(400);
    expect(received()).toBe('');
  });

  describe('with shell integration', () => {
    it('waits for the mark of the prompt', async () => {
      const { until, received } = await open(async ({ channel }) => {
        channel.write('Lade Module … ');
        await wait(900);
        channel.write(`${MARK}$ `);
      }, { shellIntegration: true });
      const delay = await until(COMMAND);
      expect(delay).toBeGreaterThan(1000);
      expect(delay).toBeLessThan(1900);
      await wait(1500);
      expect(received()).toBe(`${COMMAND}\r`);
    });

    it('recognises a mark that comes in two pieces', async () => {
      const { until } = await open(async ({ channel }) => {
        channel.write(`Willkommen\r\n${MARK.slice(0, 5)}`);
        await wait(100);
        channel.write(MARK.slice(5));
      }, { shellIntegration: true });
      expect(await until(COMMAND)).toBeLessThan(1700);
    });

    it('goes on without marks if the shell has none', async () => {
      const { until, received } = await open(({ channel }) => channel.write('$ '), { shellIntegration: true });
      expect(await until(COMMAND)).toBeGreaterThan(1700);
      expect(received()).toBe(`${COMMAND}\r`);
    });
  });

  describe('and the user', () => {
    it('come one after the other', async () => {
      const { until, received, type } = await open(async ({ channel }) => {
        await wait(700);
        channel.write('$ ');
      });
      type('l');
      await wait(200);
      type('s\r');
      await until('ls');
      expect(received()).toBe(`${COMMAND}\rls\r`);
      type('pwd\r');
      await until('pwd');
      expect(received()).toBe(`${COMMAND}\rls\rpwd\r`);
    });

    it('do not hold up the answers of the terminal', async () => {
      const { until, received, type } = await open();
      type('\x1b[?1;2c');
      expect(await until('\x1b[?1;2c')).toBeLessThan(500);
      expect(received()).toBe('\x1b[?1;2c');
    });

    it('can do without the command', async () => {
      const { received, type, until } = await open();
      type('x');
      type('\x03');
      expect(await until('x\x03')).toBeLessThan(500);
      type('ls\r');
      await wait(LATE_MS);
      expect(received()).toBe('x\x03ls\r');
    });
  });

  describe('and a question of the server', () => {
    /** Shell that wants to have a new password first. */
    const asking = async (shell: Shell) => {
      const { channel } = shell;
      const answers = async (count: number) => vi.waitFor(() => expect(shell.received.split('\r')).toHaveLength(count + 1), { timeout: 5000, interval: 10 });
      channel.write('Your password has expired.\r\nCurrent password: ');
      await answers(1);
      channel.write('\r\n');
      // sshd takes its time for a wrong password.
      await wait(600);
      channel.write('New password: ');
      await answers(2);
      channel.write('\r\n');
      await wait(300);
      channel.write('$ ');
    };

    it('do not meet, no matter how long the user needs for the answer', async () => {
      const { received, type, until } = await open(asking);
      await wait(LATE_MS);
      expect(received()).toBe('');
      type('alt');
      type('\r');
      await wait(500);
      expect(received()).toBe('alt\r');
      await wait(400);
      type('neu\r');
      await until(COMMAND);
      expect(received()).toBe(`alt\rneu\r${COMMAND}\r`);
    });

    it('do not meet if the answer is shown while it is typed', async () => {
      const { received, type, until } = await open(async (shell) => {
        const { channel } = shell;
        channel.write('Username: ');
        await vi.waitFor(() => expect(shell.received).toBe('m'), { timeout: 3000, interval: 5 });
        channel.write('m');
        await vi.waitFor(() => expect(shell.received).toBe('max\r'), { timeout: 3000, interval: 5 });
        channel.write('ax\r\n$ ');
      });
      await wait(300);
      type('m');
      await wait(LATE_MS);
      expect(received()).toBe('m');
      type('ax\r');
      await until(COMMAND);
      expect(received()).toBe(`max\r${COMMAND}\r`);
    });

    it('get the keys that were typed before it', async () => {
      const { type, until, received } = await open(async ({ channel }) => {
        await wait(300);
        channel.write('Password: ');
      });
      type('geheim\r');
      await until('geheim\r');
      await wait(LATE_MS);
      expect(received()).toBe('geheim\r');
    });

    it('leave the shell to a user who goes on without waiting', async () => {
      const { type, received } = await open(async (shell) => {
        shell.channel.write('Password: ');
        await vi.waitFor(() => expect(shell.received).toContain('\r'), { timeout: 3000, interval: 5 });
        shell.channel.write('\r\n');
        await wait(600);
        shell.channel.write('$ ls\r\n$ ');
      });
      await wait(300);
      type('geheim\r');
      await wait(200);
      type('ls\r');
      await wait(LATE_MS);
      expect(received()).toBe('geheim\rls\r');
    });
  });
});

/** Shells of this Mac in a real terminal, with a temporary folder as their home. */
describe.concurrent.each(['/bin/zsh', '/bin/bash', '/bin/sh'].filter((shell) => fs.existsSync(shell)))('the start command in %s', (shell) => {
  it.each([true, false])('runs after the startup files (integration %s)', async (shellIntegration) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-start-'));
    for (const name of ['.zshrc', '.bash_profile', '.profile']) fs.writeFileSync(path.join(home, name), 'sleep 0.4\nWORT=bereit\nPS1="> "\n');
    const { service, port } = await start((session) => {
      session.on('pty', (accept) => accept());
      const run = (channel: ServerChannel, args: string[]): void => {
        const terminal = pty.spawn(shell, args, { cwd: home, cols: 80, rows: 24, env: { HOME: home, SHELL: shell, PATH: '/usr/bin:/bin', TERM: 'xterm-256color' } });
        terminal.onData((data) => channel.write(data));
        terminal.onExit(() => channel.end());
        channel.on('data', (chunk: Buffer) => terminal.write(String(chunk)));
        channel.on('close', () => terminal.kill());
      };
      session.on('shell', (accept) => run(accept(), ['-l']));
      session.on('exec', (accept, _reject, { command }) => run(accept(), ['-c', command]));
    });
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
    const { window } = recordingWindow();
    const result = path.join(home, 'ergebnis');
    const startupCommand = `echo "$WORT" >> ${result}`;
    await service.connect('s', testHost(port, { shellIntegration, startupCommand }), 80, 24, window);
    await vi.waitFor(() => expect(fs.readFileSync(result, 'utf8')).toBe('bereit\n'), { timeout: 4000 });
    await wait(300);
    expect(fs.readFileSync(result, 'utf8')).toBe('bereit\n');
  });
});
