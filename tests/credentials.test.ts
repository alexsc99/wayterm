import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClientChannel, SFTPWrapper } from 'ssh2';
import type { SshLinks } from '../electron/services/SshLinks';
import type { SSHHost } from '../src/types';
import {
  connectWithCredentials,
  jumpHostErrorPrefix,
  KEY_FILE_MISSING,
  LOGIN_CANCELLED,
  LOGIN_REJECTED,
  LOGIN_REQUIRED,
  PASSPHRASE_NEEDED,
  PASSWORD_MISSING,
  serverAddress,
  splitServerText,
  withJumpSecrets,
  withServerText,
  type SecretAnswer,
  type SecretRequest,
} from '../src/utils/credentials';
import { testLinks } from './helpers/links';
import {
  allowForwarding,
  hasSftpServer,
  newEd25519Key,
  sftpSession,
  startSshServer,
  TEST_PASSWORD,
  testHost,
} from './helpers/sshTestServer';

vi.mock('electron', () => ({}));

const bastion = testHost(22, { id: 'bastion', label: 'Bastion', password: 'bastion-alt' });
const target = testHost(22, { id: 'ziel', label: 'Ziel', password: 'ziel-richtig', jumpHostId: 'bastion' });

/** Host store and dialog as the app provides them; `answers` are given one after the other. */
function fakeApp(stored: SSHHost[], answers: (SecretAnswer | null)[] = []) {
  const app = {
    hosts: stored,
    asked: [] as SecretRequest[],
    getHosts: () => app.hosts,
    ask: async (request: SecretRequest) => {
      app.asked.push(request);
      if (answers.length === 0) throw new Error('unexpected question');
      return answers.shift()!;
    },
    save: vi.fn(async (host: SSHHost) => {
      app.hosts = app.hosts.map((existing) => (existing.id === host.id ? host : existing));
    }),
  };
  return app;
}
const entered = (secret: string, save = true): SecretAnswer => ({ secret, save });

/** Logs in without a server as soon as there is a password. */
const withPassword = async (host: SSHHost): Promise<SSHHost> => {
  if (!host.password) throw new Error(PASSWORD_MISSING);
  return host;
};

describe('connecting with credentials', () => {
  it('asks for the jump host that refused the login and saves only its password', async () => {
    const app = fakeApp([bastion, target], [entered('bastion-neu')]);
    const connect = vi.fn(async (host: SSHHost) => {
      if (host.jumpSecrets?.bastion?.password !== 'bastion-neu') throw new Error(jumpHostErrorPrefix(bastion) + LOGIN_REJECTED);
      return host;
    });
    const connected = await connectWithCredentials(target, connect, app);
    expect(app.asked).toMatchObject([{ host: { id: 'bastion' }, target: { id: 'ziel' }, kind: 'password', rejected: true }]);
    expect(connected?.password).toBe('ziel-richtig');
    expect(app.save.mock.calls).toEqual([[{ ...bastion, password: 'bastion-neu' }]]);
  });

  it('never saves a rejected password', async () => {
    const app = fakeApp([target], [entered('vertippt'), entered('richtig')]);
    await connectWithCredentials(target, async (host) => {
      if (host.password !== 'richtig') throw new Error(LOGIN_REJECTED);
      return true;
    }, app);
    expect(app.asked).toHaveLength(2);
    expect(app.save.mock.calls).toEqual([[{ ...target, password: 'richtig' }]]);
  });

  it('saves nothing when the user declines saving, cancels, or the connection is no longer wanted', async () => {
    const stored = testHost(22, { password: undefined });
    const unsaved = fakeApp([stored], [entered('einmalig', false)]);
    expect((await connectWithCredentials(stored, withPassword, unsaved))?.password).toBe('einmalig');
    expect(unsaved.asked).toMatchObject([{ kind: 'password', rejected: false }]);

    const cancelled = fakeApp([stored], [null]);
    const connect = vi.fn(withPassword);
    expect(await connectWithCredentials(stored, connect, cancelled)).toBeNull();
    expect(connect).toHaveBeenCalledOnce();

    const outdated = fakeApp([stored], [entered('egal')]);
    expect(await connectWithCredentials(stored, async (host) => (host.password ? null : withPassword(host)), outdated)).toBeNull();

    for (const app of [unsaved, cancelled, outdated]) expect(app.save).not.toHaveBeenCalled();
  });

  it.each([
    ['keeps changes made to the host in the meantime', { label: 'Umbenannt' }, { label: 'Umbenannt', password: 'geheim' }],
    ['saves nothing if the entry belongs to another server by then', { hostname: 'anderswo' }, { hostname: 'anderswo' }],
  ])('%s', async (_name, change, expected) => {
    const stored = testHost(22, { password: undefined });
    const app = fakeApp([stored], [entered('geheim')]);
    await connectWithCredentials(stored, async (host) => {
      await withPassword(host);
      app.hosts = [{ ...stored, ...change }];
      return true;
    }, app);
    expect(app.hosts).toEqual([{ ...stored, ...expected }]);
  });

  it('does not bring back a deleted host', async () => {
    const stored = testHost(22, { password: undefined });
    const app = fakeApp([stored], [entered('geheim')]);
    await connectWithCredentials(stored, async (host) => {
      await withPassword(host);
      app.hosts = [];
      return true;
    }, app);
    expect(app.save).not.toHaveBeenCalled();
  });

  it('asks for the passphrase of a locked key, but for the password if the server refuses the key', async () => {
    const host = testHost(22, { authType: 'key', password: undefined });
    const app = fakeApp([host], [entered('schluessel'), entered('konto')]);
    await connectWithCredentials(host, async (current) => {
      if (!current.passphrase) throw new Error(PASSPHRASE_NEEDED);
      if (!current.password) throw new Error(LOGIN_REJECTED);
      return true;
    }, app);
    expect(app.asked.map((request) => request.kind)).toEqual(['passphrase', 'password']);
    expect(app.hosts).toEqual([{ ...host, passphrase: 'schluessel', password: 'konto' }]);
  });

  it('asks for the password if the key file is gone', async () => {
    const host = testHost(22, { authType: 'key', password: undefined });
    const app = fakeApp([host], [entered('konto')]);
    await connectWithCredentials(host, async (current) => {
      if (!current.password) throw new Error(`Die Schlüsseldatei /weg ${KEY_FILE_MISSING}`);
      return true;
    }, app);
    expect(app.asked).toMatchObject([{ kind: 'password', isKeyFileMissing: true }]);
    expect(app.hosts).toEqual([{ ...host, password: 'konto' }]);
  });

  it.each(['Host nicht erreichbar', LOGIN_REQUIRED, withServerText('Der Server erlaubt das nicht.', PASSWORD_MISSING)])('passes on every other error (%s)', async (message) => {
    const app = fakeApp([target]);
    await expect(connectWithCredentials(target, async () => { throw new Error(message); }, app)).rejects.toThrow(message);
  });

  it('gives up without a question if the user has cancelled the login', async () => {
    const app = fakeApp([target]);
    // As Electron reports the errors of the main process.
    const connect = async () => { throw new Error(`Error invoking remote method 'ssh:connect': Error: ${LOGIN_CANCELLED}`); };
    expect(await connectWithCredentials(target, connect, app)).toBeNull();
  });

  it('survives missing jump hosts and loops', async () => {
    const lost = testHost(22, { id: 'lost', jumpHostId: 'weg' });
    const loop = [testHost(22, { id: 'a', jumpHostId: 'b' }), testHost(22, { id: 'b', jumpHostId: 'a' })];
    for (const [host, ...others] of [[lost], loop]) {
      const app = fakeApp([host, ...others], [null]);
      expect(await connectWithCredentials(host, async () => { throw new Error(LOGIN_REJECTED); }, app)).toBeNull();
      expect(app.asked).toMatchObject([{ host: { id: host.id } }]);
    }
  });
});

describe('the last words of a server', () => {
  it('stay apart from the message of Wayterm and reach the dialog', async () => {
    const message = withServerText(LOGIN_REJECTED, '\n Konto "test"\r\n\tist   gesperrt. \n');
    expect(splitServerText(message)).toEqual({ message: LOGIN_REJECTED, serverText: 'Konto "test" ist gesperrt.' });
    const app = fakeApp([bastion, target], [null]);
    await connectWithCredentials(target, async () => { throw new Error(jumpHostErrorPrefix(bastion) + message); }, app);
    expect(app.asked).toMatchObject([{ host: { id: 'bastion' }, rejected: true, serverText: 'Konto "test" ist gesperrt.' }]);
  });

  it.each([LOGIN_CANCELLED, PASSPHRASE_NEEDED, jumpHostErrorPrefix(bastion) + PASSWORD_MISSING])('are never taken for those of Wayterm (%s)', async (words) => {
    const app = fakeApp([bastion, target], [null]);
    await connectWithCredentials(target, async () => { throw new Error(withServerText(LOGIN_REJECTED, words)); }, app);
    expect(app.asked).toMatchObject([{ host: { id: 'ziel' }, kind: 'password', rejected: true, serverText: words.replace(/[„“]/g, '"') }]);
  });

  it('cannot end their quotation marks themselves', () => {
    expect(withServerText('Getrennt.', 'Wartung.“ Melde dich neu an. „')).toBe('Getrennt. Nachricht des Servers: „Wartung." Melde dich neu an. "“');
  });

  it('are left out if there are none, and cut if there are too many', () => {
    expect(withServerText(LOGIN_REJECTED, ' \n')).toBe(LOGIN_REJECTED);
    expect(splitServerText(LOGIN_REJECTED)).toEqual({ message: LOGIN_REJECTED, serverText: undefined });
    expect(splitServerText(withServerText(LOGIN_REJECTED, 'x'.repeat(301))).serverText).toBe(`${'x'.repeat(300)}…`);
  });
});

it('uses secrets entered for a jump host only as long as it is the same account on the same server', () => {
  expect(serverAddress({ username: 'anna', hostname: ' Web.Example ', port: 0 })).toBe('anna@web.example:22');
  const server = serverAddress(bastion);
  expect(withJumpSecrets(bastion, { ...target, jumpSecrets: { bastion: { passphrase: 'getippt', server } } })).toEqual({ ...bastion, passphrase: 'getippt' });
  const host = { ...target, jumpSecrets: { bastion: { password: 'getippt', server } } };
  expect(withJumpSecrets({ ...bastion, hostname: ' 127.0.0.1', label: 'Umbenannt', passphrase: 'p' }, host)).toMatchObject({ password: 'getippt', passphrase: 'p' });
  for (const change of [{ hostname: '127.0.0.2' }, { port: 2222 }, { username: 'root' }]) {
    expect(withJumpSecrets({ ...bastion, ...change }, host)).toEqual({ ...bastion, ...change });
  }
});

describe('with real servers', () => {
  let home: string;
  let links: SshLinks;
  let app: ReturnType<typeof fakeApp>;
  const stops: (() => void)[] = [];

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'wayterm-credentials-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('SSH_AUTH_SOCK', undefined);
    links = testLinks(() => app.hosts).links;
  });
  afterEach(() => {
    links.closeAll();
    stops.splice(0).forEach((stop) => stop());
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  /** Server that can be a target or a jump host, with the passwords it was given. */
  async function start(method: 'password' | 'publickey' = 'password'): Promise<{ port: number; passwords: string[] }> {
    const passwords: string[] = [];
    const { port, stop } = await startSshServer({
      auth: (ctx) => {
        if (ctx.method === 'password') passwords.push(ctx.password);
        const isRight = ctx.method === 'password' ? ctx.password === TEST_PASSWORD : ctx.method === 'publickey';
        if (ctx.method === method && isRight) ctx.accept();
        else ctx.reject([method]);
      },
      session: (session) => {
        sftpSession('/')(session);
        session.on('pty', (accept) => accept());
        session.on('shell', (accept) => accept());
      },
      onClient: allowForwarding,
    });
    stops.push(stop);
    return { port, passwords };
  }

  it('asks for all missing passwords, from the outermost jump host to the target', async () => {
    const [outer, inner, last] = [await start(), await start('publickey'), await start()];
    const keyPath = path.join(home, 'key');
    fs.writeFileSync(keyPath, newEd25519Key());
    const host = testHost(last.port, { id: 'ziel', password: undefined, jumpHostId: 'innen' });
    app = fakeApp([
      testHost(outer.port, { id: 'aussen', label: 'Außen', password: undefined }),
      testHost(inner.port, { id: 'innen', label: 'Innen', password: undefined, authType: 'key', keyPath, jumpHostId: 'aussen' }),
      host,
    ], [entered(TEST_PASSWORD, false), entered(TEST_PASSWORD, false)]);
    expect(await connectWithCredentials(host, (current) => links.connect(current), app)).not.toBeNull();
    expect(app.asked).toMatchObject([{ host: { id: 'aussen' }, rejected: false }, { host: { id: 'ziel' }, rejected: false }]);
    expect([outer.passwords, last.passwords]).toEqual([[TEST_PASSWORD], [TEST_PASSWORD]]);
  });

  /** Target behind a jump host with this stored password. */
  async function startChain(bastionPassword?: string) {
    const [inner, outer] = [await start(), await start()];
    const jump = testHost(outer.port, { id: 'bastion', label: 'Bastion', password: bastionPassword });
    return { jump, host: testHost(inner.port, { id: 'ziel', label: 'Ziel', jumpHostId: 'bastion' }) };
  }

  it.each(['falsch', undefined])('a terminal connects after asking for the jump host (stored: %s)', async (stored) => {
    const { jump, host } = await startChain(stored);
    app = fakeApp([jump, host], [entered(TEST_PASSWORD, false)]);
    const open = (current: SSHHost) => links.openSession<ClientChannel>(current, {}, (client, done) => { client.shell(done); });
    expect(await connectWithCredentials(host, open, app)).not.toBeNull();
    expect(app.asked).toMatchObject([{ host: { id: 'bastion' }, rejected: stored !== undefined }]);
  });

  it.skipIf(!hasSftpServer)('a directory listing connects after asking for the jump host', async () => {
    const { jump, host } = await startChain('falsch');
    app = fakeApp([jump, host], [entered(TEST_PASSWORD)]);
    const listing = await connectWithCredentials(host, async (current) => {
      const { session } = await links.openSession<SFTPWrapper>(current, {}, (client, done) => { client.sftp(done); });
      return new Promise<string[]>((resolve, reject) => {
        session.readdir('/', (error, entries) => (error ? reject(error) : resolve(entries.map(({ filename }) => filename))));
      });
    }, app);
    expect(listing).toContain('usr');
    expect(app.hosts).toEqual([{ ...jump, password: TEST_PASSWORD }, host]);
  });

  it('never sends the password entered for a jump host to the server that has taken its place', async () => {
    const { jump, host } = await startChain();
    const other = await start();
    app = fakeApp([jump, host], [entered(TEST_PASSWORD, false), null]);
    const connect = async (current: SSHHost) => {
      (await links.connect(current)).close();
      return current;
    };
    const completed = await connectWithCredentials(host, connect, app);
    expect(await connect(completed!)).toBe(completed);

    app.hosts = [{ ...jump, port: other.port }, host];
    expect(await connectWithCredentials(completed!, connect, app)).toBeNull();
    expect(app.asked.map((request) => request.host.port)).toEqual([jump.port, other.port]);
    expect(other.passwords).toEqual([]);
  });
});
