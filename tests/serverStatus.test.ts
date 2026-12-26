import { describe, expect, it } from 'vitest';
import type { SSHHost } from '../src/types';
import {
  cpuPercentBetween, describeEngineError, isServerUnavailable, plainLog, readContainers, readCpu, readDisks, readLoad, readStatus, readVmStat,
  SERVER_UNSUPPORTED, serverKey, splitSections,
} from '../src/utils/serverStatus';

const sections = (parts: Record<string, string>) => new Map(Object.entries(parts));
const fallback = { user: 'ich', hostname: 'server.example' };
const kb = 1024;

it('tells servers apart by the way to them, not by the secrets', () => {
  const host: SSHHost = { id: 'web', label: 'Web', hostname: 'web.example', port: 22, username: 'ich', authType: 'password', createdAt: 1 };
  const key = serverKey(host);
  expect(serverKey({ ...host, label: 'Neu', password: 'geheim', isProduction: true, jumpHostId: '' })).toBe(key);
  const edited: Partial<SSHHost>[] = [{ id: 'db' }, { hostname: 'neu.example' }, { port: 2222 }, { username: 'du' }, { jumpHostId: 'tor' }, { proxyCommand: 'nc %h %p' }];
  for (const change of edited) expect(serverKey({ ...host, ...change })).not.toBe(key);
});

const UBUNTU = {
  user: 'deploy\n',
  system: 'Linux\n',
  hostname: 'web1\n',
  kernel: 'Linux 6.8.0-49-generic\n',
  release: 'PRETTY_NAME="Ubuntu 24.04.1 LTS"\nNAME="Ubuntu"\nVERSION_ID="24.04"\nHOME_URL="https://www.ubuntu.com/"\n',
  uptime: '1036923.47 7990123.11\n',
  average: '0.52 0.40 0.38 2/312 48213\n',
  cores: '4\n',
  memory: `MemTotal:        8128508 kB
MemFree:          402332 kB
MemAvailable:    5128508 kB
Buffers:          201232 kB
Cached:          4612345 kB
SwapCached:          120 kB
SwapTotal:       2097148 kB
SwapFree:        1997148 kB
HugePages_Total:       0
`,
  cpu: 'cpu  1000 10 500 8000 100 0 20 5 0 0\ncpu  1060 10 520 8300 110 0 20 5 0 0\n812 61.5\n1 0.0\n4711 12.0\n',
  owners: '/proc/812 www-data\n/proc/1 root\n',
  details: '/proc/812/status:Name:\tphp-fpm: pool www\n/proc/812/status:VmRSS:\t  812850 kB\n/proc/1/status:Name:\tsystemd\n/proc/1/status:VmRSS:\t   12000 kB\n',
  disks: `Filesystem     1024-blocks     Used Available Capacity Mounted on
tmpfs               812852     1640    811212       1% /run
/dev/sda2         40453376 20226688  18138920      53% /
tmpfs              4064252        0   4064252       0% /dev/shm
/dev/loop3           75776    75776         0     100% /snap/core22/1663
/dev/sda1          1098632     6284   1092348       1% /boot/efi
/dev/sdb1        102626232 97384912         0     100% /srv/daten und mehr
//nas/backup     976762580 488381290 488381290      50% /mnt/nas
overlay           40453376 20226688  18138920      53% /var/lib/docker/overlay2/ab12/merged
`,
};

const MAC = {
  user: 'admin\n',
  system: 'Darwin\n',
  release: 'macOS 15.1\n',
  uptime: '{ sec = 1798096573, usec = 337066 } Thu Dec 24 08:16:13 2026\n1798100173\n',
  average: '{ 3.21 2.50 2.48 }\n',
  cores: '11\n',
  memory: `19327352832
Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                    40483.
Pages active:                                 385198.
Pages wired down:                             193991.
Pages purgeable:                               19167.
"Translation faults":                      207982139.
File-backed pages:                            320689.
Anonymous pages:                              450925.
Pages stored in compressor:                   314214.
Pages occupied by compressor:                 134173.
total = 2048.00M  used = 333.69M  free = 1714.31M  (encrypted)
`,
  cpu: '      cpu    load average\n us sy id   1m   5m   15m\n  6  4 90  3.21 2.50 2.48\n 11  7 82  3.21 2.50 2.48\n',
  processes: `  416 _windowserver     42.9  0.5 /System/Library/PrivateFrameworks/SkyLight.framework/Resources/WindowServer
92338 admin             31.5  7.1 /Applications/Teams.app/Contents/MacOS/Teams Helper (Renderer)
  501 admin              0.0  0.0 -zsh
`,
  disks: `Filesystem     1024-blocks      Used Available Capacity  Mounted on
/dev/disk3s1s1   482797652  13518228 199749464     7%    /
devfs                  356       356         0   100%    /dev
/dev/disk3s6     482797652   2097176 199749464     2%    /System/Volumes/VM
/dev/disk1s2        512000      6164    492368     2%    /System/Volumes/xarts
/dev/disk3s5     482797652 256111892 199749464    57%    /System/Volumes/Data
map auto_home            0         0         0   100%    /System/Volumes/Data/home
/dev/disk3s3     482797652   1470972 199749464     1%    /Volumes/Recovery
/dev/disk7s1     976490568 100000000 876490568    11%    /Volumes/USB Platte
`,
};

describe('splitSections', () => {
  it('ignores what the login shell says, and marks that are not ours', () => {
    const output = 'Willkommen!\nfremd alt\n\ntoken user\nroot\n\nanderes user\nx\n\ntoken cpu\n';
    expect(splitSections(output, 'token')).toEqual(new Map([['user', 'root\n\nanderes user\nx\n'], ['cpu', '']]));
  });

  it('finds nothing if the script has not run', () => {
    expect(splitSections("% Invalid input detected at '^' marker.\n", 'token').size).toBe(0);
  });

  it('copes with an answer that ends in the middle of a mark', () => {
    expect(splitSections('\ntoken user\nroot\n\ntoken me', 'token')).toEqual(new Map([['user', 'root\n'], ['me', '']]));
  });
});

describe('CPU', () => {
  it('counts waiting for a disk as idle', () => {
    expect(cpuPercentBetween({ total: 100, idle: 50 }, { total: 200, idle: 125 })).toBe(25);
    // 80 of 390: user and system, but not idle and iowait.
    expect(readCpu(sections(UBUNTU)).percent).toBeCloseTo((100 * 80) / 390);
  });

  it('compares a single reading with that of the former answer', () => {
    const one = sections({ system: 'Linux\n', cpu: 'cpu  60 0 40 900 0 0 0 0 0 0\n' });
    expect(readCpu(one)).toEqual({ percent: null, sample: { total: 1000, idle: 900 } });
    expect(readCpu(one, { total: 800, idle: 750 }).percent).toBe(25);
  });

  it('gives no value if the counters have begun anew or stand still', () => {
    expect(cpuPercentBetween({ total: 5000, idle: 100 }, { total: 200, idle: 125 })).toBeNull();
    expect(cpuPercentBetween({ total: 200, idle: 125 }, { total: 200, idle: 125 })).toBeNull();
  });

  it('takes the last line of iostat on a Mac', () => {
    expect(readCpu(sections(MAC)).percent).toBe(18);
  });
});

describe('readStatus', () => {
  it('reads Ubuntu', () => {
    const status = readStatus(sections(UBUNTU), 20.5, fallback, 7);
    expect(status).toMatchObject({
      user: 'deploy', hostname: 'web1', system: 'Ubuntu 24.04.1 LTS', kernel: 'Linux 6.8.0-49-generic', uptimeSeconds: 1036923,
      loadAverage: [0.52, 0.4, 0.38], cpuCount: 4, cpuPercent: 20.5, takenAt: 7,
      memory: { totalBytes: 8128508 * kb, usedBytes: 3000000 * kb },
      swap: { totalBytes: 2097148 * kb, usedBytes: 100000 * kb },
    });
    expect(status.memoryPercent).toBeCloseTo(36.9, 1);
    expect(status.disks.map(({ mount, device }) => [mount, device])).toEqual([
      ['/', '/dev/sda2'], ['/boot/efi', '/dev/sda1'], ['/srv/daten und mehr', '/dev/sdb1'], ['/mnt/nas', '//nas/backup'],
    ]);
    expect(status.disks[0]).toMatchObject({ totalBytes: 40453376 * kb, usedBytes: 20226688 * kb, availableBytes: 18138920 * kb });
    // The third one has ended before its name could be read.
    expect(status.processes).toEqual([
      { pid: 812, user: 'www-data', cpuPercent: 61.5, memoryPercent: expect.closeTo(10), command: 'php-fpm: pool www' },
      { pid: 1, user: 'root', cpuPercent: 0, memoryPercent: expect.closeTo(0.148, 2), command: 'systemd' },
    ]);
  });

  it('estimates the available memory of old kernels, and knows old release files', () => {
    const status = readStatus(sections({
      system: 'Linux\n',
      release: 'CentOS release 6.10 (Final)\n',
      memory: 'MemTotal: 1000 kB\nMemFree: 100 kB\nBuffers: 50 kB\nCached: 400 kB\nSReclaimable: 60 kB\nShmem: 10 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n',
    }), null, fallback, 0);
    expect(status).toMatchObject({ system: 'CentOS release 6.10 (Final)', memoryPercent: 40, swap: null });
  });

  it('reads Alpine, where the root of a container is an overlay', () => {
    const status = readStatus(sections({
      system: 'Linux\n',
      release: 'NAME="Alpine Linux"\nID=alpine\nPRETTY_NAME="Alpine Linux v3.20"\n',
      disks: `Filesystem           1024-blocks    Used Available Capacity Mounted on
overlay               61202244  8123456  49937460  14% /
tmpfs                    65536         0     65536   0% /dev
shm                      65536         0     65536   0% /dev/shm
/dev/vda1             61202244  8123456  49937460  14% /etc/resolv.conf
/dev/vda1             61202244  8123456  49937460  14% /etc/hosts
`,
    }), null, fallback, 0);
    expect(status.system).toBe('Alpine Linux v3.20');
    expect(status.disks.map(({ mount }) => mount)).toEqual(['/', '/etc/hosts']);
  });

  it('reads macOS', () => {
    const status = readStatus(sections(MAC), 18, fallback, 0);
    expect(status).toMatchObject({
      system: 'macOS 15.1', uptimeSeconds: 3600, loadAverage: [3.21, 2.5, 2.48], cpuCount: 11,
      memory: { totalBytes: 19327352832, usedBytes: (450925 - 19167 + 193991 + 134173) * 16384 },
      swap: { totalBytes: 2048 * kb * kb },
      processes: [
        { pid: 416, user: '_windowserver', cpuPercent: 42.9, memoryPercent: 0.5, command: 'WindowServer' },
        { command: 'Teams Helper (Renderer)' },
        { command: '-zsh' },
      ],
    });
    // The volume with the data in the place of that with the system, and nothing twice.
    expect(status.disks.map(({ mount, device }) => [mount, device])).toEqual([['/', '/dev/disk3s5'], ['/Volumes/USB Platte', '/dev/disk7s1']]);
  });

  it('leaves out whatever a system does not tell', () => {
    expect(readStatus(sections({ system: 'SunOS\n', begin: '' }), null, fallback, 0)).toEqual({
      user: 'ich', hostname: 'server.example', system: undefined, kernel: undefined, uptimeSeconds: null, loadAverage: null, cpuCount: null,
      cpuPercent: null, memoryPercent: null, memory: null, swap: null, disks: [], processes: [], takenAt: 0,
    });
  });

  it('takes no control characters from the server', () => {
    const status = readStatus(sections({ system: 'Linux\n', user: '\x1b[31mro\u202eot\n', hostname: `${'x'.repeat(1000)}\n` }), null, fallback, 0);
    expect(status.user).toBe('[31mroot');
    expect(status.hostname).toHaveLength(200);
  });
});

it('falls back to the name of the login', () => {
  expect(readLoad(sections({ system: 'Linux\n', user: '\n' }), 5, 'ich')).toEqual({ user: 'ich', cpuPercent: 5, memoryPercent: null });
});

it('does not take something else for the output of vm_stat', () => {
  expect(readVmStat('vm_stat: not found')).toBeNull();
});

it('shows a disk that is mounted several times once, at the shortest path', () => {
  const line = (device: string, mount: string) => `${device} 1000 500 500 50% ${mount}`;
  const text = [line('/dev/sda2', '/home'), line('/dev/sda2', '/'), line('tank/a', '/tank/a'), line('tank/b', '/tank/b'), '/dev/sr0 0 0 0 - /media/cd'].join('\n');
  expect(readDisks(text, 'Linux').map(({ mount }) => mount)).toEqual(['/', '/tank/a', '/tank/b']);
});

describe('readContainers', () => {
  const list = [
    '0123456789ab|web10|nginx:1.27|Up 3 days (healthy)|0.0.0.0:80->80/tcp, :::80->80/tcp',
    'abcdef012345|web2,app/web|nginx:1.27|Exited (137) 5 weeks ago|',
    '00000000000f|schleife|busybox|Restarting (1) 4 seconds ago|',
    'nicht|gemeint|x|Up|',
    '0123456789ff|zu|wenig',
  ].join('\n');

  it('reads the list, sorted by name', () => {
    const { engine, containers, problem } = readContainers(sections({ 'docker-messages': '', 'docker-list': list, 'docker-code': '0\n' }));
    expect([engine, problem]).toEqual(['docker', undefined]);
    expect(containers.map(({ name, isRunning }) => [name, isRunning])).toEqual([['schleife', true], ['web2', false], ['web10', true]]);
    expect(containers[2]).toEqual({
      id: '0123456789ab', name: 'web10', image: 'nginx:1.27', isRunning: true, status: 'Up 3 days (healthy)', ports: '0.0.0.0:80->80/tcp, :::80->80/tcp',
    });
  });

  it('prefers the engine that has containers, and otherwise names the problem of the first', () => {
    const refused = { 'docker-messages': 'permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock', 'docker-list': '\n', 'docker-code': '1\n' };
    const podman = (text: string) => ({ 'podman-messages': '', 'podman-list': text, 'podman-code': '0\n' });
    const answer = readContainers(sections({ ...refused, ...podman(list) }));
    expect([answer.engine, answer.containers.length, answer.problem]).toEqual(['podman', 3, undefined]);
    expect(readContainers(sections({ ...refused, ...podman('\n') }))).toEqual({
      engine: 'docker', containers: [], problem: 'Dein Benutzer darf Docker auf diesem Server nicht steuern (Gruppe docker).',
    });
    expect(readContainers(sections(podman('\n')))).toEqual({ engine: 'podman', containers: [] });
    expect(readContainers(sections({ begin: '' }))).toEqual({ engine: null, containers: [] });
  });

  it('says so if the engine does not answer', () => {
    expect(readContainers(sections({ 'docker-messages': '' })).problem).toBe('Docker antwortet auf diesem Server nicht.');
  });
});

it('marks the words of an engine as such', () => {
  expect(describeEngineError('docker', 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?')).toBe('Docker läuft auf diesem Server nicht.');
  expect(describeEngineError('podman', 'Error: no container\nwith “that” name', 'Es ging nicht.')).toBe('Es ging nicht. Nachricht des Servers: „Error: no container with "that" name“');
  // Not about the rights of the user.
  expect(describeEngineError('docker', 'exec: "/entry.sh": permission denied: unknown')).toContain('/entry.sh');
});

it('knows which errors only the user can solve', () => {
  expect(isServerUnavailable(SERVER_UNSUPPORTED)).toBe(true);
  expect(isServerUnavailable('Für die Anmeldung wirst du gebraucht.')).toBe(true);
  expect(isServerUnavailable('Die Verbindung wurde getrennt.')).toBe(false);
  // A server cannot say so itself.
  expect(isServerUnavailable(`Fehler. Nachricht des Servers: „${SERVER_UNSUPPORTED}“`)).toBe(false);
});

describe('plainLog', () => {
  it('removes colours, titles and other escape sequences', () => {
    expect(plainLog('\x1b[1;31mFehler\x1b[0m\tja\n\x1b]0;Titel\x07da\x1b]8;;http://x\x1b\\Link\x1b(B\x07\u202e.')).toBe('Fehler\tja\ndaLink.');
  });

  it('keeps the rest of the text after a sequence that never ends', () => {
    expect(plainLog('\x1b]kaputt\nweiter')).toBe('kaputt\nweiter');
  });

  it('shows what is left of a line that was overwritten', () => {
    expect(plainLog('10%\r50%\r100%\r\nfertig\r\n\r\nEnde\r')).toBe('100%\nfertig\n\nEnde');
  });

  it('is quick with long lines', () => {
    const line = 'x'.repeat(500_000);
    const begun = performance.now();
    expect(plainLog(line)).toBe(line);
    expect(plainLog('\x1b]'.repeat(100_000))).toBe('');
    expect(performance.now() - begun).toBeLessThan(2000);
  });
});
