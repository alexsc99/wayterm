import net from 'net';
import { Duplex } from 'stream';
import { Client, ClientChannel, TcpConnectionDetails, AcceptConnection, RejectConnection } from 'ssh2';
import { PortForward } from '../../src/types';
import { SYSTEM_WORDS } from '../../src/utils/platform';

type OpenStream = (host: string, port: number, callback: (error: Error | undefined, stream?: Duplex) => void) => void;

const SOCKS_HANDSHAKE_TIMEOUT_MS = 30000;
const SOCKS_REPLY_SUCCEEDED = 0x00;
const SOCKS_REPLY_GENERAL_FAILURE = 0x01;
const SOCKS_REPLY_HOST_UNREACHABLE = 0x04;
const SOCKS_REPLY_COMMAND_NOT_SUPPORTED = 0x07;
const SOCKS_REPLY_ADDRESS_NOT_SUPPORTED = 0x08;

/** Pipes both directions. The end of one leaves the other open, an error tears down both. */
function pipeBoth(a: Duplex, b: Duplex): void {
  for (const [from, to] of [[a, b], [b, a]]) {
    from.on('error', () => to.destroy());
    // Nothing more can arrive, but the rest may still have to be written.
    from.on('close', () => to.end(() => to.destroy()));
    from.pipe(to);
  }
}

type SocksRequest =
  | { kind: 'incomplete' }
  | { kind: 'error'; reply: number }
  | { kind: 'connect'; host: string; port: number; length: number };

/** Parses a SOCKS5 request (VER CMD RSV ATYP DST.ADDR DST.PORT). */
function parseSocksRequest(buffer: Buffer): SocksRequest {
  if (buffer.length < 4) return { kind: 'incomplete' };
  if (buffer[0] !== 0x05) return { kind: 'error', reply: SOCKS_REPLY_GENERAL_FAILURE };
  if (buffer[1] !== 0x01) return { kind: 'error', reply: SOCKS_REPLY_COMMAND_NOT_SUPPORTED };
  let host: string;
  let offset: number;
  switch (buffer[3]) {
    case 0x01:
      if (buffer.length < 10) return { kind: 'incomplete' };
      host = Array.from(buffer.subarray(4, 8)).join('.');
      offset = 8;
      break;
    case 0x03: {
      if (buffer.length < 5) return { kind: 'incomplete' };
      const length = buffer[4];
      if (length === 0) return { kind: 'error', reply: SOCKS_REPLY_ADDRESS_NOT_SUPPORTED };
      if (buffer.length < 5 + length + 2) return { kind: 'incomplete' };
      host = buffer.subarray(5, 5 + length).toString('latin1');
      offset = 5 + length;
      break;
    }
    case 0x04: {
      if (buffer.length < 22) return { kind: 'incomplete' };
      const groups: string[] = [];
      for (let index = 4; index < 20; index += 2) groups.push(buffer.readUInt16BE(index).toString(16));
      host = groups.join(':');
      offset = 20;
      break;
    }
    default:
      return { kind: 'error', reply: SOCKS_REPLY_ADDRESS_NOT_SUPPORTED };
  }
  const port = buffer.readUInt16BE(offset);
  if (port === 0) return { kind: 'error', reply: SOCKS_REPLY_GENERAL_FAILURE };
  return { kind: 'connect', host, port, length: offset + 2 };
}

function socksReply(code: number): Buffer {
  return Buffer.from([0x05, code, 0x00, 0x01, 0, 0, 0, 0, 0, 0]);
}

/** Minimal SOCKS5 server side: no authentication, CONNECT only. */
function handleSocksConnection(socket: net.Socket, open: OpenStream): void {
  let buffer = Buffer.alloc(0);
  let greeted = false;
  socket.setTimeout(SOCKS_HANDSHAKE_TIMEOUT_MS, () => socket.destroy());
  socket.on('error', () => socket.destroy());

  const onData = (chunk: Buffer): void => {
    buffer = Buffer.concat([buffer, chunk]);
    if (!greeted) {
      if (buffer.length < 2) return;
      if (buffer[0] !== 0x05) {
        socket.destroy();
        return;
      }
      const methodCount = buffer[1];
      if (buffer.length < 2 + methodCount) return;
      const methods = buffer.subarray(2, 2 + methodCount);
      buffer = buffer.subarray(2 + methodCount);
      if (!methods.includes(0x00)) {
        socket.removeListener('data', onData);
        socket.end(Buffer.from([0x05, 0xff]));
        return;
      }
      greeted = true;
      socket.write(Buffer.from([0x05, 0x00]));
    }
    const request = parseSocksRequest(buffer);
    if (request.kind === 'incomplete') return;
    socket.removeListener('data', onData);
    socket.pause();
    if (request.kind === 'error') {
      socket.end(socksReply(request.reply));
      return;
    }
    const rest = buffer.subarray(request.length);
    buffer = Buffer.alloc(0);
    if (rest.length > 0) socket.unshift(rest);
    open(request.host, request.port, (error, stream) => {
      if (error || !stream) {
        if (!socket.destroyed) socket.end(socksReply(SOCKS_REPLY_HOST_UNREACHABLE));
        stream?.destroy();
        return;
      }
      if (socket.destroyed) {
        stream.destroy();
        return;
      }
      socket.setTimeout(0);
      socket.write(socksReply(SOCKS_REPLY_SUCCEEDED));
      pipeBoth(socket, stream);
    });
  };
  socket.on('data', onData);
}

function describeListenError(error: NodeJS.ErrnoException, address: string, port: number): string {
  switch (error.code) {
    case 'EADDRINUSE': return `Port ${address}:${port} ist bereits belegt.`;
    case 'EACCES': return `Keine Berechtigung für Port ${address}:${port}.`;
    case 'EADDRNOTAVAIL': return `Adresse ${address} ist auf ${SYSTEM_WORDS.thisComputer} nicht verfügbar.`;
    default: return `Port ${address}:${port} konnte nicht geöffnet werden: ${error.message}`;
  }
}

/**
 * Opens one port forward (-L/-R/-D). `report` gets null as soon as it works, or the reason why it does not (any more).
 * Returns the function that ends it together with everything that runs through it.
 */
export function openForward(client: Client, forward: PortForward, remoteRetryMs: number, report: (error: string | null) => void): () => void {
  const { type, bindAddress: address = '127.0.0.1', bindPort, targetHost = '', targetPort = 0 } = forward;
  const streams = new Set<Duplex>();
  let isClosed = false;
  let stopListening = (): void => {};

  const track = <T extends Duplex>(stream: T): T => {
    streams.add(stream);
    stream.once('close', () => streams.delete(stream));
    return stream;
  };

  const listen = (onConnection: (socket: net.Socket) => void): void => {
    // Half-open: a program may have sent everything and still wait for the answer.
    const server = net.createServer({ allowHalfOpen: true }, (socket) => onConnection(track(socket)));
    stopListening = () => server.close();
    server.on('error', (error: NodeJS.ErrnoException) => {
      if (!isClosed) report(server.listening ? `Weiterleitung unterbrochen: ${error.message}` : describeListenError(error, address, bindPort));
      server.close();
    });
    server.listen(bindPort, address, () => report(null));
  };

  const openStream = (source: net.Socket, host: string, port: number, callback: Parameters<OpenStream>[2]): void => {
    try {
      client.forwardOut(source.remoteAddress || '127.0.0.1', source.remotePort || 0, host, port, (error, channel: ClientChannel) => {
        callback(error, channel && track(channel));
      });
    } catch (error) {
      // ssh2 throws if the connection has just ended.
      callback(error as Error);
    }
  };

  const onServerConnection = (details: TcpConnectionDetails, accept: AcceptConnection<ClientChannel>, reject: RejectConnection): void => {
    // Meant for another forward on this connection. Two answers would end the whole connection.
    if (details.destPort !== bindPort || details.destIP !== address) return;
    if (isClosed) return reject();
    const refuse = (): void => reject();
    const socket = track(net.connect({ host: targetHost, port: targetPort, allowHalfOpen: true }));
    socket.on('error', () => {});
    socket.once('close', refuse);
    socket.once('connect', () => {
      socket.removeListener('close', refuse);
      pipeBoth(socket, track(accept()));
    });
  };

  const stopListeningOnServer = (): void => {
    try {
      // Without a callback ssh2 would not forget the port. Until then connections may still arrive and need an answer.
      client.unforwardIn(address, bindPort, (error) => {
        if (!error) client.removeListener('tcp connection', onServerConnection);
      });
    } catch {
      // The connection has ended, and the port with it.
    }
  };

  const listenOnServer = (): void => {
    const onReply = (error?: Error): void => {
      if (error) {
        if (isClosed) return;
        report(`Server-Port ${address}:${bindPort} konnte nicht geöffnet werden. Vielleicht ist er belegt, oder der Server erlaubt es nicht. Wayterm versucht es weiter.`);
        // The server may still hold the port for a former connection of ours that has broken down.
        const timer = setTimeout(listenOnServer, remoteRetryMs);
        stopListening = () => clearTimeout(timer);
        return;
      }
      client.on('tcp connection', onServerConnection);
      stopListening = stopListeningOnServer;
      if (isClosed) stopListening();
      else report(null);
    };
    try {
      client.forwardIn(address, bindPort, onReply);
    } catch (error) {
      onReply(error as Error);
    }
  };

  if (type === 'remote') {
    listenOnServer();
  } else if (type === 'dynamic') {
    listen((socket) => handleSocksConnection(socket, (host, port, callback) => openStream(socket, host, port, callback)));
  } else {
    listen((socket) => {
      socket.on('error', () => socket.destroy());
      socket.pause();
      openStream(socket, targetHost, targetPort, (_error, stream) => {
        if (stream && !socket.destroyed) {
          pipeBoth(socket, stream);
        } else {
          stream?.destroy();
          socket.destroy();
        }
      });
    });
  }

  return () => {
    isClosed = true;
    stopListening();
    for (const stream of streams) stream.destroy();
  };
}
