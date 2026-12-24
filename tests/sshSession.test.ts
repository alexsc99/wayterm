import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import type { Connection, Session } from 'ssh2';
import { SSHService } from '../electron/services/SSHService';
import type { SshLinks } from '../electron/services/SshLinks';
import type { SSHConnectOptions, SSHHost } from '../src/types';
import { startFakeAgent, type FakeAgent } from './helpers/fakeAgent';
import { testLinks } from './helpers/links';
import { recordingWindow, secondFactor, startSshServer, testHost } from './helpers/sshTestServer';

vi.mock('electron', () => ({}));
delete process.env.SSH_AUTH_SOCK;

let links: SshLinks;
let service: SSHService;
beforeEach(() => {
  ({ links } = testLinks(() => [], {
    answers: ({ phase }) => (phase === 'question' ? { kind: 'answers', answers: ['123456'] } : undefined),
    timing: { personMs: 40 },
  }));
  service = new SSHService(links);
});
afterEach(() => {
  service.disconnectAll();
  links.closeAll();
});

/** Terminal that sends back what it gets. */
const echoShell = (session: Session): void => {
  session.on('pty', (accept) => accept());
  for (const event of ['shell', 'exec'] as const) {
    session.on(event as 'shell', (accept) => {
      const channel = accept();
      channel.pipe(channel);
    });
  }
};

async function start(options: Parameters<typeof startSshServer>[0]): Promise<{ host: SSHHost; client: () => Connection }> {
  let client!: Connection;
  const server = await startSshServer({
    ...options,
    onClient: (connection) => {
      client = connection;
      options.onClient?.(connection);
    },
  });
  onTestFinished(server.stop);
  return { host: testHost(server.port), client: () => client };
}

/** Opens the tab `s`; `echo` tells whether the terminal answers. */
async function connect(host: SSHHost, options?: SSHConnectOptions) {
  const { window, events } = recordingWindow();
  const { link, ...result } = await service.connect('s', host, 80, 24, window, options);
  const echo = async (text: string): Promise<void> => {
    service.write('s', text);
    await vi.waitFor(() => expect(events.filter(({ channel }) => channel === 'ssh:data:s').map(({ data }) => String(data)).join('')).toContain(text));
  };
  return { link, result, events, echo };
}

/** Agent of the test, which the app takes for that of the user. */
async function useFakeAgent(): Promise<FakeAgent> {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-'));
  process.env.SSH_AUTH_SOCK = path.join(folder, 'agent');
  const agent = await startFakeAgent(process.env.SSH_AUTH_SOCK, []);
  onTestFinished(() => {
    delete process.env.SSH_AUTH_SOCK;
    agent.stop();
    fs.rmSync(folder, { recursive: true, force: true });
  });
  return agent;
}

/** What a program on the server gets that turns to the forwarded agent. */
const openAgent = (client: Connection): Promise<Error | undefined> => new Promise((resolve) => {
  const { _chanMgr, _protocol } = client as unknown as {
    _chanMgr: { add: (callback: unknown) => number };
    _protocol: { openssh_authAgent: (channel: number, window: number, packetSize: number) => void };
  };
  _protocol.openssh_authAgent(_chanMgr.add(Object.assign((error?: Error) => resolve(error), { type: 'auth-agent@openssh.com' })), 65536, 32768);
});

it('tells the tab why it takes so long, and that this login does not come back by itself', async () => {
  const { auth } = secondFactor({ steps: [{ prompt: 'Verification code: ', answer: '123456' }] });
  const { host } = await start({
    session: echoShell,
    auth: (ctx, client) => {
      const accept = ctx.accept.bind(ctx);
      ctx.accept = () => setTimeout(accept, 150);
      auth(ctx, client);
    },
  });
  const { result, events, echo } = await connect(host);
  expect(result).toEqual({ neededUser: true, notice: undefined });
  expect(events).toContainEqual({
    channel: 'ssh:hint',
    data: { sessionId: 's', text: 'Falls du die Anmeldung auf dem Handy bestätigen musst, tu das jetzt.' },
  });
  await echo('hallo');
});

it.each([false, true])('opens the terminal without the agent if the server forbids it (integration %s)', async (shellIntegration) => {
  await useFakeAgent();
  const { host } = await start({ session: echoShell });
  const { result, echo } = await connect({ ...host, agentForwarding: true, shellIntegration });
  expect(result).toEqual({ neededUser: false, notice: 'Der Server erlaubt keine Agent-Weiterleitung.' });
  await echo('hallo');
});

it('takes the agent away from the server with the terminal, even if the connection goes on', async () => {
  const agent = await useFakeAgent();
  const { host, client } = await start({
    session: (session) => {
      session.on('auth-agent', (accept) => accept());
      echoShell(session);
    },
  });
  const { link, result } = await connect({ ...host, agentForwarding: true });
  expect(result.notice).toBeUndefined();
  expect(await openAgent(client())).toBeUndefined();
  expect(agent.connections).toBe(1);
  // Like a tunnel that has started with the terminal.
  const tunnel = link.another();
  service.disconnect('s');
  expect(await openAgent(client())).toBeInstanceOf(Error);
  expect(agent.connections).toBe(1);
  tunnel.close();
});

it.each<{ refused: string; session?: (session: Session) => void; onClient?: (client: Connection) => void }>([
  { refused: 'session', onClient: (client) => client.on('session', (_accept, reject) => reject()) },
  { refused: 'pseudo-terminal', session: (session) => session.on('pty', (_accept, reject) => reject()) },
  { refused: 'shell', session: (session) => session.on('pty', (accept) => accept()) },
])('explains a server that allows no terminal ($refused)', async ({ session, onClient }) => {
  const { host } = await start({ session, onClient });
  await expect(connect(host)).rejects.toThrow(/^Der Server erlaubt keine Terminal-Sitzung\.$/);
  const portForwards: SSHHost['portForwards'] = [{ id: 'f', type: 'dynamic', bindPort: 1080 }];
  await expect(connect({ ...host, portForwards })).rejects.toThrow(
    'Der Server erlaubt keine Terminal-Sitzung. Weiterleitungen kannst du über „Tunnel“ auf der Host-Karte starten.');
});

it('says what to do if the shell integration is not possible', async () => {
  const { host } = await start({ session: (session) => session.on('pty', (accept) => accept()) });
  await expect(connect({ ...host, shellIntegration: true })).rejects.toThrow(
    'Der Server führt keine Befehle aus. Die Shell-Integration braucht das, du kannst sie in den Einstellungen des Hosts ausschalten.');
});
