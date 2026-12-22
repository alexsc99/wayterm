import { afterEach, describe, expect, it, vi } from 'vitest';
import { SSHService } from '../electron/services/SSHService';
import { SFTPService } from '../electron/services/SFTPService';
import type { SSHHost } from '../src/types';
import {
  connectWithCredentials,
  findMissingPassword,
  jumpHostErrorPrefix,
  type SecretAnswer,
  type SecretRequest,
} from '../src/utils/credentials';
import {
  allowForwarding,
  hasSftpServer,
  recordingWindow,
  sftpSession,
  startSshServer,
  TEST_PASSWORD,
  testHost,
  trustAllHostKeys,
  type TestServer,
} from './helpers/sshTestServer';

vi.mock('electron', () => ({}));

const REJECTED = 'Authentifizierung fehlgeschlagen: Der Server hat die Anmeldedaten abgelehnt.';
const PASSPHRASE = 'Authentifizierung fehlgeschlagen: Passphrase für privaten Schlüssel erforderlich oder ungültig.';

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

describe('missing passwords', () => {
  it('are found on the target and, before it, on its jump hosts', () => {
    const outer = testHost(22, { id: 'aussen', password: undefined });
    const inner = testHost(22, { id: 'innen', password: undefined, jumpHostId: 'aussen' });
    const host = testHost(22, { id: 'ziel', password: undefined, jumpHostId: 'innen' });
    const hosts = [host, inner, outer];
    expect(findMissingPassword(host, hosts)?.host.id).toBe('aussen');
    const first = { ...host, jumpSecrets: { aussen: { password: 'a' } } };
    expect(findMissingPassword(first, hosts)?.host.id).toBe('innen');
    const second = { ...host, jumpSecrets: { aussen: { password: 'a' }, innen: { password: 'b' } } };
    expect(findMissingPassword(second, hosts)?.host.id).toBe('ziel');
    expect(findMissingPassword({ ...second, password: 'c' }, hosts)).toBeNull();
  });

  it('do not concern hosts with a key, and survive broken references', () => {
    expect(findMissingPassword(testHost(22, { authType: 'key', password: undefined }), [])).toBeNull();
    expect(findMissingPassword(testHost(22, { jumpHostId: 'weg' }), [])).toBeNull();
    const a = testHost(22, { id: 'a', jumpHostId: 'b' });
    const b = testHost(22, { id: 'b', jumpHostId: 'a' });
    expect(findMissingPassword(a, [a, b])).toBeNull();
  });
});

describe('connecting with credentials', () => {
  it('asks for the jump host that refused the login and saves only its password', async () => {
    const app = fakeApp([bastion, target], [entered('bastion-neu')]);
    const connect = vi.fn(async (host: SSHHost) => {
      if (host.jumpSecrets?.bastion?.password !== 'bastion-neu') throw new Error(jumpHostErrorPrefix(bastion) + REJECTED);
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
      if (host.password !== 'richtig') throw new Error(REJECTED);
      return true;
    }, app);
    expect(app.asked).toHaveLength(2);
    expect(app.save.mock.calls).toEqual([[{ ...target, password: 'richtig' }]]);
  });

  it('saves nothing when the user declines saving, cancels, or the connection is no longer wanted', async () => {
    const stored = testHost(22, { password: undefined });
    const unsaved = fakeApp([stored], [entered('einmalig', false)]);
    expect((await connectWithCredentials(stored, async (host) => host, unsaved))?.password).toBe('einmalig');

    const cancelled = fakeApp([stored], [null]);
    const connect = vi.fn(async () => true);
    expect(await connectWithCredentials(stored, connect, cancelled)).toBeNull();
    expect(connect).not.toHaveBeenCalled();

    const outdated = fakeApp([stored], [entered('egal')]);
    expect(await connectWithCredentials(stored, async () => null, outdated)).toBeNull();

    for (const app of [unsaved, cancelled, outdated]) expect(app.save).not.toHaveBeenCalled();
  });

  it('keeps changes made to the host in the meantime and does not bring back a deleted one', async () => {
    const stored = testHost(22, { password: undefined });
    const edited = fakeApp([stored], [entered('geheim')]);
    await connectWithCredentials(stored, async () => {
      edited.hosts = [{ ...stored, label: 'Umbenannt' }];
      return true;
    }, edited);
    expect(edited.hosts).toEqual([{ ...stored, label: 'Umbenannt', password: 'geheim' }]);

    const deleted = fakeApp([stored], [entered('geheim')]);
    await connectWithCredentials(stored, async () => {
      deleted.hosts = [];
      return true;
    }, deleted);
    expect(deleted.save).not.toHaveBeenCalled();
  });

  it('asks for the passphrase of a locked key, but for the password if the server refuses the key', async () => {
    const host = testHost(22, { authType: 'key', password: undefined });
    const app = fakeApp([host], [entered('schluessel'), entered('konto')]);
    await connectWithCredentials(host, async (current) => {
      if (!current.passphrase) throw new Error(PASSPHRASE);
      if (!current.password) throw new Error(REJECTED);
      return true;
    }, app);
    expect(app.asked.map((request) => request.kind)).toEqual(['passphrase', 'password']);
    expect(app.hosts).toEqual([{ ...host, passphrase: 'schluessel', password: 'konto' }]);
  });

  it('passes on every other error', async () => {
    const app = fakeApp([target]);
    await expect(
      connectWithCredentials(target, async () => { throw new Error('Host nicht erreichbar'); }, app)
    ).rejects.toThrow('Host nicht erreichbar');
  });
});

describe('with a real jump host', () => {
  const servers: TestServer[] = [];
  let close = () => {};
  afterEach(() => {
    close();
    servers.splice(0).forEach((server) => server.stop());
  });

  async function startChain(bastionPassword: string | undefined) {
    const inner = await startSshServer({
      session: (session) => {
        sftpSession('/')(session);
        session.on('pty', (accept) => accept());
        session.on('shell', (accept) => accept());
      },
    });
    const outer = await startSshServer({ onClient: allowForwarding });
    servers.push(inner, outer);
    const jump = testHost(outer.port, { id: 'bastion', label: 'Bastion', password: bastionPassword });
    return { jump, host: testHost(inner.port, { id: 'ziel', label: 'Ziel', jumpHostId: 'bastion' }) };
  }

  it.each(['falsch', undefined])('a terminal connects after asking for the jump host (stored: %s)', async (stored) => {
    const { jump, host } = await startChain(stored);
    const app = fakeApp([jump, host], [entered(TEST_PASSWORD, false)]);
    const service = new SSHService(trustAllHostKeys, app.getHosts);
    close = () => service.disconnectAll();
    const { window } = recordingWindow();
    const connected = await connectWithCredentials(host, (current) => service.connect('s', current, 80, 24, window), app);
    expect(connected).toBe(true);
    expect(app.asked).toMatchObject([{ host: { id: 'bastion' }, rejected: stored !== undefined }]);
  });

  it.skipIf(!hasSftpServer)('a directory listing connects after asking for the jump host', async () => {
    const { jump, host } = await startChain('falsch');
    const app = fakeApp([jump, host], [entered(TEST_PASSWORD)]);
    const service = new SFTPService(trustAllHostKeys, app.getHosts);
    close = () => service.closeAll();
    const listing = await connectWithCredentials(host, (current) => service.listDirectory(current, '/'), app);
    expect(listing?.length).toBeGreaterThan(0);
    expect(app.hosts).toEqual([{ ...jump, password: TEST_PASSWORD }, host]);
  });
});
