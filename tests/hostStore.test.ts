import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HostStore } from '../electron/services/HostStore';
import type { SSHHost } from '../src/types';
import { testHost } from './helpers/sshTestServer';

const fake = vi.hoisted(() => ({ dir: '', canEncrypt: true }));
vi.mock('electron', () => ({
  app: { getPath: () => fake.dir },
  dialog: {},
  safeStorage: {
    isEncryptionAvailable: () => fake.canEncrypt,
    encryptString: (text: string) => Buffer.from([...text].reverse().join('')),
    decryptString: (data: Buffer) => [...data.toString()].reverse().join(''),
  },
}));

let hostsPath: string;
let store: HostStore;

beforeEach(() => {
  fake.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayterm-hosts-'));
  fake.canEncrypt = true;
  hostsPath = path.join(fake.dir, 'hosts.json');
  store = new HostStore();
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(fake.dir, { recursive: true, force: true });
});

const PASSWORD = 'sehr-geheim';

const full = (id: string, overrides: Partial<SSHHost> = {}): SSHHost =>
  testHost(22, {
    id,
    label: `Host ${id}`,
    password: PASSWORD,
    passphrase: 'auch-geheim',
    keyPath: '/keys/id_ed25519',
    agentForwarding: true,
    shellIntegration: true,
    portForwards: [{ id: 'f', type: 'local', bindPort: 8080, targetHost: 'db', targetPort: 5432 }],
    group: 'Web',
    color: 'violet',
    favorite: true,
    isProduction: true,
    startupCommand: 'tmux new -A -s main',
    ...overrides,
  });

/** As it is after a restart. */
const reload = (): SSHHost[] => new HostStore().getHosts();

describe('fields of a host', () => {
  it('are all there after a restart, the secrets encrypted', () => {
    store.saveHost(full('a'));
    expect(reload()).toEqual([full('a')]);
    const file = fs.readFileSync(hostsPath, 'utf-8');
    expect(file).not.toContain(PASSWORD);
    expect(file).not.toContain('auch-geheim');
    expect(fs.statSync(hostsPath).mode & 0o777).toBe(0o600);
  });

  it('are left out if they are not set or not valid', () => {
    const wrong = { group: ' \t ', color: 'pink', favorite: 'ja', isProduction: 1, startupCommand: ' \n' };
    store.saveHost({ ...testHost(22), ...wrong } as unknown as SSHHost);
    expect(reload()).toEqual([testHost(22)]);
  });

  it('are cleaned: no control characters in the start command, no odd spaces in the group', () => {
    const [host] = store.saveHost(full('a', { group: '  Kunde \n Müller ', startupCommand: ' cd /srv\r\nls\x03\t-l ' }));
    expect([host.group, host.startupCommand]).toEqual(['Kunde Müller', 'cd /srv ls -l']);
    const [long] = store.saveHost(full('a', { group: 'x'.repeat(100) }));
    expect(long.group).toHaveLength(60);
  });

  it('stay with the other hosts when one is deleted', () => {
    store.saveHosts([full('a'), full('b', { jumpHostId: 'a' })]);
    expect(store.deleteHost('a')).toEqual([full('b')]);
    expect(reload()).toEqual([full('b')]);
  });
});

describe('saving several hosts', () => {
  it('changes and adds them with one write', () => {
    store.saveHosts([full('a'), full('b'), full('c')]);
    const rename = vi.spyOn(fs, 'renameSync');
    const result = store.saveHosts([full('c', { group: 'Shop' }), full('d'), full('a', { group: undefined })]);
    expect(rename).toHaveBeenCalledTimes(1);
    expect(result.map(({ id, group }) => [id, group])).toEqual([['a', undefined], ['b', 'Web'], ['c', 'Shop'], ['d', 'Web']]);
    expect(reload()).toEqual([full('a', { group: undefined }), full('b'), full('c', { group: 'Shop' }), full('d')]);
  });

  it.each([
    ['without an address', { ...full('b'), hostname: ' ' }],
    ['that is none', null],
    ['that is a list', []],
  ])('changes nothing with a host %s among them', (_, invalid) => {
    store.saveHost(full('a'));
    const before = fs.readFileSync(hostsPath, 'utf-8');
    expect(() => store.saveHosts([full('a', { group: 'Neu' }), invalid as SSHHost])).toThrow('Es wurde nichts gespeichert.');
    expect(fs.readFileSync(hostsPath, 'utf-8')).toBe(before);
  });

  it('refuses anything but a list and writes nothing for an empty one', () => {
    expect(() => store.saveHosts({} as SSHHost[])).toThrow('ungültiges Format');
    expect(store.saveHosts([])).toEqual([]);
    expect(fs.existsSync(hostsPath)).toBe(false);
  });

  it('leaves the file and no remains of it if writing fails', () => {
    store.saveHost(full('a'));
    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('kein Platz');
    });
    expect(() => store.saveHosts([full('a', { group: 'Neu' }), full('b')])).toThrow('kein Platz');
    expect(fs.readdirSync(fake.dir)).toEqual(['hosts.json']);
    expect(reload()).toEqual([full('a')]);
  });

  it('does not save secrets that cannot be encrypted', () => {
    fake.canEncrypt = false;
    expect(() => store.saveHosts([full('a')])).toThrow('Sichere Speicherung ist nicht verfügbar');
    expect(fs.existsSync(hostsPath)).toBe(false);
  });

  it('does not overwrite a damaged file', () => {
    fs.writeFileSync(hostsPath, '[{"id":');
    expect(() => store.saveHosts([full('a')])).toThrow('beschädigt');
    expect(fs.readFileSync(hostsPath, 'utf-8')).toBe('[{"id":');
  });
});
