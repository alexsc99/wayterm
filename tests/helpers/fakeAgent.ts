import fs from 'fs';
import net from 'net';
import { AgentProtocol } from 'ssh2';
import type { ParsedKey } from 'ssh2';

export interface FakeAgent {
  /** How often somebody connected. */
  connections: number;
  stop: () => void;
}

/**
 * ssh-agent on `socketPath` that holds these private keys; with `null` it accepts connections and never answers. `confirmed`:
 * it signs only after that, like one that asks the user every time.
 */
export async function startFakeAgent(socketPath: string, keys: ParsedKey[] | null, confirmed?: Promise<void>): Promise<FakeAgent> {
  const sockets = new Set<net.Socket>();
  const agent: FakeAgent = {
    connections: 0,
    stop: () => {
      for (const socket of sockets) socket.destroy();
      server.close();
      fs.rmSync(socketPath, { force: true });
    },
  };
  const server = net.createServer((socket) => {
    agent.connections++;
    sockets.add(socket);
    socket.on('error', () => {});
    if (!keys) return;
    const protocol = new AgentProtocol(false);
    protocol.on('identities', (request) => protocol.getIdentitiesReply(request, keys));
    protocol.on('sign', async (request, publicKey, data, { hash }) => {
      if (confirmed) await confirmed;
      const key = keys.find((candidate) => candidate.getPublicSSH().equals(publicKey.getPublicSSH()));
      if (key) protocol.signReply(request, key.sign(data, hash));
      else protocol.failureReply(request);
    });
    socket.pipe(protocol).pipe(socket);
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return agent;
}
