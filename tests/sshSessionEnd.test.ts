import { afterEach, expect, it, vi } from 'vitest';
import type { ServerChannel, Session } from 'ssh2';
import { SSHService } from '../electron/services/SSHService';
import {
  recordingWindow,
  startSshServer,
  testHost,
  type TestServer,
} from './helpers/sshTestServer';
import { testLinks } from './helpers/links';

vi.mock('electron', () => ({}));

let server: TestServer;
const service = new SSHService(testLinks().links);

afterEach(() => {
  service.disconnectAll();
  server.stop();
});

/** Opens a terminal whose shell runs `shell`, and returns what the app is told when it ends. */
async function closedEvent(shell: (channel: ServerChannel) => void, shellIntegration = false): Promise<unknown> {
  server = await startSshServer({
    session: (session: Session) => {
      session.on('pty', (accept) => accept());
      session.on('shell', (accept) => shell(accept()));
      session.on('exec', (accept) => shell(accept()));
    },
  });
  const { window, events } = recordingWindow();
  await service.connect('s', testHost(server.port, { shellIntegration }), 80, 24, window);
  return vi.waitFor(() => {
    const closed = events.find((event) => event.channel === 'ssh:closed');
    if (!closed) throw new Error('still open');
    return closed.data;
  });
}

it.each([
  { code: 0, shellIntegration: false },
  { code: 130, shellIntegration: false },
  { code: 0, shellIntegration: true },
])('reports a shell that ended itself (status $code, integration $shellIntegration)', async ({ code, shellIntegration }) => {
  const event = await closedEvent((channel) => {
    setTimeout(() => {
      channel.write('logout\r\n');
      channel.exit(code);
      channel.end();
    }, 20);
  }, shellIntegration);
  expect(event).toEqual({ sessionId: 's', exitCode: code });
});

it('reports the status of a shell that ends before the terminal is ready', async () => {
  const event = await closedEvent((channel) => {
    channel.write('This account is currently not available.\r\n');
    channel.exit(1);
    channel.end();
  });
  expect(event).toEqual({ sessionId: 's', exitCode: 1 });
});

it('reports the status even if the server hangs up right after it', async () => {
  const event = await closedEvent((channel) => {
    setTimeout(() => {
      channel.exit(0);
      setTimeout(() => server.dropConnections(), 5);
    }, 20);
  });
  expect(event).toEqual({ sessionId: 's', exitCode: 0 });
});

it('reports no status when the connection is lost', async () => {
  const event = await closedEvent(() => {
    setTimeout(() => server.dropConnections(), 20);
  });
  expect(event).toEqual({ sessionId: 's', exitCode: undefined });
});

it('reports no status when the shell was killed', async () => {
  const event = await closedEvent((channel) => {
    setTimeout(() => {
      channel.exit('HUP', false, '');
      channel.end();
    }, 20);
  });
  expect(event).toEqual({ sessionId: 's', exitCode: undefined });
});
