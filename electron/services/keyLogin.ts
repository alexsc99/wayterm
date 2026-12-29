import { AnyAuthMethod, ParsedKey, utils } from 'ssh2';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { SSHHost } from '../../src/types';
import { KEY_FILE_MISSING, PASSPHRASE_NEEDED } from '../../src/utils/credentials';
import { agentSocket } from './agentSocket';
import { AgentConnections, listAgentKeys, SingleKeyAgent } from './sshAgent';

const LOCKED_KEY_ERROR = /no passphrase|bad passphrase|bad decrypt/i;

function publicKeyFrom(content: string): Buffer | undefined {
  const openssh = /-----BEGIN OPENSSH PRIVATE KEY-----([^-]+)-----END/.exec(content);
  if (openssh) {
    const data = Buffer.from(openssh[1], 'base64');
    let offset = 'openssh-key-v1\0'.length;
    const readString = (): Buffer => {
      const start = offset + 4;
      offset = start + data.readUInt32BE(offset);
      return data.subarray(start, offset);
    };
    // Cipher, key derivation and its options, then the number of keys.
    for (let i = 0; i < 3; i++) readString();
    offset += 4;
    return readString();
  }
  const putty = /^Public-Lines: \d+\r?\n((?:[\w+/=]+\r?\n)+)/m.exec(content);
  if (putty) return Buffer.from(putty[1], 'base64');
  const parsed = utils.parseKey(content);
  return parsed instanceof Error ? undefined : parsed.getPublicSSH();
}

/**
 * Public key that belongs to a key file, without its passphrase. OpenSSH and PuTTY files contain it
 * in clear text; otherwise it comes from the .pub file. `keyPath` may be a public key itself.
 */
export function readPublicKey(keyPath: string): Buffer | undefined {
  for (const candidate of [keyPath, `${keyPath}.pub`]) {
    try {
      const key = publicKeyFrom(fs.readFileSync(candidate, 'utf8'));
      if (key) return key;
    } catch {
      // Missing, unreadable or damaged: try the next one
    }
  }
  return undefined;
}

function findKeyPath(host: SSHHost): string | undefined {
  const homeDir = process.env.HOME || os.homedir();
  if (host.keyPath) return host.keyPath.replace(/^~(?=$|[\\/])/, homeDir);
  if (host.authType !== 'key') return undefined;
  return ['id_ed25519', 'id_rsa', 'id_ecdsa']
    .map((name) => path.join(homeDir, '.ssh', name))
    .find((candidate) => fs.existsSync(candidate));
}

/** The private key of a file, otherwise the reason why it cannot be used. */
function readPrivateKey(keyPath: string, passphrase: string | undefined): ParsedKey | NodeJS.ErrnoException {
  try {
    const parsed = utils.parseKey(fs.readFileSync(keyPath), passphrase);
    if (parsed instanceof Error || parsed.isPrivateKey()) return parsed;
    return new Error('Die Datei enthält nur den öffentlichen Schlüssel');
  } catch (error) {
    return error as NodeJS.ErrnoException;
  }
}

/**
 * Keys a host can be entered with, one login attempt each. The agent is asked once, and only if it is needed.
 * Has to be closed at the end of the login.
 */
export class LoginKeys {
  private readonly agentSocket = agentSocket();
  private readonly agents: AgentConnections[] = [];
  private ownKey?: Promise<ParsedKey | undefined>;
  private agentKeys?: Promise<ParsedKey[]>;

  constructor(private readonly host: SSHHost) {}

  /** Key of the host: from its file or, if that cannot be opened, the same one from the agent. Fails if a key host has none. */
  async own(): Promise<AnyAuthMethod[]> {
    const key = await (this.ownKey ??= this.findOwnKey());
    return key ? [this.attempt(key)] : [];
  }

  /** All other keys of the agent. */
  async others(): Promise<AnyAuthMethod[]> {
    const own = await this.ownKey;
    const keys = await this.listAgent();
    return keys.filter((key) => !own?.getPublicSSH().equals(key.getPublicSSH())).map((key) => this.attempt(key));
  }

  /** Whether the host may be entered with a key at all. */
  async hasAny(): Promise<boolean> {
    return (await this.own()).length > 0 || (await this.others()).length > 0;
  }

  /** The agent may still be waiting for the user, who has given up. */
  close(): void {
    for (const agent of this.agents) agent.close();
  }

  private attempt(key: ParsedKey): AnyAuthMethod {
    const { username } = this.host;
    if (key.isPrivateKey()) return { type: 'publickey', username, key };
    const agent = new SingleKeyAgent(this.agentSocket!, key);
    this.agents.push(agent);
    return { type: 'agent', username, agent };
  }

  private listAgent(): Promise<ParsedKey[]> {
    return (this.agentKeys ??= this.agentSocket ? listAgentKeys(this.agentSocket) : Promise.resolve([]));
  }

  private async findOwnKey(): Promise<ParsedKey | undefined> {
    const { host } = this;
    const keyPath = findKeyPath(host);
    if (!keyPath) return undefined;
    const fileKey = readPrivateKey(keyPath, host.passphrase);
    if (!(fileKey instanceof Error)) return fileKey;

    const agentKeys = await this.listAgent();
    const publicKey = readPublicKey(keyPath);
    const agentKey = publicKey && agentKeys.find((candidate) => candidate.getPublicSSH().equals(publicKey));
    if (agentKey) return agentKey;

    // The key of a password host is only an extra; if the file is gone, another key of the agent may fit.
    const isMissing = fileKey.code === 'ENOENT';
    const hasOtherWay = !host.onlyOwnKey && (agentKeys.length > 0 || Boolean(host.password));
    if (host.authType !== 'key' || (isMissing && hasOtherWay)) return undefined;
    if (isMissing) throw new Error(`Die Schlüsseldatei ${keyPath} ${KEY_FILE_MISSING}`);
    if (LOCKED_KEY_ERROR.test(fileKey.message)) throw new Error(PASSPHRASE_NEEDED);
    throw new Error(`Der Schlüssel ${keyPath} kann nicht gelesen werden (${fileKey.message}). Wayterm kann ihn nur aus dem ssh-agent nutzen.`);
  }
}
