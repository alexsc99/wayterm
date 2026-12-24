import { execFileSync } from 'child_process';
import { randomBytes } from 'crypto';
import fs from 'fs';
import net, { type AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client } from 'ssh2';
import { forgetLoginEnvironment } from '../electron/services/loginEnvironment';
import { expandProxyCommand, stopProxyCommands } from '../electron/services/proxyCommand';
import { SFTPService } from '../electron/services/SFTPService';
import { ABORT_MESSAGE, PROXY_HINT } from '../electron/services/SshConnection';
import type { SshLink, SshLinks } from '../electron/services/SshLinks';
import type { SSHHost } from '../src/types';
import {
  isAuthError,
  isHostKeyError,
  isLoginRequired,
  jumpHostErrorPrefix,
  LOGIN_CANCELLED,
  PASSWORD_MISSING,
} from '../src/utils/credentials';
import { testLinks } from './helpers/links';
import { allowForwarding, secondFactor, shellSession, startSshServer, testHost, type TestServer } from './helpers/sshTestServer';

vi.mock('electron', () => ({}));

/**
 * Connects its input and output with a port of this Mac, like nc. Depending on the second argument it
 * - `browser`: waits for a login in the browser first (`answerInBrowser`),
 * - `chain`: leaves the work to a second process, and both go on when their input ends,
 * - `stubborn`: does the same and ignores SIGHUP.
 */
const SCRIPT = `
const fs = require('fs');
const [port, kind, isSecond] = process.argv.slice(2);
const connect = () => process.stdin.pipe(require('net').connect(port, '127.0.0.1')).pipe(process.stdout);
if (kind === 'browser') {
  fs.writeSync(2, 'Open https://example.com/login\\n');
  const timer = setInterval(() => {
    const answer = fs.existsSync('browser') && fs.readFileSync('browser', 'utf8');
    if (answer === 'refused') process.exit(3);
    if (answer !== 'done') return;
    clearInterval(timer);
    connect();
  }, 10);
} else if (kind && !isSecond) {
  require('child_process').spawn(process.execPath, [__filename, port, kind, 'second'], { stdio: 'inherit' });
} else connect();
if (kind === 'chain' || kind === 'stubborn') setInterval(() => {}, 1000);
if (kind === 'stubborn') process.on('SIGHUP', () => {});
fs.appendFileSync('processes', process.pid + '\\n');
// Whatever happens to the test: nothing stays behind.
setTimeout(process.exit, 10_000).unref();
`;
/** Commands run in the home folder. */
const PROXY = `"${process.execPath}" proxy.js %p`;
const CODE = '123456';

let home: string;
let server: TestServer;
let otherServer: TestServer | null = null;
let links: SshLinks;
let savedHosts: SSHHost[];

const proxied = (proxyCommand: string, overrides: Partial<SSHHost> = {}) =>
  testHost(server.port, { hostname: 'nur.fuer.den.proxy', proxyCommand, ...overrides });
const answerInBrowser = (answer: 'done' | 'refused') => fs.writeFileSync(path.join(home, 'browser'), answer);

/** All processes that the commands have started so far. */
const processes = (): number[] => {
  const file = path.join(home, 'processes');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(Number) : [];
};
const isRunning = (id: number) => {
  try {
    return process.kill(id, 0);
  } catch {
    return false;
  }
};
// Meanwhile the clock of the test goes on at normal speed. So the tests leave 4 s to every limit that must not be reached.
const PATIENCE = { timeout: 4000 };
const started = (count: number) => vi.waitFor(() => expect(processes()).toHaveLength(count), PATIENCE);
const ended = (patience = {}) => vi.waitFor(() => expect(processes().filter(isRunning)).toEqual([]), patience);
const passSeconds = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000);

const resultOf = (attempt: Promise<unknown>) =>
  attempt.then(() => 'connected', ({ message }: Error) => (isLoginRequired(message) ? 'login required' : message));
const run = (client: Client, command: string, input: string | Buffer = '') => new Promise<Buffer>((resolve, reject) => {
  client.exec(command, (error, channel) => {
    if (error) return reject(error);
    const output: Buffer[] = [];
    channel.on('data', (chunk: Buffer) => output.push(chunk)).on('close', () => resolve(Buffer.concat(output)));
    channel.end(input);
  });
});

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'wayterm-proxy-'));
  fs.writeFileSync(path.join(home, 'proxy.js'), SCRIPT);
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('SHELL', '/bin/sh');
  vi.stubEnv('SSH_AUTH_SOCK', undefined);
  forgetLoginEnvironment();
  // The limits are those of the app, only the clock runs faster.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  server = await startSshServer({ session: shellSession(home) });
  savedHosts = [];
  links = testLinks(() => savedHosts, {
    answers: ({ phase }) => (phase === 'question' ? { kind: 'answers', answers: [CODE] } : undefined),
  }).links;
});
afterEach(async () => {
  vi.useRealTimers();
  links.closeAll();
  stopProxyCommands();
  server.stop();
  otherServer?.stop();
  otherServer = null;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await ended(PATIENCE);
  fs.rmSync(home, { recursive: true, force: true });
});

describe('tokens', () => {
  it('are replaced like in OpenSSH', () => {
    const host = testHost(2222, { hostname: 'web.example.com', username: 'max', proxyCommand: 'p -u %r --to=%h:%p "%n" 100%% #x' });
    expect(expandProxyCommand(host)).toBe('p -u max --to=web.example.com:2222 "web.example.com" 100% #x');
  });

  it.each(['%x', '%', '%C'])('must be known (%s)', (token) => {
    expect(() => expandProxyCommand(testHost(22, { proxyCommand: `nc ${token}` }))).toThrow(`„${token}“`);
  });

  it('never bring anything into the command that the shell would interpret', () => {
    const isAccepted = (host: Partial<SSHHost>) => {
      try {
        return Boolean(expandProxyCommand(testHost(22, host)));
      } catch {
        return false;
      }
    };
    const unsafe = ['-oProxyCommand=x', 'a;b', 'a b', '$(id)', '`id`', 'a|b', 'a&b', "a'b", 'a"b', 'a\\b', 'a<b', 'a>b', 'a\nb', 'a\u007fb', '{a,b}', '(a)'];
    expect(unsafe.filter((value) => isAccepted({ hostname: value, proxyCommand: 'nc %h' }))).toEqual([]);
    expect(unsafe.filter((value) => isAccepted({ username: value, proxyCommand: 'nc %r' }))).toEqual([]);
    // What the command does not use does no harm.
    expect(unsafe.filter((value) => isAccepted({ username: value, proxyCommand: 'nc %h' }))).toEqual(unsafe);

    const usual = ['web-1.example.com', '2001:db8::1', 'fe80::1%en0', 'i-0123456789abcdef0', 'büro.example.com', 'max@firma.de', 'user_1'];
    expect(usual.filter((value) => isAccepted({ hostname: value, username: value, proxyCommand: '%r@%h' }))).toEqual(usual);
  });
});

describe('connection through a proxy command', () => {
  it('reaches a host that only the command knows, lasts and loses no data', async () => {
    const { client } = await links.connect(proxied(PROXY));
    await passSeconds(600);
    const data = randomBytes(2_000_000);
    expect(data.equals(await run(client, 'cat', data))).toBe(true);
  });

  it('is lost when the command or the server ends', async () => {
    const [byServer, byCommand] = [await links.connect(proxied(PROXY)), await links.connect(proxied(PROXY))];
    const lost: string[] = [];
    byServer.onLost(() => lost.push('server'));
    byCommand.onLost(() => lost.push('command'));
    process.kill(processes()[1], 'SIGKILL');
    // The app still writes to the dead command, which must not crash it.
    execFileSync('/bin/sleep', ['0.05']);
    byCommand.client.exec('true', () => {});
    await vi.waitFor(() => expect(lost).toEqual(['command']), PATIENCE);
    server.dropConnections();
    await vi.waitFor(() => expect(lost).toEqual(['command', 'server']), PATIENCE);
  });

  it.each<[string, number, (link: SshLink) => void]>([
    ['chain', 1, (link) => link.close()],
    ['stubborn', 2, () => links.closeAll()],
  ])('ends with all processes of the command (%s)', async (kind, seconds, close) => {
    const link = await links.connect(proxied(`${PROXY} ${kind}`));
    await started(2);
    close(link);
    await passSeconds(seconds);
    await ended();
  });

  it.each<[string, string, (attempt: AbortController) => void]>([
    ['the user gives up', ABORT_MESSAGE, (attempt) => attempt.abort()],
    ['the window is closed', LOGIN_CANCELLED, () => links.cancelLogins()],
    ['all connections are closed', LOGIN_CANCELLED, () => links.closeAll()],
  ])('ends a command that still waits when %s', async (_case, message, cancel) => {
    const attempt = new AbortController();
    const result = resultOf(links.connect(proxied(`${PROXY} browser`), { signal: attempt.signal }));
    await started(1);
    cancel(attempt);
    expect(await result).toBe(message);
    await passSeconds(1);
    await ended();
  });

  it('can be given up before the command starts, and tried again at once', async () => {
    const startupFilesRun = path.join(home, 'busy');
    fs.writeFileSync(startupFilesRun, '');
    fs.writeFileSync(path.join(home, '.profile'), 'while [ -e busy ]; do sleep 0.01; done\n');
    const host = proxied(PROXY);
    const giveUp = async () => {
      const attempt = new AbortController();
      const result = resultOf(links.connect(host, { signal: attempt.signal }));
      attempt.abort();
      expect(await result).toBe(ABORT_MESSAGE);
    };
    await giveUp();
    const next = resultOf(links.connect(host));
    fs.rmSync(startupFilesRun);
    expect(await next).toBe('connected');
    expect(processes()).toHaveLength(1);

    // The environment is known by now, so the command starts in the same moment.
    await giveUp();
    expect(await resultOf(links.connect(host))).toBe('connected');
    expect(processes().filter(isRunning)).toHaveLength(2);
  });

  it('ends at once together with the app', async () => {
    await links.connect(proxied(`${PROXY} chain`));
    void resultOf(links.connect(proxied(`${PROXY} browser`)));
    await started(3);
    stopProxyCommands();
    await ended();
  });

  it('works for a jump host, whose name is in front of its errors', async () => {
    otherServer = await startSshServer({ onClient: allowForwarding });
    const jump = testHost(otherServer.port, { id: 'sprung', label: 'Bastion', hostname: 'bastion.intern', proxyCommand: PROXY });
    const target = testHost(server.port, { jumpHostId: jump.id });
    savedHosts = [jump];
    const link = await links.connect(target);
    expect(String(await run(link.client, 'echo hallo'))).toBe('hallo\n');
    link.close();
    await passSeconds(3);
    await ended();
    savedHosts = [{ ...jump, proxyCommand: 'sh -c "exit 3"' }];
    expect(await resultOf(links.connect(target))).toBe(`${jumpHostErrorPrefix(jump)}Proxy-Befehl wurde beendet (Exit-Code 3).`);
  });

  it('is shared if the server asks for a code, but only by hosts with the same command', async () => {
    otherServer = await startSshServer({ auth: secondFactor({ steps: [{ prompt: 'Verification code: ', answer: CODE }] }).auth });
    const host = testHost(otherServer.port, { proxyCommand: PROXY });
    const [terminal, files] = await Promise.all([links.connect(host), links.connect(host)]);
    expect(files.client).toBe(terminal.client);
    expect(processes()).toHaveLength(1);
    const other = await links.connect({ ...host, proxyCommand: `${PROXY} ""` });
    expect(other.client).not.toBe(terminal.client);

    otherServer.dropConnections();
    await new Promise<void>(terminal.onLost);
    expect(await resultOf(links.connect(host, { automatic: true }))).toBe('login required');
    expect(processes()).toHaveLength(2);
  });

  it('is not used by the file manager any more after the command was changed', async () => {
    const files = new SFTPService(links);
    const host = proxied(PROXY);
    expect(await files.findExistingNames(host, '.', ['..']).then((names) => names.length === 1)).toBe(true);
    expect(await resultOf(files.findExistingNames({ ...host, proxyCommand: 'false' }, '.', ['..']).then((names) => names.length === 1))).toBe('Proxy-Befehl wurde beendet (Exit-Code 1).');
  });

  it('uses the environment of the login shell, and reads it again if a program was not found', async () => {
    const host = proxied('mein-proxy %p');
    expect(await resultOf(links.connect(host))).toMatch(/^Proxy-Befehl wurde beendet \(Exit-Code 127\): .*mein-proxy/);
    fs.mkdirSync(path.join(home, 'bin'));
    fs.writeFileSync(path.join(home, 'bin/mein-proxy'), `#!/bin/sh\nexec ${PROXY.replace('%p', '"$1"')}\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(home, '.profile'), 'export PATH="$HOME/bin:$PATH"\n');
    expect(await resultOf(links.connect(host))).toBe('connected');
  });
});

describe('a command that fails', () => {
  it('is reported with exit code and error output on one line, never as a refused login', async () => {
    const output = 'authentication failed:\\n\\007\\033[31mgcloud auth login\\033[0m\\342\\200\\256\\r\\n';
    const message = await resultOf(links.connect(proxied(`sh -c 'printf "${output}" >&2; exit 3'`)));
    expect(message).toBe('Proxy-Befehl wurde beendet (Exit-Code 3): authentication failed: gcloud auth login');
    expect(isAuthError(message) || isHostKeyError(message)).toBe(false);
    expect(await resultOf(links.connect(proxied('true')))).toBe('Proxy-Befehl wurde beendet (Exit-Code 0).');
    expect(await resultOf(links.connect(proxied('echo hallo')))).toBe('SSH-Verbindung wurde vor dem Abschluss des Handshakes geschlossen.');
    vi.stubEnv('SHELL', '/gibt/es/nicht');
    expect(await resultOf(links.connect(proxied('true')))).toBe('Proxy-Befehl konnte nicht gestartet werden (spawn /gibt/es/nicht ENOENT).');
  });

  it('is reported even if it leaves a program behind that keeps its output open', async () => {
    const result = resultOf(links.connect(proxied(`sh -c 'echo $$ >> processes; sleep 8 & echo $! >> processes; exit 3'`)));
    await started(2);
    await vi.waitFor(() => expect(isRunning(processes()[0])).toBe(false));
    await passSeconds(1);
    expect(await result).toBe('Proxy-Befehl wurde beendet (Exit-Code 3).');
  });

  it('is not even started if that would be in vain', async () => {
    const host = proxied(PROXY);
    expect(await resultOf(links.connect({ ...host, password: undefined }))).toBe(PASSWORD_MISSING);
    expect(await resultOf(links.connect(host, { automatic: true, neededUserBefore: true }))).toBe('login required');
    expect(await resultOf(links.connect({ ...host, hostname: 'a$(touch pwned)', proxyCommand: `${PROXY} %h` }))).toMatch(/„a\$\(touch pwned\)“ nicht verwenden/);

    expect(isAuthError(await resultOf(links.connect({ ...host, password: 'falsch' })))).toBe(true);
    expect(processes()).toHaveLength(1);
    expect(fs.existsSync(path.join(home, 'pwned'))).toBe(false);
  });
});

describe('a command that waits', () => {
  it('has three minutes for a login of the user, who gets a hint after 5 s, also in a tab that joins later', async () => {
    const hints: string[] = [];
    const connect = () => links.connect(proxied(`${PROXY} browser`), { onHint: (text) => hints.push(text) });
    const attempts = [connect()];
    await started(1);
    await passSeconds(1);
    expect(hints).toEqual([]);
    await passSeconds(4);
    expect(hints).toEqual([PROXY_HINT]);
    attempts.push(connect());
    await passSeconds(170);
    answerInBrowser('done');
    await Promise.all(attempts);
    await passSeconds(10);
    expect(hints).toEqual([PROXY_HINT, PROXY_HINT]);
  });

  it('is ended after three minutes, and its words are shown', async () => {
    const result = resultOf(links.connect(proxied(`${PROXY} browser`)));
    await started(1);
    await passSeconds(180);
    expect(await result).toBe('Proxy-Befehl hat nach 180 s noch keine Verbindung hergestellt: Open https://example.com/login');
    await ended();
  });

  it('is started once for all tabs that come back, for 20 s, and not again before the user has logged in', async () => {
    const host = proxied(`${PROXY} browser`);
    answerInBrowser('done');
    const tabs = await Promise.all([links.connect(host), links.connect(host), links.connect(host)]);
    const comeBack = () => Promise.all(tabs.map(() => resultOf(links.connect(host, { automatic: true }))));
    // The next morning the login in the browser has expired.
    fs.rmSync(path.join(home, 'browser'));
    server.dropConnections();
    await Promise.all(tabs.map(({ onLost }) => new Promise<void>(onLost)));

    let isOver = false;
    const results = comeBack().finally(() => { isOver = true; });
    await started(4);
    await passSeconds(15);
    expect(isOver).toBe(false);
    await passSeconds(5);
    expect(await results).toEqual(['login required', 'login required', 'login required']);
    await ended();
    expect(await comeBack()).toEqual(['login required', 'login required', 'login required']);
    expect(processes()).toHaveLength(4);

    const attempt = links.connect(host);
    await started(5);
    answerInBrowser('done');
    await attempt;
    expect(await comeBack()).toEqual(['connected', 'connected', 'connected']);
  });

  it('is started once more for the user, who has more time than an automatic attempt', async () => {
    const host = proxied(`${PROXY} browser`);
    const automatic = resultOf(links.connect(host, { automatic: true }));
    await started(1);
    const [terminal, files] = [links.connect(host), links.connect(host)].map(resultOf);
    await started(2);
    await passSeconds(20);
    expect(await automatic).toBe('login required');
    await passSeconds(100);
    expect(processes()).toHaveLength(2);
    answerInBrowser('done');
    expect(await Promise.all([terminal, files])).toEqual(['connected', 'connected']);
  });

  it('does not hold up the tabs any more once the user has got through', async () => {
    // Only the first process hangs.
    const host = proxied(`sh -c 'mkdir first && echo $$ >> processes && exec sleep 10; exec ${PROXY}'`);
    const comeBack = () => resultOf(links.connect(host, { automatic: true }));
    const tabs = [comeBack(), comeBack()];
    await started(1);
    expect(await resultOf(links.connect(host))).toBe('connected');
    await passSeconds(20);
    expect(await Promise.all(tabs)).toEqual(['connected', 'connected']);
    expect(await comeBack()).toBe('connected');
  });

  it.each([
    { seconds: 1, meaning: 'is tried again', result: 'Proxy-Befehl wurde beendet (Exit-Code 3): Open https://example.com/login', attempts: 2 },
    { seconds: 5, meaning: 'needs the user first', result: 'login required', attempts: 1 },
  ])('and fails after $seconds s $meaning', async ({ seconds, result, attempts }) => {
    const reconnect = () => resultOf(links.connect(proxied(`${PROXY} browser`), { automatic: true }));
    const first = reconnect();
    await started(1);
    await passSeconds(seconds);
    answerInBrowser('refused');
    expect(await first).toBe(result);
    expect(await reconnect()).toBe(result);
    expect(processes()).toHaveLength(attempts);
  });

  it('on a jump host needs one login for all hosts behind it', async () => {
    otherServer = await startSshServer({ onClient: allowForwarding });
    savedHosts = [testHost(otherServer.port, { id: 'sprung', proxyCommand: `${PROXY} browser` })];
    const targets = ['anna', 'max'].map((username) => testHost(server.port, { username, jumpHostId: 'sprung' }));
    const comeBack = () => Promise.all(targets.map((target) => resultOf(links.connect(target, { automatic: true }))));
    const results = comeBack();
    await started(1);
    await passSeconds(20);
    expect(await results).toEqual(['login required', 'login required']);
    expect(await comeBack()).toEqual(['login required', 'login required']);
    expect(processes()).toHaveLength(1);

    const hints: string[] = [];
    const attempt = links.connect(targets[0], { onHint: (text) => hints.push(text) });
    await started(2);
    await passSeconds(5);
    expect(hints).toEqual([PROXY_HINT]);
    answerInBrowser('done');
    await attempt;
    expect(await comeBack()).toEqual(['connected', 'connected']);
  });

  it.each<[string, string, () => unknown]>([
    ['the server then stays silent', 'Zeitüberschreitung beim SSH-Handshake mit 127.0.0.1:', () => passSeconds(30)],
    ['it breaks down later', 'Proxy-Befehl wurde beendet (SIGKILL)', () => process.kill(processes()[0], 'SIGKILL')],
  ])('and reaches the server does not need the user if %s', async (_case, message, fail) => {
    let received = 0;
    const silent = net.createServer((socket) => {
      socket.write('SSH-2.0-stumm\r\n');
      socket.on('data', (chunk) => { received += chunk.length; }).on('error', () => {});
    });
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    const { port } = silent.address() as AddressInfo;
    const result = resultOf(links.connect(testHost(port, { proxyCommand: `${PROXY} browser` }), { automatic: true }));
    await started(1);
    await passSeconds(10);
    answerInBrowser('done');
    // The app sends its proposal for the keys as soon as it has read the greeting.
    await vi.waitFor(() => expect(received).toBeGreaterThan(200), PATIENCE);
    await fail();
    expect(await result).toContain(message);
    silent.close();
  });
});
