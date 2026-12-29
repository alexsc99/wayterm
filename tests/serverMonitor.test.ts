import { spawn } from 'child_process';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Session } from 'ssh2';
import { RemoteCommands } from '../electron/services/RemoteCommands';
import { ServerMonitor } from '../electron/services/ServerMonitor';
import type { SshLinks } from '../electron/services/SshLinks';
import type { SSHHost } from '../src/types';
import type { ContainerAction, ContainerEngine } from '../src/types/monitor';
import { LOGIN_REQUIRED } from '../src/utils/credentials';
import { NOBODY_WATCHES, SERVER_UNSUPPORTED } from '../src/utils/serverStatus';
import { testLinks } from './helpers/links';
import { secondFactor, startSshServer, testHost } from './helpers/sshTestServer';

const watching = vi.hoisted(() => ({ isShown: true, isLocked: false }));
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [{ isVisible: () => watching.isShown, isMinimized: () => false }] },
  powerMonitor: { getSystemIdleState: () => (watching.isLocked ? 'locked' : 'active') },
}));
delete process.env.SSH_AUTH_SOCK;

/** Without the folders in which this Mac could have a real Docker. */
const SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const ID = '0123456789ab';

let dir: string;
let links: SshLinks;
let commands: RemoteCommands;
let monitor: ServerMonitor;
/** Scripts that the server has run. */
let scripts: string[];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayterm-monitor-'));
  fs.mkdirSync(path.join(dir, 'bin'));
  ({ links } = testLinks());
  commands = new RemoteCommands(links);
  monitor = new ServerMonitor(commands, SYSTEM_PATH);
  scripts = [];
  Object.assign(watching, { isShown: true, isLocked: false });
});
afterEach(() => {
  vi.useRealTimers();
  commands.closeAll();
  links.closeAll();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Puts a program on the PATH of the server, before those of this Mac. */
const program = (name: string, script: string): void =>
  fs.writeFileSync(path.join(dir, 'bin', name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });

const put = (file: string, content: string): void => {
  const target = path.join(dir, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
};

interface ServerOptions {
  /** `sh` of the server. */
  shell?: string;
  /** What the login shell says before it runs the command. */
  banner?: string;
  /** Changes a script on its way to the shell. */
  rewrite?: (script: string) => string;
}

/** Runs `sh -s` on this Mac, with its home in a temporary folder. */
const shell = ({ shell: file = '/bin/sh', banner = '', rewrite = (script) => script }: ServerOptions) => (session: Session): void => {
  session.on('exec', (accept, _reject, info) => {
    expect(info.command).toBe('sh -s');
    const channel = accept();
    const chunks: Buffer[] = [];
    channel.write(banner);
    channel.on('data', (chunk: Buffer) => chunks.push(chunk));
    channel.on('end', () => {
      const script = Buffer.concat(chunks).toString();
      scripts.push(script);
      const child = spawn(file, ['-s'], { cwd: dir, env: { HOME: dir, PATH: `${dir}/bin:${SYSTEM_PATH}` }, detached: true });
      let isRunning = true;
      channel.on('close', () => {
        if (isRunning) process.kill(-child.pid!, 'SIGKILL');
      });
      child.stdin.end(rewrite(script));
      child.stdout.pipe(channel, { end: false });
      child.stderr.pipe(channel.stderr, { end: false });
      child.on('close', (code) => {
        isRunning = false;
        channel.exit(code ?? 1);
        channel.end();
      });
    });
  });
};

async function start(session: ((session: Session) => void) | ServerOptions = {}): Promise<SSHHost> {
  const server = await startSshServer({ session: typeof session === 'function' ? session : shell(session) });
  onTestFinished(server.stop);
  return testHost(server.port);
}

describe('on this Mac', () => {
  it('reads the load, in spite of what the login shell says', async () => {
    const host = await start({ banner: 'Willkommen auf dem Server\n' });
    const load = await monitor.load(host);
    expect(load.user).toBe(os.userInfo().username);
    expect(load.cpuPercent).toBeGreaterThanOrEqual(0);
    expect(load.cpuPercent).toBeLessThanOrEqual(100);
    expect(load.memoryPercent).toBeGreaterThan(5);
    expect(load.memoryPercent).toBeLessThanOrEqual(100);
  });

  it('reads the status', async () => {
    const host = await start();
    const status = await monitor.status(host, { automatic: false });
    expect(status).toMatchObject({ user: os.userInfo().username, hostname: os.hostname(), cpuCount: os.cpus().length });
    expect(status.system).toMatch(/^macOS \d/);
    expect(status.kernel).toBe(`Darwin ${os.release()}`);
    expect(status.uptimeSeconds! / os.uptime()).toBeCloseTo(1, 1);
    expect(status.loadAverage).toHaveLength(3);
    expect(status.memory!.totalBytes).toBe(os.totalmem());
    expect(status.disks[0].mount).toBe('/');
    expect(status.processes).toHaveLength(8);
    expect(status.processes.map(({ cpuPercent }) => cpuPercent)).toEqual(status.processes.map(({ cpuPercent }) => cpuPercent).sort((a, b) => b - a));
    // The status bar can use it as well.
    expect(await monitor.load(host)).toMatchObject({ user: status.user, cpuPercent: status.cpuPercent, memoryPercent: status.memoryPercent });
    expect(scripts).toHaveLength(1);
  });

  it('asks once for several who want to know at the same time', async () => {
    const host = await start();
    const [first, second] = await Promise.all([monitor.load(host), monitor.load(host)]);
    expect(first).toEqual(second);
    expect(scripts).toHaveLength(1);
  });
});

/** Two states of a small Linux server; `sleep 1` leads from one to the other. */
function linux(): ServerOptions {
  const stat = (pid: number, name: string, ticks: number, pages: number) =>
    `${pid} (${name}) S 1 ${pid} ${pid} 0 -1 4194560 100 0 0 0 ${ticks} 0 0 0 20 0 1 0 100 1000000 ${pages} 18446744073709551615 1 1 0\n`;
  const details = (name: string, kilobytes?: number) => `Name:\t${name}\nState:\tS\n${kilobytes ? `VmRSS:\t${kilobytes} kB\n` : ''}Threads:\t1\n`;
  put('proc/meminfo', 'MemTotal:       1000000 kB\nMemFree:          10000 kB\nMemAvailable:    250000 kB\nSwapTotal:            0 kB\nSwapFree:             0 kB\n');
  put('proc/uptime', '7200.50 100.00\n');
  put('proc/loadavg', '1.50 0.75 0.25 1/100 999\n');
  put('proc/stat', 'cpu  1000 0 0 9000 0 0 0 0 0 0\ncpu0 500 0 0 4500 0 0 0 0 0 0\ncpu1 500 0 0 4500 0 0 0 0 0 0\nintr 1 2 3\n');
  put('etc/os-release', 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nID=debian\n');
  put('proc/1/stat', stat(1, 'systemd', 500, 3000));
  put('proc/1/status', details('systemd', 12000));
  put('proc/2/stat', stat(2, 'kthreadd', 0, 0));
  put('proc/2/status', details('kthreadd'));
  put('proc/70/stat', stat(70, 'böse) R 9 (x', 100, 25000));
  put('proc/70/status', details('böse) R 9 (x', 100000));
  put('next/stat', 'cpu  1080 0 0 9120 0 0 0 0 0 0\ncpu0 580 0 0 4520 0 0 0 0 0 0\ncpu1 500 0 0 4600 0 0 0 0 0 0\n');
  put('next/70/stat', stat(70, 'böse) R 9 (x', 175, 25000));
  // It was not there before, so nobody knows how much it has used since.
  put('next/71/stat', stat(71, 'neu', 900, 10));
  program('uname', 'case $1 in -s) echo Linux;; -n) echo db1;; *) echo Linux 6.1.0;; esac');
  program('sleep', `[ "$1" = 1 ] && cp -R "${dir}/next/" "${dir}/proc/"; exec /bin/sleep "$1"`);
  program('stat', 'shift 2; for folder; do echo "/proc/${folder##*/} user${folder##*/}"; done');
  program('df', `echo "$@" >> "${dir}/df-calls"
echo 'Filesystem 1024-blocks Used Available Capacity Mounted on'
echo '/dev/vda1 1000 400 600 40% /'`);
  return { shell: '/bin/dash', rewrite: (script) => script.replaceAll('/proc/', `${dir}/proc/`).replaceAll('/etc/os-release', `${dir}/etc/os-release`) };
}

/** The lines of \`grep\` name the files where this Mac has them. */
const linuxServer = (options = linux()): Promise<SSHHost> => {
  program('grep', `/usr/bin/grep "$@" | /usr/bin/sed "s|^${dir}/proc/|/proc/|"`);
  return start(options);
};

describe('on Linux', () => {
  it('reads the status, with what the processes need at the moment', async () => {
    const host = await linuxServer();
    const status = await monitor.status(host, { automatic: false });
    expect(status).toMatchObject({
      hostname: 'db1', system: 'Debian GNU/Linux 12 (bookworm)', kernel: 'Linux 6.1.0', uptimeSeconds: 7200, loadAverage: [1.5, 0.75, 0.25],
      cpuCount: 2, cpuPercent: 40, memoryPercent: 75, swap: null,
      disks: [{ mount: '/', device: '/dev/vda1', totalBytes: 1024000, usedBytes: 409600, availableBytes: 614400 }],
    });
    expect(status.processes).toEqual([
      // 75 of 100 ticks of one core.
      { pid: 70, user: 'user70', cpuPercent: 75, memoryPercent: 10, command: 'böse) R 9 (x' },
      { pid: 1, user: 'user1', cpuPercent: 0, memoryPercent: 1.2, command: 'systemd' },
      { pid: 2, user: 'user2', cpuPercent: 0, memoryPercent: 0, command: 'kthreadd' },
    ]);
  });

  it('measures the CPU for the first answer and compares with it for the next one', async () => {
    const host = await linuxServer();
    expect(await monitor.load(host)).toMatchObject({ cpuPercent: 40, memoryPercent: 75 });
    put('proc/stat', 'cpu  1130 0 0 9270 0 0 0 0 0 0\n');
    vi.useFakeTimers({ now: Date.now() + 5000, toFake: ['Date'] });
    // 50 of 200 since then, without waiting for a second.
    expect((await monitor.load(host)).cpuPercent).toBe(25);
    expect(scripts.map((script) => script.includes('sleep 1'))).toEqual([true, false]);
    // After a long break the average would say nothing about now.
    vi.setSystemTime(Date.now() + 10 * 60_000);
    await monitor.load(host);
    expect(scripts[2]).toContain('sleep 1');
  });

  it('leaves network drives alone for a while if one does not answer', async () => {
    const options = linux();
    program('df', `echo "$@" >> "${dir}/df-calls"
case "$*" in *-l*) ;; *) exec /bin/sleep 30;; esac
echo '/dev/vda1 1000 400 600 40% /'`);
    const host = await linuxServer(options);
    const calls = () => fs.readFileSync(path.join(dir, 'df-calls'), 'utf8').trim().split('\n');
    expect((await monitor.status(host, { automatic: false })).disks).toHaveLength(1);
    expect(calls()).toEqual(['-P -k', '-P -k -l']);
    expect((await monitor.status(host, { automatic: false })).disks).toHaveLength(1);
    expect(calls()).toEqual(['-P -k', '-P -k -l', '-P -k -l']);
  }, 15_000);
});

describe('servers that do not answer as expected', () => {
  it('says so if there is no Unix shell', async () => {
    const host = await start((session) => session.on('exec', (accept) => {
      const channel = accept();
      channel.write("% Invalid input detected at '^' marker.\r\n");
      channel.exit(1);
      channel.end();
    }));
    await expect(monitor.load(host)).rejects.toThrow(SERVER_UNSUPPORTED);
    await expect(monitor.status(host, { automatic: false })).rejects.toThrow(SERVER_UNSUPPORTED);
  });

  it('says so if the server runs no commands at all', async () => {
    const host = await start((session) => session.on('exec', (_accept, reject) => reject()));
    await expect(monitor.load(host)).rejects.toThrow(SERVER_UNSUPPORTED);
  });

  it('gives only the user on a system that it does not know', async () => {
    program('uname', 'echo SunOS');
    program('id', 'echo gast');
    expect(await monitor.load(await start())).toEqual({ user: 'gast', cpuPercent: null, memoryPercent: null });
  });

  it('does not take half an answer for a whole one', async () => {
    program('uname', 'kill -9 $PPID');
    const host = await start({ rewrite: (script) => script.replace('system=$(uname -s)', 'uname -s') });
    await expect(monitor.load(host)).rejects.toThrow('mitten in der Antwort aufgehört');
  });

  it('never asks the user for the status bar', async () => {
    const host = await start();
    await expect(monitor.load({ ...host, password: undefined })).rejects.toThrow('Für die Anmeldung wirst du gebraucht.');
    await expect(monitor.containers({ ...host, password: undefined }, { automatic: true })).rejects.toThrow('Für die Anmeldung wirst du gebraucht.');
    await expect(monitor.status({ ...host, password: undefined }, { automatic: false })).rejects.toThrow('Passwort erforderlich');
  });
});

describe('servers that hang', () => {
  const NO_ANSWER = 'Der Server hat nicht rechtzeitig geantwortet.';

  /** Lets the time of a question run out as soon as the server has come to the place that writes `running`. */
  async function runOut(question: Promise<unknown>, timeMs: number): Promise<void> {
    question.catch(() => {});
    while (!fs.existsSync(path.join(dir, 'running'))) await new Promise((resolve) => setImmediate(resolve));
    vi.advanceTimersByTime(timeMs);
  }

  it('gives up', async () => {
    program('id', `touch "${dir}/running"; exec /bin/sleep 20`);
    const host = await start();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const answer = monitor.load(host);
    await runOut(answer, 10_000);
    await expect(answer).rejects.toThrow(NO_ANSWER);
  });

  it('names the engine that does not answer', async () => {
    program('docker', `touch "${dir}/running"; exec /bin/sleep 20`);
    const host = await start();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const answer = monitor.containers(host, { automatic: false });
    await runOut(answer, 10_000);
    // No list, so that the overview keeps the former one and asks again.
    await expect(answer).rejects.toThrow('Docker antwortet auf diesem Server nicht.');
  });

  it('keeps everything else if only the disks do not answer', async () => {
    program('df', 'exit 1');
    // Like a process that not even the system can end.
    const host = await start({ rewrite: (script) => script.replace('wait "$job"', `touch "${dir}/running"; /bin/sleep 20`) });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const answer = monitor.status(host, { automatic: false });
    await runOut(answer, 20_000);
    expect(await answer).toMatchObject({ cpuCount: os.cpus().length, disks: [] });
    vi.useRealTimers();
    fs.rmSync(path.join(dir, 'running'));
    void monitor.status(host, { automatic: false }).catch(() => {});
    await vi.waitFor(() => expect(scripts).toHaveLength(2));
    expect(scripts[1]).toContain('limited df -P -k -l');
    expect(scripts[1]).not.toContain('mark slow');
  });
});

it('asks nothing on its own while nobody can see the window', async () => {
  const host = await start();
  for (const state of [{ isShown: false }, { isShown: true, isLocked: true }]) {
    Object.assign(watching, state);
    await expect(monitor.load(host)).rejects.toThrow(NOBODY_WATCHES);
    await expect(monitor.status(host, { automatic: true })).rejects.toThrow(NOBODY_WATCHES);
    await expect(monitor.containers(host, { automatic: true })).rejects.toThrow(NOBODY_WATCHES);
  }
  expect(scripts).toHaveLength(0);
});

describe('containers', () => {
  const LINES = `${ID}|web|nginx:1.27|Up 3 days (healthy)|0.0.0.0:80->80/tcp\nffffffffffff|alt|busybox|Exited (0) 2 days ago|`;
  const calls = () => (fs.existsSync(path.join(dir, 'calls')) ? fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n') : []);
  /** Engine that writes down what it is asked for. */
  const engine = (name: ContainerEngine, script: string) => program(name, `echo "${name} $*" >> "${dir}/calls"\n${script}`);

  it('lists them with Docker', async () => {
    engine('docker', `cat <<'END'\n${LINES}\nEND`);
    engine('podman', 'echo nie');
    const list = await monitor.containers(await start(), { automatic: false });
    expect(list).toEqual({
      engine: 'docker',
      containers: [
        { id: 'ffffffffffff', name: 'alt', image: 'busybox', isRunning: false, status: 'Exited (0) 2 days ago', ports: '' },
        { id: ID, name: 'web', image: 'nginx:1.27', isRunning: true, status: 'Up 3 days (healthy)', ports: '0.0.0.0:80->80/tcp' },
      ],
    });
    expect(calls()).toEqual(['docker ps -a --format {{.ID}}|{{.Names}}|{{.Image}}|{{.Status}}|{{.Ports}}']);
  });

  it('lists them with Podman if Docker is out of reach', async () => {
    engine('docker', 'echo "permission denied while trying to connect to the docker API at unix:///var/run/docker.sock" >&2; exit 1');
    const host = await start();
    expect(await monitor.containers(host, { automatic: true })).toEqual({
      engine: 'docker', containers: [], problem: 'Dein Benutzer darf Docker auf diesem Server nicht steuern (Gruppe docker).',
    });
    engine('podman', `cat <<'END'\n${LINES}\nEND`);
    const list = await monitor.containers(host, { automatic: true });
    expect([list.engine, list.containers.length]).toEqual(['podman', 2]);
  });

  it('finds out that there is neither', async () => {
    expect(await monitor.containers(await start(), { automatic: false })).toEqual({ engine: null, containers: [] });
  });

  it('reads the last lines of the logs, both streams in order and without colours', async () => {
    engine('docker', `[ "$1" = logs ] || exit 9
printf 'eins\\n'; printf '\\033[31mzwei\\033[0m\\n' >&2; printf 'drei ohne Ende'`);
    expect(await monitor.containerLogs(await start(), 'docker', ID, 200)).toBe('eins\nzwei\ndrei ohne Ende');
    expect(calls()).toEqual([`docker logs --tail 200 ${ID}`]);
  });

  it('keeps the end of logs that are too long', async () => {
    engine('docker', 'head -c 700000 /dev/zero | tr "\\0" x; echo; echo Schluss');
    const text = await monitor.containerLogs(await start(), 'docker', ID, 1e9);
    expect(text.length).toBeLessThanOrEqual(512 * 1024);
    expect(text.length).toBeGreaterThan(500_000);
    expect(text).toMatch(/x\nSchluss\n?$/);
    expect(calls()).toEqual([`docker logs --tail 5000 ${ID}`]);
  });

  it('tells why there are no logs', async () => {
    engine('docker', `echo "Error response from daemon: No such container: ${ID}" >&2; exit 1`);
    await expect(monitor.containerLogs(await start(), 'docker', ID, 100))
      .rejects.toThrow(`Die Logs ließen sich nicht lesen. Nachricht des Servers: „Error response from daemon: No such container: ${ID}“`);
  });

  it('starts, stops and restarts', async () => {
    engine('podman', 'echo "$3"');
    const host = await start();
    for (const action of ['start', 'stop', 'restart'] as const) await monitor.containerAction(host, 'podman', ID, action);
    expect(calls()).toEqual([`podman start ${ID}`, `podman stop ${ID}`, `podman restart ${ID}`]);
  });

  it('reports a failed action with the words of the engine', async () => {
    engine('docker', 'echo "driver failed: port is already allocated" >&2; exit 125');
    await expect(monitor.containerAction(await start(), 'docker', ID, 'start'))
      .rejects.toThrow('Der Container ließ sich nicht starten. Nachricht des Servers: „driver failed: port is already allocated“');
  });

  it('passes nothing on that could be a command of its own', async () => {
    engine('docker', '');
    const host = await start();
    for (const id of ['$(touch x)', `${ID}; touch x`, `${ID}\n`, '--help', '', ID.toUpperCase(), 'web']) {
      await expect(monitor.containerAction(host, 'docker', id, 'stop')).rejects.toThrow('Diesen Container gibt es nicht.');
      await expect(monitor.containerLogs(host, 'docker', id, 10)).rejects.toThrow('Diesen Container gibt es nicht.');
    }
    for (const name of ['sh', 'toString', '']) {
      await expect(monitor.containerAction(host, name as ContainerEngine, ID, 'stop')).rejects.toThrow('Diesen Container gibt es nicht.');
    }
    await expect(monitor.containerAction(host, 'docker', ID, 'rm -f' as ContainerAction)).rejects.toThrow('Diese Aktion gibt es nicht.');
    expect(scripts).toHaveLength(0);
  });
});

describe('for the dashboard', () => {
  const quietly = { automatic: true, loginTimeoutMs: 300 };

  it('gives up a login that takes too long', async () => {
    const sockets: net.Socket[] = [];
    const silent = net.createServer((socket) => sockets.push(socket.resume()));
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    onTestFinished(() => {
      sockets.forEach((socket) => socket.destroy());
      silent.close();
    });
    const host = testHost((silent.address() as net.AddressInfo).port);
    await expect(monitor.status(host, quietly)).rejects.toThrow('Der Server hat nicht rechtzeitig geantwortet.');
    // Nothing is left of it.
    await vi.waitFor(() => expect(sockets.every((socket) => socket.destroyed || socket.readableEnded)).toBe(true), { timeout: 3000 });
  });

  it('lets a command go on that has begun in time', async () => {
    const host = await start({ rewrite: (script) => `/bin/sleep 0.6\n${script}` });
    expect(await monitor.status(host, quietly)).not.toHaveProperty('neededUser');
  });

  it('knows whose login needs the user, and leaves them alone', async () => {
    const { auth, attempts } = secondFactor({ steps: [{ prompt: 'Code: ', answer: '123' }] });
    const server = await startSshServer({ auth, session: shell({}) });
    onTestFinished(server.stop);
    const host = testHost(server.port);
    await expect(monitor.status(host, { ...quietly, neededUserBefore: true })).rejects.toThrow(LOGIN_REQUIRED);
    expect(attempts).toEqual([]);

    const answering = testLinks(undefined, { answers: ({ phase }) => (phase === 'question' ? { kind: 'answers', answers: ['123'] } : undefined) });
    const own = new RemoteCommands(answering.links);
    onTestFinished(() => {
      own.closeAll();
      answering.links.closeAll();
    });
    const asked = new ServerMonitor(own, SYSTEM_PATH);
    expect(await asked.status(host, { automatic: false })).toMatchObject({ neededUser: true });
    // The open connection is enough from now on.
    expect(await asked.status(host, { ...quietly, neededUserBefore: true })).toMatchObject({ neededUser: true });
    expect(answering.shown.filter(({ phase }) => phase === 'question')).toHaveLength(1);
  });
});
