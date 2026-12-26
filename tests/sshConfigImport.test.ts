import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HostStore } from '../electron/services/HostStore';
import type { SSHConfigHost, SSHHost } from '../src/types';
import { completeProxyCommands, describeImport, selectNewHosts } from '../src/utils/sshConfigImport';
import { testHost } from './helpers/sshTestServer';

const userData = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => userData.dir }, dialog: {}, safeStorage: {} }));

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'wayterm-config-'));
  userData.dir = path.join(home, 'app');
  fs.mkdirSync(path.join(home, '.ssh'));
  vi.spyOn(os, 'homedir').mockReturnValue(home);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

function readConfig(config: string): SSHConfigHost[] {
  fs.writeFileSync(path.join(home, '.ssh/config'), config);
  return new HostStore().getSSHConfigHosts();
}

/** Readable form: `user@address:port`, followed by the jump hosts from the last to the first. */
function describeRoute(entries: SSHConfigHost[], label: string): string {
  const route: string[] = [];
  let host: SSHHost | undefined = entries.find((entry) => entry.host.label === label)?.host;
  while (host && route.length < 9) {
    const { username, hostname, port, jumpHostId }: SSHHost = host;
    route.push(`${username}@${hostname}:${port}`);
    host = entries.find((entry) => entry.host.id === jumpHostId)?.host;
  }
  return route.join(' < ');
}

const me = os.userInfo().username;

describe('reading ~/.ssh/config', () => {
  it('uses the local user name when no User is set, like ssh', () => {
    const entries = readConfig('Host web\n  HostName web.example.com\nHost db\n  User postgres\n');
    expect(describeRoute(entries, 'web')).toBe(`${me}@web.example.com:22`);
    expect(describeRoute(entries, 'db')).toBe('postgres@db:22');
  });

  it.each([
    ['bastion', 'root@10.0.0.1:22'],
    ['admin@bastion:2222', 'admin@10.0.0.1:2222'],
    ['ssh://admin@bastion:2222', 'admin@10.0.0.1:2222'],
    ['bastion:2222', 'root@10.0.0.1:2222'],
    ['admin@firma@bastion', 'admin@firma@10.0.0.1:22'],
    ['gw.example.com', `${me}@gw.example.com:22`],
    ['admin@[2001:db8::1]:2222', 'admin@2001:db8::1:2222'],
    ['gw.example.com,bastion', `root@10.0.0.1:22 < ${me}@gw.example.com:22`],
    ['a@eins:1,b@zwei:2,c@drei:3', 'c@drei:3 < b@zwei:2 < a@eins:1'],
  ])('understands ProxyJump %s', (jump, route) => {
    const entries = readConfig(`Host web\n  User ich\n  ProxyJump ${jump}\nHost bastion\n  HostName 10.0.0.1\n  User root\n`);
    expect(describeRoute(entries, 'web')).toBe(`ich@web:22 < ${route}`);
    expect(describeRoute(entries, 'bastion')).toBe('root@10.0.0.1:22');
    expect(entries.every((entry) => entry.unsupportedProxy === undefined)).toBe(true);
  });

  it('creates an additional jump host only once', () => {
    const entries = readConfig('Host a\n  ProxyJump admin@bastion:2222\nHost b\n  ProxyJump admin@bastion:2222\nHost bastion\n');
    expect(entries.map((entry) => entry.host.label)).toEqual(['a', 'b', 'bastion', 'admin@bastion:2222']);
  });

  it('applies settings for all hosts to the jump host without sending it through itself', () => {
    const entries = readConfig('Host web bastion\nHost *\n  User ich\n  ProxyJump bastion\n');
    expect(describeRoute(entries, 'web')).toBe('ich@web:22 < ich@bastion:22');
    expect(describeRoute(entries, 'bastion')).toBe('ich@bastion:22');
    const extra = readConfig('Host web\nHost *\n  User ich\n  ProxyJump gw:2222\n');
    expect(describeRoute(extra, 'web')).toBe('ich@web:22 < ich@gw:2222');
    const loop = readConfig('Host a\n  User x\n  ProxyJump b\nHost b\n  User y\n  ProxyJump a\n');
    expect(describeRoute(loop, 'a')).toBe('x@a:22 < y@b:22');
  });

  it('respects ProxyJump none and lets the first proxy setting win', () => {
    const entries = readConfig(
      'Host direkt\n  ProxyJump none\nHost ohne\n  ProxyCommand none\nHost web\n  ProxyJump gw\n  ProxyCommand nc %h %p\nHost gw direkt ohne\nHost *\n  User ich\n  ProxyJump gw\n'
    );
    expect(describeRoute(entries, 'direkt')).toBe('ich@direkt:22');
    expect(describeRoute(entries, 'ohne')).toBe('ich@ohne:22');
    expect(describeRoute(entries, 'web')).toBe('ich@web:22 < ich@gw:22');
    expect(entries.every((entry) => entry.unsupportedProxy === undefined)).toBe(true);
  });

  it('reports what it cannot take over', () => {
    const entries = readConfig(
      'Host web\n  ProxyCommand nc -F %h %p\n  ProxyUseFdpass yes\nHost db\n  ProxyJump %r@gw\nHost ok\n  ProxyJump web\n'
    );
    expect(entries.map(({ host, unsupportedProxy }) => [host.label, unsupportedProxy])).toEqual([
      ['web', 'ProxyCommand nc -F %h %p (ProxyUseFdpass)'],
      ['db', 'ProxyJump %r@gw'],
      ['ok', undefined],
    ]);
  });
});

describe('ProxyCommand in ~/.ssh/config', () => {
  const commandOf = (config: string, label = 'web') =>
    readConfig(config).find(({ host }) => host.label === label)!.host.proxyCommand;

  // Checked with `ssh -G`: the rest of the line belongs to the shell.
  it.each([
    ['ProxyCommand nc -X 5 -x proxy:1080 %h %p', 'nc -X 5 -x proxy:1080 %h %p'],
    ['proxycommand = sh -c "nc %h %p" # kein Kommentar', 'sh -c "nc %h %p" # kein Kommentar'],
    ['ProxyCommand\t"/Pfad mit Leerzeichen/proxy" %h', '"/Pfad mit Leerzeichen/proxy" %h'],
    ['ProxyCommand aws ssm start-session --target %h --parameters "portNumber=%p"  \r', 'aws ssm start-session --target %h --parameters "portNumber=%p"'],
  ])('is taken over as it is: %s', (line, command) => {
    expect(commandOf(`Host web\n  ${line}\n`)).toBe(command);
  });

  it('gets the name of the entry for %n, the rest is replaced when connecting', () => {
    const [{ host }] = readConfig('Host web\n  HostName %h.example.com\n  ProxyCommand proxy %n %h:%p 100%%n\n');
    expect(host).toMatchObject({ hostname: 'web.example.com', proxyCommand: 'proxy web %h:%p 100%%n' });
  });

  it('is left out if that name would run a command of its own', () => {
    const [{ host, unsupportedProxy }] = readConfig('Host web$(id)\n  ProxyCommand proxy %n %p\n');
    expect([host.proxyCommand, unsupportedProxy]).toEqual([undefined, 'ProxyCommand proxy %n %p']);
    expect(commandOf('Host web$(id)\n  ProxyCommand proxy %h %%n\n', 'web$(id)')).toBe('proxy %h %%n');
  });

  it.each([
    ['ProxyCommand nc a\n  ProxyCommand nc b', 'nc a', false],
    ['ProxyCommand nc a\n  ProxyJump gw', 'nc a', false],
    ['ProxyJump gw\n  ProxyCommand nc a', undefined, true],
    ['ProxyCommand none\n  ProxyJump gw', undefined, false],
    ['ProxyCommand NONE\nHost *\n  ProxyCommand nc a', undefined, false],
    ['ProxyJump none\nHost *\n  ProxyCommand nc a', 'nc a', false],
  ])('competes with ProxyJump like in ssh: %s', (settings, command, hasJumpHost) => {
    const [{ host }] = readConfig(`Host web\n  ${settings}\n`);
    expect([host.proxyCommand, host.jumpHostId !== undefined]).toEqual([command, hasJumpHost]);
  });

  it('belongs to the jump host if that one has it', () => {
    const entries = readConfig('Host web\n  ProxyJump gw\nHost gw\n  ProxyCommand cloudflared access ssh --hostname %h\n');
    expect(describeRoute(entries, 'web')).toBe(`${me}@web:22 < ${me}@gw:22`);
    expect(entries.map(({ host }) => host.proxyCommand)).toEqual([undefined, 'cloudflared access ssh --hostname %h']);
  });

  it('completes hosts that were imported without it before', () => {
    const entries = readConfig('Host web\n  ProxyCommand nc %h %p\nHost eigen\n  ProxyCommand nc %h %p\nHost gesprungen\n  ProxyCommand nc %h %p\n');
    const saved = [
      testHost(22, { id: '1', label: 'web', hostname: 'web', agentForwarding: true, group: 'Web', color: 'lime', isProduction: true }),
      testHost(22, { id: '2', label: 'eigen', hostname: 'eigen', proxyCommand: 'anderer %h' }),
      testHost(22, { id: '3', label: 'gesprungen', hostname: 'gesprungen', jumpHostId: '1' }),
    ];
    const completed = completeProxyCommands(entries, saved);
    expect(completed).toEqual([{ ...saved[0], proxyCommand: 'nc %h %p' }]);
    expect(describeImport(selectNewHosts(entries, saved), completed)).toBe('Proxy-Befehl ergänzt bei: web.');
    expect(completeProxyCommands(entries, [completed[0], saved[1], saved[2]])).toEqual([]);
  });

  it('is only saved without a jump host and never as none', () => {
    fs.mkdirSync(userData.dir);
    const save = (overrides: Partial<SSHHost>) =>
      new HostStore().saveHost(testHost(22, { id: 'x', password: undefined, ...overrides })).find(({ id }) => id === 'x')!.proxyCommand;
    expect(save({ proxyCommand: '  nc %h %p ' })).toBe('nc %h %p');
    expect(save({ proxyCommand: 'None' })).toBeUndefined();
    expect(save({ proxyCommand: 'nc %h %p', jumpHostId: 'sprung' })).toBeUndefined();
  });
});

describe('importing into the saved hosts', () => {
  it('adds nothing a second time and leaves saved hosts alone', () => {
    const config = 'Host web\n  ProxyJump admin@bastion:2222\nHost bastion\n';
    const first = selectNewHosts(readConfig(config), []);
    expect(first).toHaveLength(3);
    const saved = first.map((entry) => entry.host);
    expect(selectNewHosts(readConfig(config), saved)).toEqual([]);
    const renamed = saved.map((host) => ({ ...host, label: `Mein ${host.label}` }));
    expect(selectNewHosts(readConfig(config), renamed)).toEqual([]);
  });

  it('saves jump hosts first and refers to a saved one', () => {
    const entries = readConfig('Host web\n  ProxyJump bastion\nHost bastion\n  HostName 10.0.0.1\n  User root\n');
    const all = selectNewHosts(entries, []);
    expect(all.map((entry) => entry.host.label)).toEqual(['bastion', 'web']);
    expect(all[1].host.jumpHostId).toBe(all[0].host.id);

    const own = testHost(22, { id: 'meine', label: 'Meine Bastion', hostname: '10.0.0.1', username: 'root' });
    const [web, ...others] = selectNewHosts(entries, [own]);
    expect(others).toEqual([]);
    expect(web.host).toMatchObject({ label: 'web', jumpHostId: 'meine' });
  });

  it('keeps entries apart that use the same server with another user or port', () => {
    const entries = readConfig(
      'Host admin\n  HostName srv\n  User root\nHost deploy\n  HostName srv\n  User deploy\nHost alt\n  HostName srv\n  User root\n  Port 2222\nHost doppelt\n  HostName srv\n  User root\n'
    );
    expect(selectNewHosts(entries, []).map((entry) => entry.host.label)).toEqual(['admin', 'deploy', 'alt']);
    const proxied = readConfig('Host a b c\n  HostName srv\n  ProxyCommand nc %n\nHost d\n  HostName srv\n  ProxyCommand nc a\n');
    expect(selectNewHosts(proxied, []).map((entry) => entry.host.label)).toEqual(['a', 'b', 'c']);
  });

  it('tells which hosts were created without their proxy', () => {
    const entries = readConfig('Host web\n  ProxyJump %r@gw\nHost db\n');
    expect(describeImport(selectNewHosts(entries, []))).toMatch(/^2 neue Hosts [^]*• web: ProxyJump %r@gw/);
    expect(describeImport(entries.slice(1))).toBe('1 neuer Host aus ~/.ssh/config importiert.');
    expect(describeImport([])).toBe('Alle Hosts aus ~/.ssh/config sind bereits vorhanden.');
  });
});
