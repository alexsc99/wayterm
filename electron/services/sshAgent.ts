import { OpenSSHAgent, ParsedKey } from 'ssh2';
import { Duplex } from 'stream';

/** Listing keys needs no confirmation by the user, so an agent that takes longer than this hangs. */
const LIST_TIMEOUT_MS = 5000;

/** Agent that knows its open connections. One that waits for the user would keep them as long as it likes. */
export class AgentConnections extends OpenSSHAgent {
  private readonly streams = new Set<Duplex>();

  override getStream(callback: (error?: Error | null, stream?: Duplex) => void): void {
    super.getStream((error, stream) => {
      if (stream) {
        this.streams.add(stream);
        stream.once('close', () => this.streams.delete(stream));
      }
      callback(error, stream);
    });
  }

  close(): void {
    for (const stream of this.streams) stream.destroy();
  }
}

/** Offers a single key of the agent. With several, ssh2 goes on offering them after the server has accepted one as first factor. */
export class SingleKeyAgent extends AgentConnections {
  constructor(socketPath: string, private readonly key: ParsedKey) {
    super(socketPath);
  }

  override getIdentities(callback: Parameters<OpenSSHAgent['getIdentities']>[0]): void {
    callback(undefined, [this.key]);
  }
}

/** Keys the agent holds; empty if it is not running or does not answer. */
export function listAgentKeys(socketPath: string): Promise<ParsedKey[]> {
  return new Promise((resolve) => {
    const agent = new AgentConnections(socketPath);
    const timer = setTimeout(() => {
      agent.close();
      resolve([]);
    }, LIST_TIMEOUT_MS);
    agent.getIdentities((error, keys) => {
      clearTimeout(timer);
      resolve(error ? [] : (keys as ParsedKey[]));
    });
  });
}

/**
 * Agent for forwarding. Once a terminal has requested it, server and ssh2 forward the agent for the whole
 * connection, so this one only answers while such a terminal is open.
 */
export class ForwardedAgent extends AgentConnections {
  private terminals = 0;

  override getStream(callback: (error?: Error | null, stream?: Duplex) => void): void {
    if (this.terminals === 0) {
      callback(new Error('No terminal with agent forwarding is open'));
      return;
    }
    super.getStream((error, stream) => {
      // The last terminal may have been closed in the meantime.
      if (this.terminals === 0) this.close();
      callback(error, stream);
    });
  }

  /** For a terminal that forwards the agent. The returned function has to be called once when it ends. */
  attach(): () => void {
    this.terminals++;
    return () => {
      this.terminals--;
      if (this.terminals === 0) this.close();
    };
  }
}
