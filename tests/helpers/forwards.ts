import net, { type AddressInfo } from 'net';
import { onTestFinished } from 'vitest';
import type { Connection, Session } from 'ssh2';
import type { PortForward } from '../../src/types';
import { allowForwarding, startSshServer, type TestServer } from './sshTestServer';

/** -R like OpenSSH: one listener per request, which ends with the connection. */
const allowRemoteForwarding = (client: Connection): void => {
  const listeners = new Map<string, net.Server>();
  client.on('request', (accept, reject, name, info) => {
    const { bindAddr, bindPort } = info as { bindAddr: string; bindPort: number };
    const id = `${bindAddr}:${bindPort}`;
    if (name === 'cancel-tcpip-forward') {
      listeners.get(id)?.close();
      listeners.delete(id);
      return accept?.();
    }
    const listener = net.createServer((socket) => {
      socket.on('error', () => {});
      client.forwardOut(bindAddr, bindPort, '127.0.0.1', socket.remotePort ?? 0, (error, channel) => {
        if (error) socket.destroy();
        else socket.pipe(channel).pipe(socket);
      });
    });
    listener.once('error', () => reject?.());
    listener.listen(bindPort, bindAddr, () => {
      listeners.set(id, listener);
      accept?.();
    });
  });
  client.on('close', () => listeners.forEach((listener) => listener.close()));
};

/** Terminal without any output. */
const silentShell = (session: Session): void => {
  session.on('pty', (accept) => accept());
  session.on('shell', (accept) => void accept().resume());
};

/** Server that allows every forward. */
export async function startForwardServer(options: Parameters<typeof startSshServer>[0] = {}): Promise<TestServer & {
  /** Connections that are open at the moment. */
  open: Set<Connection>;
  /** Successful logins so far. */
  logins: () => number;
}> {
  const open = new Set<Connection>();
  let logins = 0;
  const server = await startSshServer({
    session: silentShell,
    ...options,
    onClient: (client) => {
      open.add(client);
      client.on('close', () => open.delete(client));
      client.on('ready', () => logins++);
      allowForwarding(client);
      allowRemoteForwarding(client);
      options.onClient?.(client);
    },
  });
  onTestFinished(server.stop);
  return { ...server, open, logins: () => logins };
}

/** Local TCP server; returns its port. */
export async function listen(onConnection: (socket: net.Socket) => void, port = 0): Promise<{ port: number; close: () => Promise<void> }> {
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    socket.on('error', () => {});
    onConnection(socket);
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  onTestFinished(() => void server.close());
  return { port: (server.address() as AddressInfo).port, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

/** Sends everything back and ends when the other side does. */
export const startEcho = async (): Promise<number> => (await listen((socket) => socket.pipe(socket))).port;

export async function freePort(): Promise<number> {
  const { port, close } = await listen(() => {});
  await close();
  return port;
}

export const local = (id: string, bindPort: number, targetPort: number): PortForward =>
  ({ id, type: 'local', bindPort, targetHost: '127.0.0.1', targetPort });
export const remote = (id: string, bindPort: number, targetPort: number): PortForward =>
  ({ id, type: 'remote', bindPort, targetHost: '127.0.0.1', targetPort });

/** Sends `data`, ends its side like `nc -N` and returns everything that comes back. */
export const talk = (port: number, data: string | Buffer): Promise<string> => new Promise((resolve, reject) => {
  const socket = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true }, () => socket.end(data));
  let received = '';
  socket.on('data', (chunk) => { received += String(chunk); });
  socket.on('end', () => resolve(received));
  socket.on('error', reject);
});

/** The same without ending first: the server part of ssh2 has no half-closed channels. */
export const ping = (port: number, text: string): Promise<string> => new Promise((resolve, reject) => {
  const socket = net.connect(port, '127.0.0.1', () => socket.write(text));
  socket.on('data', (data) => {
    socket.destroy();
    resolve(String(data));
  });
  socket.on('error', reject);
  socket.on('close', () => reject(new Error('closed')));
});
