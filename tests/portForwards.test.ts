import net from 'net';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Connection } from 'ssh2';
import { openForward } from '../electron/services/portForward';
import type { SshLinks } from '../electron/services/SshLinks';
import type { PortForward } from '../src/types';
import { freePort, listen, local, ping, remote, startEcho, startForwardServer, talk } from './helpers/forwards';
import { testLinks } from './helpers/links';
import { testHost } from './helpers/sshTestServer';

let links: SshLinks;
beforeEach(() => {
  ({ links } = testLinks());
});
afterEach(() => links.closeAll());

/** Opens a forward on a connection of its own; `reports` starts with null once it works. */
async function open(forward: PortForward, server = startForwardServer()) {
  const { client } = await links.connect(testHost((await server).port));
  const reports: (string | null)[] = [];
  const close = openForward(client, forward, 50, (error) => reports.push(error));
  await vi.waitFor(() => expect(reports).not.toEqual([]));
  return { close, reports };
}

it('answers a program that has already ended its side', async () => {
  const port = await freePort();
  const { reports } = await open(local('f', port, await startEcho()));
  expect(reports).toEqual([null]);
  expect(await talk(port, 'hallo')).toBe('hallo');
});

it('delivers everything to programs that read late, although the server has closed by then', async () => {
  // For some of these sizes the rest does not fit into the buffers of the system.
  const sizes = Array.from({ length: 30 }, (_, index) => 400_000 + index * 40_000);
  const unsent = [...sizes];
  const [port, source] = [await freePort(), await listen((socket) => socket.end(Buffer.alloc(unsent.pop()!)))];
  await open(local('f', port, source.port));
  const received = await Promise.all(sizes.map(async () => {
    const socket = net.connect(port, '127.0.0.1');
    await new Promise((resolve) => setTimeout(resolve, 300));
    let total = 0;
    for await (const chunk of socket) total += (chunk as Buffer).length;
    return total;
  }));
  expect(received.sort((a, b) => a - b)).toEqual(sizes);
});

it('serves programs as a SOCKS proxy and tells them if a target is out of reach', async () => {
  const [port, target, closed] = [await freePort(), await startEcho(), await freePort()];
  await open({ id: 'f', type: 'dynamic', bindPort: port });
  const request = (targetPort: number, text: string): Promise<string> => talk(port, Buffer.concat([
    Buffer.from([5, 1, 0]),
    Buffer.from([5, 1, 0, 3, 9]), Buffer.from('127.0.0.1'), Buffer.from([targetPort >> 8, targetPort & 255]),
    Buffer.from(text),
  ]));
  // Accepted without a login, connected, answer of the target.
  expect(await request(target, 'hallo')).toBe('\x05\x00\x05\x00\x00\x01\x00\x00\x00\x00\x00\x00hallo');
  expect(await request(closed, '')).toBe('\x05\x00\x05\x04\x00\x01\x00\x00\x00\x00\x00\x00');
});

it('answers every connection from the server, also while the forward is being closed', async () => {
  let client!: Connection;
  const server = startForwardServer({ onClient: (connection) => { client = connection; } });
  const [port, target] = [await freePort(), await startEcho()];
  const { close } = await open(remote('f', port, target), server);
  expect(await ping(port, 'hallo')).toBe('hallo');

  // The server does not know yet that the forward is gone.
  const late = new Promise<Error | undefined>((resolve) => {
    client.forwardOut('127.0.0.1', port, '127.0.0.1', 1, (error) => resolve(error));
  });
  close();
  expect(await late).toMatchObject({ message: expect.stringContaining('Channel open failure') });
  await vi.waitFor(() => expect(ping(port, 'x')).rejects.toThrow(/ECONNREFUSED/));
});

it('takes a port on the server as soon as it is free', async () => {
  const other = await listen(() => {});
  const { reports } = await open(remote('f', other.port, await startEcho()));
  expect(reports[0]).toMatch(new RegExp(`^Server-Port 127.0.0.1:${other.port} konnte nicht geöffnet werden\\.`));
  await other.close();
  await vi.waitFor(() => expect(reports.at(-1)).toBeNull());
  expect(await ping(other.port, 'jetzt')).toBe('jetzt');
});
