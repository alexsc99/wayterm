import { once } from 'events';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import type { Duplex } from 'stream';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { AgentProtocol, utils } from 'ssh2';
import type { ClientChannel, Connection, ParsedKey, ServerChannel, Session } from 'ssh2';
import { readPublicKey } from '../electron/services/keyLogin';
import { ABORT_MESSAGE } from '../electron/services/SshConnection';
import type { ConnectOptions, SshLinks } from '../electron/services/SshLinks';
import type { SSHHost } from '../src/types';
import { isAuthError, LOGIN_REJECTED, LOGIN_REQUIRED, PASSPHRASE_NEEDED } from '../src/utils/credentials';
import { startFakeAgent, type FakeAgent } from './helpers/fakeAgent';
import { testLinks } from './helpers/links';
import { newEd25519Key, socketOf, startSshServer, TEST_PASSWORD, testHost, type TestServer } from './helpers/sshTestServer';

vi.mock('electron', () => ({}));

const PASSPHRASE = 'geheim';
const parse = (content: string, passphrase?: string) => utils.parseKey(content, passphrase) as ParsedKey;
const newKey = () => parse(newEd25519Key());

/** Is $HOME and contains the key files and the socket of the agent. */
let dir: string;
let links: SshLinks;
let agent: FakeAgent | null = null;
let server: TestServer | null = null;
/** Public keys that the server was offered. */
let offered: string[];

const file = (name: string) => path.join(dir, name);
/** Encrypted key file as ssh-keygen writes it, but with a cheap key derivation. */
function writeLockedKey(name: string): ParsedKey {
  for (;;) {
    const { private: content, public: publicKey } = utils.generateKeyPairSync('ed25519', { passphrase: PASSPHRASE, cipher: 'aes256-ctr', rounds: 1 });
    const key = utils.parseKey(content, PASSPHRASE);
    if (key instanceof Error) continue;
    fs.writeFileSync(file(name), content);
    fs.writeFileSync(file(`${name}.pub`), `${publicKey} ich@mac\n`);
    return key;
  }
}
/** File of PuTTY in its current format; the private part cannot be read here. */
const puttyFile = (key: ParsedKey, lineBreak = '\n') => {
  const lines = key.getPublicSSH().toString('base64').match(/.{1,64}/g)!;
  return ['PuTTY-User-Key-File-3: ssh-ed25519', 'Encryption: aes256-cbc', 'Comment: ich', `Public-Lines: ${lines.length}`, ...lines, 'Key-Derivation: Argon2id', 'Private-Lines: 1', 'AAAA', ''].join(lineBreak);
};
const startAgent = async (keys: ParsedKey[] | null) => {
  agent = await startFakeAgent(file('agent'), keys);
  vi.stubEnv('SSH_AUTH_SOCK', file('agent'));
};
/** Server that lets in this key or the test password. */
const startServer = async (key?: ParsedKey, onOffer = () => {}, delayMs = 0) => {
  server = await startSshServer({
    auth: (ctx) => {
      if (ctx.method === 'publickey') {
        if (!ctx.signature) {
          offered.push(ctx.key.data.toString('base64'));
          onOffer();
        }
        if (key?.getPublicSSH().equals(ctx.key.data) && (!ctx.signature || key.verify(ctx.blob!, ctx.signature, ctx.hashAlgo))) return void setTimeout(() => ctx.accept(), delayMs);
      } else if (ctx.method === 'password' && ctx.password === TEST_PASSWORD) return ctx.accept();
      ctx.reject(['publickey', 'password']);
    },
  });
  return server.port;
};
const keyHost = (port: number, overrides: Partial<SSHHost> = {}) => testHost(port, { authType: 'key', password: undefined, keyPath: file('schluessel'), ...overrides });
const login = (host: SSHHost, options?: ConnectOptions): Promise<string> =>
  links.connect(host, options).then(() => 'connected', (error: Error) => error.message);

beforeEach(() => {
  // Short, because a socket path is limited to about 104 characters.
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-'));
  offered = [];
  vi.stubEnv('HOME', dir);
  vi.stubEnv('SSH_AUTH_SOCK', undefined);
  ({ links } = testLinks());
});
afterEach(() => {
  vi.useRealTimers();
  links.closeAll();
  server?.stop();
  agent?.stop();
  server = null;
  agent = null;
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('login with a key file', () => {
  it('does not need the agent if the file can be read', async () => {
    await startAgent([newKey()]);
    const lockedKey = writeLockedKey('schluessel');
    expect(await login(keyHost(await startServer(lockedKey), { passphrase: PASSPHRASE }))).toBe('connected');
    server!.stop();

    const standardKey = newEd25519Key();
    fs.mkdirSync(file('.ssh'));
    fs.writeFileSync(file('.ssh/id_ed25519'), standardKey);
    expect(await login(keyHost(await startServer(parse(standardKey)), { keyPath: undefined }))).toBe('connected');
    expect(agent!.connections).toBe(0);
    expect(offered).toHaveLength(2);
  });

  it.each([
    ['there is no passphrase', undefined],
    ['the passphrase is wrong', 'falsch'],
  ])('uses the same key from the agent if %s, and offers no other one', async (_case, passphrase) => {
    const key = writeLockedKey('schluessel');
    await startAgent([newKey(), newKey(), key]);
    expect(await login(keyHost(await startServer(key), { passphrase }))).toBe('connected');
    expect(offered).toEqual([key.getPublicSSH().toString('base64')]);
  });

  it.each([
    ['does not hold the key', async () => startAgent([newKey()])],
    ['is not running', async () => vi.stubEnv('SSH_AUTH_SOCK', file('niemand'))],
    ['does not exist', async () => {}],
  ])('asks for the passphrase before it connects if the agent %s', async (_case, prepare) => {
    writeLockedKey('schluessel');
    await prepare();
    // Nobody listens there.
    expect(await login(keyHost(1))).toBe(PASSPHRASE_NEEDED);
    expect(await login(keyHost(1), { automatic: true })).toBe(LOGIN_REQUIRED);
  });

  it('does not wait forever for an agent that does not answer', async () => {
    writeLockedKey('schluessel');
    await startAgent(null);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const result = login(keyHost(1));
    await vi.advanceTimersByTimeAsync(5000);
    expect(await result).toBe(PASSPHRASE_NEEDED);
  });

  it('is only an extra for a password host', async () => {
    writeLockedKey('schluessel');
    const host = testHost(await startServer(), { keyPath: file('schluessel') });
    expect(await login(host)).toBe('connected');
    expect(await login({ ...host, password: 'falsch' })).toBe(LOGIN_REJECTED);
  });
});

describe('login without a usable key file', () => {
  it.each([
    ['only the public key is left', 'schluessel'],
    ['the public key was chosen', 'schluessel.pub'],
    ['it comes from PuTTY', 'schluessel.ppk'],
  ])('finds the key in the agent if %s', async (_case, name) => {
    const key = writeLockedKey('schluessel');
    fs.rmSync(file('schluessel'));
    fs.writeFileSync(file('schluessel.ppk'), puttyFile(key));
    await startAgent([newKey(), key]);
    expect(await login(keyHost(await startServer(key), { keyPath: file(name) }))).toBe('connected');
    expect(offered).toHaveLength(1);
  });

  it('tries the keys of the agent if nothing is left of the file', async () => {
    const key = newKey();
    await startAgent([newKey(), key]);
    expect(await login(keyHost(await startServer(key)))).toBe('connected');
    expect(offered).toHaveLength(2);
  });

  it('names the file if there is no agent either', async () => {
    expect(await login(keyHost(1))).toBe(`Die Schlüsseldatei ${file('schluessel')} gibt es nicht, und der ssh-agent hält keinen Schlüssel.`);
  });

  it.each([
    ['has an unknown format', () => '-----BEGIN ENCRYPTED PRIVATE KEY-----\nMIIB\n-----END ENCRYPTED PRIVATE KEY-----\n', 'Unsupported key format'],
    ['is only the public key', () => fs.readFileSync(file('anderer.pub')), 'Die Datei enthält nur den öffentlichen Schlüssel'],
  ])('says why the file cannot be used if it %s', async (_case, content, reason) => {
    writeLockedKey('anderer');
    fs.writeFileSync(file('schluessel'), content());
    const message = await login(keyHost(1));
    expect(message).toBe(`Der Schlüssel ${file('schluessel')} kann nicht gelesen werden (${reason}). Wayterm kann ihn nur aus dem ssh-agent nutzen.`);
    // A passphrase would not help.
    expect(isAuthError(message)).toBe(false);
  });
});

describe('the agent', () => {
  it('is not asked for a password host unless the password is refused', async () => {
    const key = newKey();
    await startAgent([newKey(), key]);
    const host = testHost(await startServer(key));
    expect(await login(host)).toBe('connected');
    expect(agent!.connections).toBe(0);
    expect(await login({ ...host, password: 'falsch' })).toBe('connected');
    expect(offered).toHaveLength(2);
  });

  it('may refuse to sign, then the next method is tried', async () => {
    const key = writeLockedKey('schluessel');
    const keys = [key];
    await startAgent(keys);
    const port = await startServer(key, () => keys.pop());
    expect(await login(keyHost(port, { password: TEST_PASSWORD }))).toBe('connected');
    keys.push(key);
    expect(await login(keyHost(port))).toBe(LOGIN_REJECTED);
    expect(offered).toHaveLength(2);
  });

  it('may wait for a fingerprint, so a slow login has needed the user, unlike one with a key file', async () => {
    const content = newEd25519Key();
    const key = parse(content);
    await startAgent([key]);
    const host = keyHost(await startServer(key, undefined, 100));
    const connect = async () => {
      ({ links } = testLinks(undefined, { timing: { personMs: 50 } }));
      const { neededUser } = await links.connect(host);
      links.closeAll();
      return neededUser;
    };
    expect(await connect()).toBe(true);
    fs.writeFileSync(file('schluessel'), content);
    expect(await connect()).toBe(false);
  });

  it('may wait for a fingerprint until the user gives up', async () => {
    const key = newKey();
    const signing = Promise.withResolvers<net.Socket>();
    const patientAgent = net.createServer((socket) => {
      const requests = new AgentProtocol(false);
      requests.on('identities', (request) => requests.getIdentitiesReply(request, [key]));
      requests.on('sign', () => signing.resolve(socket));
      socket.pipe(requests).pipe(socket);
    }).listen(file('agent'));
    onTestFinished(() => void patientAgent.close());
    vi.stubEnv('SSH_AUTH_SOCK', file('agent'));
    const tab = new AbortController();
    const result = login(keyHost(await startServer(key), { keyPath: undefined }), { signal: tab.signal });
    const socket = await signing.promise;
    tab.abort();
    expect(await result).toBe(ABORT_MESSAGE);
    await once(socket, 'close');
  });

  it('may be gone, then a refused key is only a refused login', async () => {
    vi.stubEnv('SSH_AUTH_SOCK', file('niemand'));
    fs.writeFileSync(file('schluessel'), newEd25519Key());
    expect(await login(keyHost(await startServer()))).toBe(LOGIN_REJECTED);
  });
});

describe('public key of a key file', () => {
  it('is read without the passphrase', () => {
    const key = writeLockedKey('schluessel');
    fs.rmSync(file('schluessel.pub'));
    expect(readPublicKey(file('schluessel'))).toEqual(key.getPublicSSH());
    for (const lineBreak of ['\n', '\r\n']) {
      fs.writeFileSync(file('schluessel.ppk'), puttyFile(key, lineBreak));
      expect(readPublicKey(file('schluessel.ppk'))).toEqual(key.getPublicSSH());
    }
  });

  it('comes from the .pub file for other formats and is missing for damaged files', () => {
    const key = writeLockedKey('schluessel');
    fs.writeFileSync(file('schluessel'), '-----BEGIN ENCRYPTED PRIVATE KEY-----\nMIIB\n-----END ENCRYPTED PRIVATE KEY-----\n');
    expect(readPublicKey(file('schluessel'))).toEqual(key.getPublicSSH());
    fs.writeFileSync(file('kaputt'), '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEA\n-----END OPENSSH PRIVATE KEY-----\n');
    expect(readPublicKey(file('kaputt'))).toBeUndefined();
    expect(readPublicKey(file('fehlt'))).toBeUndefined();
  });
});

describe('agent forwarding', () => {
  /** Starts a program on the server that wants to use the agent; the returned function counts its keys. */
  async function openAgent(connection: Connection): Promise<() => Promise<number>> {
    const { _chanMgr: channels, _protocol: protocol } = connection as unknown as {
      _chanMgr: { add: (callback: unknown) => number };
      _protocol: { openssh_authAgent: (channel: number, windowSize: number, packetSize: number) => void };
    };
    const channel = await new Promise<Duplex>((resolve, reject) => {
      const onOpen = (error: Error | undefined, opened: Duplex) => (error ? reject(error) : resolve(opened));
      protocol.openssh_authAgent(channels.add(Object.assign(onOpen, { type: 'auth-agent@openssh.com' })), 2 ** 21, 2 ** 15);
    });
    const requests = new AgentProtocol(true);
    channel.pipe(requests).pipe(channel);
    return () => new Promise((resolve, reject) => {
      requests.getIdentities((error, keys) => (error ? reject(error) : resolve(keys!.length)));
    });
  }
  const answerTo = (countKeys: () => Promise<number>) =>
    Promise.race([countKeys(), new Promise((resolve) => setTimeout(resolve, 100, 'no answer'))]);

  /** Terminal whose server knows the agent, which holds two keys. `shell` is its other end. */
  async function openTerminal() {
    await startAgent([newKey(), newKey()]);
    let connection!: Connection;
    let shell!: ServerChannel;
    server = await startSshServer({
      onClient: (client) => {
        connection = client;
      },
      session: (session: Session) => {
        session.on('auth-agent', (accept) => accept?.());
        session.on('shell', (accept) => {
          shell = accept();
        });
      },
    });
    const { link, session } = await links.openSession<ClientChannel>(testHost(server.port), {}, (client, done) => client.shell(false, { agentForward: true }, done));
    return { connection, shell, link, session };
  }

  it('works as long as a terminal that wants it is open, not as long as the connection', async () => {
    const { connection, link } = await openTerminal();
    const terminals = [link.another(), link.another()];
    await expect(openAgent(connection)).rejects.toThrow('Channel open failure');

    const [stopForwarding] = terminals.map((terminal) => terminal.forwardAgent());
    const countKeys = await openAgent(connection);
    expect(await countKeys()).toBe(2);
    stopForwarding();
    stopForwarding();
    expect(await countKeys()).toBe(2);

    terminals[1].close();
    // Too late: the link has been given back.
    terminals[1].forwardAgent();
    await expect(openAgent(connection)).rejects.toThrow('Channel open failure');
    expect(await answerTo(countKeys)).toBe('no answer');
    expect(link.isShared()).toBe(true);
  });

  it('is over for a program that reaches for the agent in the moment in which the last terminal closes', async () => {
    const { connection, shell, link, session } = await openTerminal();
    link.forwardAgent();
    session.on('close', link.close).resume();
    // The connection itself goes on.
    link.another();
    const socket = socketOf(connection);
    socket.cork();
    const program = openAgent(connection);
    shell.close();
    socket.uncork();
    expect(await answerTo(await program)).toBe('no answer');
  });
});
