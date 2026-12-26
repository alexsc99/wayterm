import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import type { Session } from 'ssh2';
import { quoteSh, RemoteCommands } from '../electron/services/RemoteCommands';
import type { SshLinks } from '../electron/services/SshLinks';
import type { SSHHost } from '../src/types';
import { LOGIN_CANCELLED, LOGIN_REQUIRED } from '../src/utils/credentials';
import { testLinks } from './helpers/links';
import { secondFactor, shellSession, socketOf, startSshServer, testHost, type TestServer } from './helpers/sshTestServer';

vi.mock('electron', () => ({}));
delete process.env.SSH_AUTH_SOCK;

let dir: string;
let links: SshLinks;
let commands: RemoteCommands;
let logins: number;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayterm-commands-'));
  ({ links } = testLinks());
  commands = new RemoteCommands(links);
  logins = 0;
});
afterEach(() => {
  commands.closeAll();
  links.closeAll();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function start(session: (session: Session) => void = shellSession(dir)): Promise<{ host: SSHHost; server: TestServer }> {
  const server = await startSshServer({ session, onClient: () => { logins++; } });
  onTestFinished(server.stop);
  return { host: testHost(server.port), server };
}

it('returns the output and the status of a command', async () => {
  const { host } = await start();
  const result = await commands.run(host, 'echo Grüße; echo Problem >&2; exit 3');
  expect(result).toMatchObject({ stdout: 'Grüße\n', stderr: 'Problem\n', code: 3, isTimedOut: false, isTruncated: false });
});

it('uses one connection for several commands, also for those that come at the same time', async () => {
  const { host } = await start();
  const results = await Promise.all(['a', 'b', 'c'].map((word) => commands.run(host, `echo ${word}`)));
  expect(results.map(({ stdout }) => stdout)).toEqual(['a\n', 'b\n', 'c\n']);
  await commands.run(host, 'true');
  expect(logins).toBe(1);
});

it('runs a script with quotes and several lines', async () => {
  const { host } = await start();
  const value = `it's "$HOME" \\ ü`;
  const { stdout } = await commands.runScript(host, `value=${quoteSh(value)}\nprintf '%s' "$value"`);
  expect(stdout).toBe(value);
});

it('stops a command that takes too long, and keeps what it has said', async () => {
  const { host } = await start();
  const result = await commands.run(host, 'echo Anfang; sleep 20; echo Ende', { timeoutMs: 400 });
  expect(result).toMatchObject({ stdout: 'Anfang\n', isTimedOut: true, code: null });
});

it('cuts off endless output', async () => {
  const { host } = await start();
  const result = await commands.run(host, 'head -c 5000 /dev/zero | tr "\\0" x', { maxBytes: 100 });
  expect(result.stdout).toBe('x'.repeat(100));
  expect(result.isTruncated).toBe(true);
});

it('can be cancelled', async () => {
  const { host } = await start();
  const controller = new AbortController();
  const running = commands.run(host, 'sleep 20', { signal: controller.signal });
  setTimeout(() => controller.abort(new Error('genug')), 300);
  await expect(running).rejects.toThrow('genug');
});

it('tells the server to stop a command that is cancelled or takes too long', async () => {
  const signals: string[] = [];
  const server = await startSshServer({
    session: (session) => session.on('exec', (accept) => accept()),
    onClient: (client) => {
      // The server of ssh2 drops all requests after the end of the input, unlike OpenSSH, so they are read before that.
      type Handler = (protocol: unknown, channel: number, type: string, wantReply: boolean, data: string) => void;
      const handlers = (client as unknown as { _protocol: { _handlers: { CHANNEL_REQUEST: Handler } } })._protocol._handlers;
      const { CHANNEL_REQUEST } = handlers;
      handlers.CHANNEL_REQUEST = (protocol, channel, type, wantReply, data) => {
        if (type === 'signal') signals.push(data);
        CHANNEL_REQUEST(protocol, channel, type, wantReply, data);
      };
    },
  });
  onTestFinished(server.stop);
  const host = testHost(server.port);
  const controller = new AbortController();
  const running = commands.run(host, 'sleep 20', { signal: controller.signal });
  setTimeout(() => controller.abort(new Error('genug')), 200);
  await expect(running).rejects.toThrow('genug');
  await vi.waitFor(() => expect(signals).toEqual(['TERM']));
  expect((await commands.run(host, 'sleep 20', { timeoutMs: 200 })).isTimedOut).toBe(true);
  await vi.waitFor(() => expect(signals).toEqual(['TERM', 'TERM']));
});

it('does not trust a connection any more on which a command has got stuck', async () => {
  const { host } = await start();
  expect((await commands.run(host, 'echo Anfang; sleep 20', { timeoutMs: 300 })).stdout).toBe('Anfang\n');
  await commands.run(host, 'true');
  expect(logins).toBe(2);
});

it('can cancel the login alone', async () => {
  const { host } = await start();
  const controller = new AbortController();
  const login = commands.run(host, 'true', { loginSignal: controller.signal });
  controller.abort(new Error('zu'));
  await expect(login).rejects.toThrow('zu');
  const late = new AbortController();
  const running = commands.run(host, 'echo Anfang; sleep 0.6; echo Ende', { loginSignal: late.signal });
  setTimeout(() => late.abort(), 400);
  expect((await running).stdout).toBe('Anfang\nEnde\n');
});

it('reports a lost connection and logs in again for the next command', async () => {
  const { host, server } = await start();
  const running = commands.run(host, 'sleep 20');
  setTimeout(server.dropConnections, 400);
  await expect(running).rejects.toThrow('Die Verbindung wurde getrennt.');
  expect((await commands.run(host, 'echo wieder da')).stdout).toBe('wieder da\n');
  expect(logins).toBe(2);
});

it('lets a command finish if another one on the same connection takes too long', async () => {
  const { host } = await start();
  const slow = commands.run(host, 'sleep 1; echo fertig; exit 7');
  expect(await commands.run(host, 'sleep 20', { timeoutMs: 300 })).toMatchObject({ isTimedOut: true });
  // That connection may be dead, so the next command gets another one.
  await commands.run(host, 'true');
  expect(logins).toBe(2);
  expect(await slow).toMatchObject({ stdout: 'fertig\n', code: 7 });
});

it('logs in once for several commands, even if that fails', async () => {
  let attempts = 0;
  const server = await startSshServer({
    auth: (ctx) => {
      if (ctx.method === 'password') attempts++;
      ctx.reject(['password']);
    },
  });
  onTestFinished(server.stop);
  const results = await Promise.allSettled(['a', 'b', 'c'].map((word) => commands.run(testHost(server.port), `echo ${word}`)));
  expect(results.map(({ status }) => status)).toEqual(['rejected', 'rejected', 'rejected']);
  expect(attempts).toBe(1);
});

it('does not open the dialog again for the second command if the user has closed it', async () => {
  const { auth } = secondFactor({ steps: [{ prompt: 'Code: ', answer: '123' }] });
  const server = await startSshServer({ auth });
  onTestFinished(server.stop);
  const answering = testLinks(undefined, { answers: ({ phase }) => (phase === 'question' ? { kind: 'cancel' } : undefined) });
  onTestFinished(() => answering.links.closeAll());
  const askingCommands = new RemoteCommands(answering.links);
  const results = await Promise.allSettled([1, 2].map(() => askingCommands.run(testHost(server.port), 'true')));
  expect(results).toMatchObject(Array(2).fill({ reason: { message: LOGIN_CANCELLED } }));
  expect(answering.shown).toHaveLength(1);
});

it('goes on logging in for the second command if the first one is cancelled', async () => {
  const server = await startSshServer({
    session: shellSession(dir),
    auth: (ctx) => {
      if (ctx.method === 'password') setTimeout(() => ctx.accept(), 400);
      else ctx.reject(['password']);
    },
  });
  onTestFinished(server.stop);
  const controller = new AbortController();
  const first = commands.run(testHost(server.port), 'echo a', { signal: controller.signal });
  const second = commands.run(testHost(server.port), 'echo b');
  setTimeout(() => controller.abort(new Error('genug')), 200);
  await expect(first).rejects.toThrow('genug');
  expect((await second).stdout).toBe('b\n');
});

it('asks the user for the second command if the first one was not allowed to', async () => {
  const { auth } = secondFactor({ steps: [{ prompt: 'Code: ', answer: '123' }] });
  const server = await startSshServer({ auth, session: shellSession(dir) });
  onTestFinished(server.stop);
  const answering = testLinks(undefined, { answers: ({ phase }) => (phase === 'question' ? { kind: 'answers', answers: ['123'] } : undefined) });
  onTestFinished(() => answering.links.closeAll());
  const askingCommands = new RemoteCommands(answering.links);
  const first = askingCommands.run(testHost(server.port), 'echo a', { automatic: true });
  const second = askingCommands.run(testHost(server.port), 'echo b');
  await expect(first).rejects.toThrow(LOGIN_REQUIRED);
  expect((await second).stdout).toBe('b\n');
});

it('says so if the server runs no commands', async () => {
  const { host } = await start((session) => session.on('exec', (_accept, reject) => reject()));
  await expect(commands.run(host, 'true')).rejects.toThrow('Der Server führt keine Befehle aus.');
});

it('logs in once more if the connection gives no further session', async () => {
  const seen = new WeakSet<object>();
  let sessions = 0;
  const server = await startSshServer({
    onClient: (client) => {
      logins++;
      client.removeAllListeners('session');
      client.on('session', (accept, reject) => {
        // Only the first connection is full.
        if (logins === 1 && !seen.has(client)) { sessions++; reject(); return; }
        shellSession(dir)(accept());
      });
    },
  });
  onTestFinished(server.stop);
  expect((await commands.run(testHost(server.port), 'echo da')).stdout).toBe('da\n');
  expect([sessions, logins]).toEqual([1, 2]);
});

it('knows the status of a quick command there as well', async () => {
  const server = await startSshServer({
    onClient: (client) => {
      const isFull = ++logins === 1;
      client.removeAllListeners('session');
      client.on('session', (accept, reject) => {
        if (isFull) return reject();
        accept().on('exec', (acceptExec) => {
          // The answer, the output and the status arrive at the same time.
          socketOf(client).cork();
          const channel = acceptExec();
          channel.write('da');
          channel.exit(3);
          channel.end();
          setTimeout(() => socketOf(client).uncork(), 50);
        });
      });
    },
  });
  onTestFinished(server.stop);
  expect(await commands.run(testHost(server.port), 'x')).toMatchObject({ stdout: 'da', code: 3 });
});

it('starts a command only once, even if the connection is lost while it starts', async () => {
  let started = 0;
  let sessions = 0;
  const { auth } = secondFactor({ steps: [{ prompt: 'Code: ', answer: '123' }] });
  const server = await startSshServer({
    auth,
    onClient: (client) => {
      client.removeAllListeners('session');
      client.on('session', (accept, reject) => {
        // The first one finds the connection full.
        if (++sessions === 1) reject();
        else accept().on('exec', () => { started++; socketOf(client).destroy(); });
      });
    },
  });
  onTestFinished(server.stop);
  const answering = testLinks(undefined, { answers: ({ phase }) => (phase === 'question' ? { kind: 'answers', answers: ['123'] } : undefined) });
  onTestFinished(() => answering.links.closeAll());
  await expect(new RemoteCommands(answering.links).run(testHost(server.port), 'reboot')).rejects.toThrow('Die Verbindung wurde getrennt.');
  expect(started).toBe(1);
});

it('ends connections that nobody uses', async () => {
  const { host } = await start();
  commands = new RemoteCommands(links, 50);
  await commands.run(host, 'true');
  await new Promise((resolve) => setTimeout(resolve, 200));
  await commands.run(host, 'true');
  commands.closeIdle(host.id);
  await commands.run(host, 'true');
  expect(logins).toBe(3);
});
