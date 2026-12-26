import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { utils } from 'ssh2';
import type { AuthContext, ParsedKey, ServerChannel, Session } from 'ssh2';
import { deployKey, deployScript, parsePublicKey } from '../electron/services/KeyDeployment';
import { RemoteCommands } from '../electron/services/RemoteCommands';
import type { SshLinks } from '../electron/services/SshLinks';
import type { SSHHost } from '../src/types';
import type { WithCredentials } from '../src/hooks/useLoginDialogs';
import { connectWithCredentials, LOGIN_CANCELLED, LOGIN_REJECTED, PASSPHRASE_NEEDED, PASSWORD_MISSING, splitServerText, type SecretRequest } from '../src/utils/credentials';
import { hostWithKey, judgeLoginError, keyTestHost, testKeyLogin, usesKey } from '../src/utils/keyDeployment';
import { startFakeAgent } from './helpers/fakeAgent';
import { testLinks } from './helpers/links';
import { newEd25519Key, secondFactor, startSshServer, TEST_PASSWORD, testHost } from './helpers/sshTestServer';

vi.mock('electron', () => ({}));
delete process.env.SSH_AUTH_SOCK;

const parse = (content: string) => utils.parseKey(content) as ParsedKey;
const bodyOf = (key: ParsedKey) => key.getPublicSSH().toString('base64');
const publicKeyOf = (key: ParsedKey, comment = 'ich@mac') => `ssh-ed25519 ${bodyOf(key)} ${comment}`.trim();

const KEY = publicKeyOf(parse(newEd25519Key()));
const [TYPE, BODY] = KEY.split(' ');
const OTHER = publicKeyOf(parse(newEd25519Key()), 'andere');

/** $HOME on the server. */
let home: string;
/** Programs that the server finds before its own. */
let bin: string;
let links: SshLinks;
let commands: RemoteCommands;

const inHome = (name: string) => path.join(home, name);
const authorized = () => fs.readFileSync(inHome('.ssh/authorized_keys'), 'utf8');
const modeOf = (name: string) => (fs.statSync(inHome(name)).mode & 0o777).toString(8);
const writeAuthorized = (content: string, mode = 0o600) => {
  fs.mkdirSync(inHome('.ssh'), { mode: 0o700 });
  fs.writeFileSync(inHome('.ssh/authorized_keys'), content, { mode });
};
const program = (name: string, script: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-home-'));
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-bin-'));
  ({ links } = testLinks());
  commands = new RemoteCommands(links);
});
afterEach(() => {
  commands.closeAll();
  links.closeAll();
  vi.unstubAllEnvs();
  spawnSync('chmod', ['-R', 'u+rwX', home]);
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(bin, { recursive: true, force: true });
});

/** Like sshd: every command runs in the login shell of the user, whose home is a temporary folder. */
const loginShell = (shell = '/bin/sh', env: NodeJS.ProcessEnv = {}) => (session: Session): void => {
  session.on('exec', (accept, _reject, { command }) => {
    const channel = accept();
    const child = spawn(shell, ['-c', command], { cwd: '/', env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, LANG: 'de_DE.UTF-8', ...env } });
    channel.pipe(child.stdin);
    child.stdin.on('error', () => {});
    child.stdout.pipe(channel, { end: false });
    child.stderr.pipe(channel.stderr, { end: false });
    child.on('close', (code) => {
      channel.exit(code ?? 1);
      channel.end();
    });
  });
};

async function start(session = loginShell(), auth?: (ctx: AuthContext) => void): Promise<SSHHost> {
  const server = await startSshServer({ session, auth });
  onTestFinished(server.stop);
  return testHost(server.port);
}

describe('the public key', () => {
  it.each(['ecdsa', 'rsa'] as const)('may be of the type %s', (type) => {
    const { public: publicKey } = utils.generateKeyPairSync(type as 'rsa', { bits: type === 'rsa' ? 2048 : 384 });
    expect(parsePublicKey(publicKey).line).toBe(publicKey.trim());
  });

  it('is written as one clean line', () => {
    expect(parsePublicKey(`  ${TYPE}\t${BODY}   a\tb \r\n`).line).toBe(`${TYPE} ${BODY} a b`);
    expect(parsePublicKey(`${TYPE} ${BODY}\n`).line).toBe(`${TYPE} ${BODY}`);
  });

  it.each([
    ['nothing', '', 'kein öffentlicher Schlüssel'],
    ['a word', 'ssh-ed25519', 'kein öffentlicher Schlüssel'],
    ['a second line', `${KEY}\n${OTHER}`, 'kein öffentlicher Schlüssel'],
    ['a line break in the comment', `${TYPE} ${BODY} a\rb`, 'kein öffentlicher Schlüssel'],
    ['a private key', newEd25519Key(), 'kein öffentlicher Schlüssel'],
    ['options', `command="ls" ${KEY}`, 'Diese Art'],
    ['an unknown type', `ssh-foo ${BODY}`, 'Diese Art'],
    ['a certificate', `ssh-ed25519-cert-v01@openssh.com ${BODY}`, 'Diese Art'],
    ['the wrong type', `ssh-rsa ${BODY}`, 'beschädigt'],
    ['a missing end', `${TYPE} ${BODY.slice(0, -8)}`, 'beschädigt'],
    ['something after the key', `${TYPE} ${Buffer.concat([Buffer.from(BODY, 'base64'), Buffer.from('mehr!!')]).toString('base64')}`, 'beschädigt'],
    ['a command', `${TYPE} ${BODY.slice(0, 40)}';id;'`, 'beschädigt'],
  ])('is refused if it is %s', async (_case, text, message) => {
    const runScript = vi.fn();
    await expect(deployKey({ runScript }, testHost(1), text)).rejects.toThrow(message);
    expect(runScript).not.toHaveBeenCalled();
  });
});

describe('a key on the server', () => {
  it('gets the folder and the file it needs, for nobody else to read', async () => {
    const host = await start();
    expect(await deployKey(commands, host, KEY)).toBe('added');
    expect(authorized()).toBe(`${KEY}\n`);
    expect([modeOf('.ssh'), modeOf('.ssh/authorized_keys')]).toEqual(['700', '600']);
    expect(await deployKey(commands, host, KEY)).toBe('present');
    expect(authorized()).toBe(`${KEY}\n`);
  });

  it('is added to the others, whose file stays as it is', async () => {
    writeAuthorized(`# Büro\n${OTHER}\n`, 0o640);
    fs.chmodSync(inHome('.ssh'), 0o750);
    expect(await deployKey(commands, await start(), KEY)).toBe('added');
    expect(authorized()).toBe(`# Büro\n${OTHER}\n${KEY}\n`);
    expect([modeOf('.ssh'), modeOf('.ssh/authorized_keys')]).toEqual(['750', '640']);
  });

  it('gets a line of its own if the last one has no end', async () => {
    writeAuthorized(OTHER);
    expect(await deployKey(commands, await start(), KEY)).toBe('added');
    expect(authorized()).toBe(`${OTHER}\n${KEY}\n`);
  });

  it('may have any comment', async () => {
    const comment = `it's "$HOME" \`id\` \\n %s ü`;
    expect(await deployKey(commands, await start(), `${TYPE} ${BODY} ${comment}`)).toBe('added');
    expect(authorized()).toBe(`${TYPE} ${BODY} ${comment}\n`);
  });

  it('follows a link to the file', async () => {
    writeAuthorized('');
    fs.renameSync(inHome('.ssh/authorized_keys'), inHome('keys'));
    fs.symlinkSync('../keys', inHome('.ssh/authorized_keys'));
    expect(await deployKey(commands, await start(), KEY)).toBe('added');
    expect(fs.readFileSync(inHome('keys'), 'utf8')).toBe(`${KEY}\n`);
  });

  it.each([
    ['without a comment', `${TYPE} ${BODY}`],
    ['with another comment', `${TYPE} ${BODY} jemand anders`],
    ['with other blanks', `  ${TYPE}\t ${BODY}\t`],
    ['with options', `restrict,pty ${KEY}`],
    ['with options that contain blanks and quotation marks', `from="10.0.0.0/8",command="echo \\"a b\\" ssh-rsa AAAA" ${KEY}`],
    ['with a comment in an old character set', `${TYPE} ${BODY} M\xfcller`],
    ['between others', `${OTHER}\n\n${KEY}\n${OTHER}`],
  ])('is recognised %s', async (_case, content) => {
    writeAuthorized('');
    fs.writeFileSync(inHome('.ssh/authorized_keys'), content, 'latin1');
    expect(await deployKey(commands, await start(), KEY)).toBe('present');
    expect(fs.readFileSync(inHome('.ssh/authorized_keys'), 'latin1')).toBe(content);
  });

  it.each([
    ['is commented out', `# ${KEY}`],
    ['is commented out without a blank', `\t#${KEY}`],
    ['stands in the options of another', `command="x ${TYPE} ${BODY}" ${OTHER}`],
    ['stands in the comment of another', `${OTHER} ${TYPE} ${BODY}`],
    ['goes on differently', `${TYPE} ${BODY}AAAA`],
    ['has another type', `ssh-rsa ${BODY}`],
  ])('does not count if it %s', async (_case, line) => {
    writeAuthorized(`${line}\n`);
    expect(await deployKey(commands, await start(), KEY)).toBe('added');
    expect(authorized()).toBe(`${line}\n${KEY}\n`);
  });

  it('gets its SELinux mark back', async () => {
    program('restorecon', `echo "$@" >> "$HOME/marks"; echo laut; cat`);
    expect(await deployKey(commands, await start(), KEY)).toBe('added');
    expect(fs.readFileSync(inHome('marks'), 'utf8')).toBe('-F .ssh .ssh/authorized_keys\n');
  });

  it('goes to the place of Dropbear for root on OpenWrt', () => {
    fs.writeFileSync(inHome('release'), '');
    fs.mkdirSync(inHome('dropbear'));
    program('id', 'echo 0');
    const script = deployScript(parsePublicKey(KEY), 'ENDE').replace('/etc/openwrt_release', inHome('release')).replace('/etc/dropbear', inHome('dropbear'));
    const { stdout } = spawnSync('/bin/sh', ['-s'], { input: script, env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` } });
    expect(String(stdout)).toBe('\nENDE added\n');
    expect(fs.readFileSync(inHome('dropbear/authorized_keys'), 'utf8')).toBe(`${KEY}\n`);
    expect(fs.existsSync(inHome('.ssh'))).toBe(false);
  });

  // On other systems `sh` is one of these.
  it.each(['/bin/bash', '/bin/dash', '/bin/ksh', '/bin/zsh'].filter((shell) => fs.existsSync(shell)))('is added by %s as well', async (shell) => {
    fs.symlinkSync(shell, path.join(bin, 'sh'));
    writeAuthorized(`restrict ${OTHER}`);
    const host = await start();
    expect(await deployKey(commands, host, KEY)).toBe('added');
    expect(await deployKey(commands, host, KEY)).toBe('present');
    expect(await deployKey(commands, host, OTHER)).toBe('present');
    expect(authorized()).toBe(`restrict ${OTHER}\n${KEY}\n`);
  });

  it.each([
    ['/bin/tcsh', '.tcshrc', 'echo "wayterm-0 added"; echo Willkommen'],
    ['/bin/zsh', '.zshenv', 'echo "wayterm-0 added"; printf Willkommen'],
  ])('is not confused by the greeting of %s', async (shell, startupFile, greeting) => {
    fs.writeFileSync(inHome(startupFile), `${greeting}\n`);
    writeAuthorized(`${KEY}\n`);
    expect(await deployKey(commands, await start(loginShell(shell)), KEY)).toBe('present');
  });
});

describe('a key that cannot be added', () => {
  const failure = async (host: SSHHost) => {
    const error = await deployKey(commands, host, KEY).then(() => null, (reason: Error) => reason);
    return splitServerText(error!.message);
  };

  it.each([
    ['the folder', () => fs.chmodSync(home, 0o500)],
    ['the file', () => { writeAuthorized(`${OTHER}\n`, 0o400); }],
    ['a file in the folder', () => { fs.mkdirSync(inHome('.ssh'), { mode: 0o500 }); }],
  ])('because of the rights of %s', async (_case, prepare) => {
    prepare();
    const { message, serverText } = await failure(await start());
    expect(message).toContain('Du darfst ~/.ssh/authorized_keys auf dem Server nicht ändern.');
    expect(serverText).toMatch(/Permission denied/);
  });

  it('because the file is not to be read', async () => {
    writeAuthorized(`${OTHER}\n`, 0o200);
    expect((await failure(await start())).message).toContain('Du darfst ~/.ssh/authorized_keys auf dem Server nicht lesen.');
  });

  it('because something else is in the way', async () => {
    fs.writeFileSync(inHome('.ssh'), '');
    expect(await failure(await start())).toEqual({
      message: 'Der Schlüssel lässt sich auf dem Server nicht eintragen.',
      serverText: expect.stringContaining('File exists'),
    });
  });

  it('because there is no home', async () => {
    expect((await failure(await start(loginShell('/bin/sh', { HOME: inHome('weg') })))).message).toContain('Dein Home-Verzeichnis gibt es auf dem Server nicht.');
  });

  /** Server that answers the script in its own way. */
  const answering = (reply: (channel: ServerChannel, mark: string) => void) => (session: Session): void => {
    session.on('exec', (accept) => {
      const channel = accept();
      let script = '';
      channel.on('data', (chunk: Buffer) => { script += String(chunk); });
      channel.on('end', () => {
        reply(channel, /wayterm-[0-9a-f]+/.exec(script)![0]);
        channel.end();
      });
    });
  };

  it.each([
    ['sh: 30: cannot create .ssh/authorized_keys: Read-only file system', 'schreibgeschützt'],
    ['sh: printf: write error: No space left on device', 'kein Speicherplatz'],
    ["mkdir: can't create directory '.ssh': Disk quota exceeded", 'kein Speicherplatz'],
  ])('because of „%s“', async (reason, expected) => {
    const { message, serverText } = await failure(await start(answering((channel, mark) => {
      channel.write(`Willkommen\n${mark} write ${reason}\n`);
      channel.exit(0);
    })));
    expect(message).toContain(expected);
    expect(serverText).toBe(reason);
  });

  it('and says so if it is not there afterwards', async () => {
    // Everything goes well, but nothing is written.
    program('tail', 'rm -f "$HOME/.ssh/authorized_keys"');
    writeAuthorized(`${OTHER}\n`);
    expect((await failure(await start())).message).toContain('steht nach dem Eintragen nicht in der Datei');
  });

  it('because there is no sh', async () => {
    const { message, serverText } = await failure(await start(answering((channel) => {
      channel.stderr.write('sh: not found\n');
      channel.exit(127);
    })));
    expect(message).toMatch(/^Auf dem Server fehlt das Programm „sh“\. .*von Hand ein\.$/);
    expect(serverText).toBe('sh: not found');
  });

  it('because the account runs no commands', async () => {
    const { message, serverText } = await failure(await start(answering((channel) => {
      channel.write('This account is currently not available.\r\n');
      channel.exit(1);
    })));
    expect(message).toMatch(/^Der Server hat den Befehl zum Eintragen nicht ausgeführt\./);
    expect(serverText).toBe('This account is currently not available.');
  });

  it('because the server does not answer', async () => {
    const runScript = async () => ({ stdout: '', stderr: '', code: null, isTimedOut: true, isTruncated: false, durationMs: 30_000 });
    await expect(deployKey({ runScript }, testHost(1), KEY)).rejects.toThrow(/zu lange nicht geantwortet.*nicht doppelt/);
  });
});

describe('the login test after that', () => {
  /** Lets in with the keys of `authorized_keys`, or with the password if `hasPassword`. */
  const byFile = (hasPassword = true) => (ctx: AuthContext): void => {
    const lines = fs.existsSync(inHome('.ssh/authorized_keys')) ? authorized().split('\n') : [];
    if (ctx.method === 'publickey' && lines.some((line) => line.includes(ctx.key.data.toString('base64')))) {
      const key = utils.parseKey(`${ctx.key.algo} ${ctx.key.data.toString('base64')}`) as ParsedKey;
      if (!ctx.signature || key.verify(ctx.blob!, ctx.signature, ctx.hashAlgo)) return ctx.accept();
    }
    if (ctx.method === 'password' && ctx.password === TEST_PASSWORD) return ctx.accept();
    ctx.reject(hasPassword ? ['publickey', 'password'] : ['publickey']);
  };
  const keyFile = () => {
    const content = newEd25519Key();
    fs.writeFileSync(inHome('schluessel'), content, { mode: 0o600 });
    return { path: inHome('schluessel'), publicKey: publicKeyOf(parse(content)) };
  };
  const test = (host: SSHHost, keyPath: string) =>
    commands.testLogin(keyTestHost(host, keyPath)).then(() => 'works', (error: Error) => judgeLoginError(error.message));

  it('works with the key, and with the host as it is saved then', async () => {
    const key = keyFile();
    const host = await start(loginShell(), byFile());
    expect(await test(host, key.path)).toEqual({ state: 'rejected' });
    await deployKey(commands, host, key.publicKey);
    expect(await test(host, key.path)).toBe('works');
    await commands.testLogin(hostWithKey(host, key.path));
  });

  it('is not satisfied by the password', async () => {
    const key = keyFile();
    const host = await start(loginShell(), byFile());
    expect(host.password).toBe(TEST_PASSWORD);
    expect(await test(host, key.path)).toEqual({ state: 'rejected' });
  });

  it('knows that the server wants the password in addition', async () => {
    const key = keyFile();
    const { auth } = secondFactor({ steps: [], first: { method: 'publickey', accepts: (ctx) => bodyOf(parse(fs.readFileSync(key.path, 'utf8'))) === (ctx as { key: { data: Buffer } }).key.data.toString('base64') } });
    const server = await startSshServer({
      auth: (ctx, client) => {
        const reject = ctx.reject.bind(ctx);
        ctx.reject = ((methods: string[], partial: boolean) => reject((partial ? ['password'] : methods) as never, partial)) as never;
        auth(ctx, client);
      },
    });
    onTestFinished(server.stop);
    expect(await test(testHost(server.port), key.path)).toEqual({ state: 'needsPassword' });
  });

  it('logs in anew, even if a connection with this key is open', async () => {
    const key = keyFile();
    let logins = 0;
    const { auth } = secondFactor({ steps: [{ prompt: 'Code: ', answer: '1' }], first: { method: 'publickey', accepts: () => true } });
    const server = await startSshServer({ auth, onClient: (client) => client.on('ready', () => { logins++; }) });
    onTestFinished(server.stop);
    const answering = testLinks(() => [], { answers: ({ phase }) => (phase === 'question' ? { kind: 'answers', answers: ['1'] } : undefined) });
    onTestFinished(() => answering.links.closeAll());
    const host = testHost(server.port, { authType: 'key', password: undefined, keyPath: key.path });
    const terminal = await answering.links.connect(host);
    await new RemoteCommands(answering.links).testLogin(host);
    expect(logins).toBe(1);
    await new RemoteCommands(answering.links).testLogin(keyTestHost(host, key.path));
    expect(logins).toBe(2);
    terminal.close();
  });

  it('is not satisfied by the open connection of another host with this key, nor by that of the last test', async () => {
    const key = keyFile();
    let logins = 0;
    const server = await startSshServer({
      auth: (ctx) => {
        // Slow, so everybody who logs in the same way shares the connection.
        if (ctx.method === 'password' && ctx.password === TEST_PASSWORD) setTimeout(() => ctx.accept(), 100);
        else byFile()(ctx);
      },
      onClient: (client) => client.on('ready', () => { logins++; }),
    });
    onTestFinished(server.stop);
    const { links: slowLinks } = testLinks(undefined, { timing: { personMs: 20 } });
    onTestFinished(() => slowLinks.closeAll());
    commands = new RemoteCommands(slowLinks);
    // The server does not know the key yet, so this one gets in with its password.
    const terminal = await slowLinks.connect(testHost(server.port, { id: 'other', authType: 'key', keyPath: key.path }));
    onTestFinished(terminal.close);
    const host = testHost(server.port);
    expect(await test(host, key.path)).toEqual({ state: 'rejected' });
    writeAuthorized(`${key.publicKey}\n`);
    logins = 0;
    expect([await test(host, key.path), await test(host, key.path)]).toEqual(['works', 'works']);
    expect(logins).toBe(2);
  });

  it('is not satisfied by a server that lets in everybody who has no password', async () => {
    const key = keyFile();
    const host = await start(loginShell(), (ctx) => (ctx.method === 'none' ? ctx.accept() : byFile()(ctx)));
    expect(await test(host, key.path)).toEqual({ state: 'rejected' });
    writeAuthorized(`${key.publicKey}\n`);
    expect(await test(host, key.path)).toBe('works');
  });

  it('does not blame the server for a key file that is gone', async () => {
    const agent = await startFakeAgent(inHome('agent'), [parse(newEd25519Key())]);
    onTestFinished(agent.stop);
    vi.stubEnv('SSH_AUTH_SOCK', inHome('agent'));
    expect(await test(await start(loginShell(), byFile()), inHome('weg'))).toEqual({ state: 'failed', message: 'Die Schlüsseldatei gibt es nicht mehr.' });
  });

  it('is not satisfied by another key of the agent', async () => {
    const key = keyFile();
    const other = parse(newEd25519Key());
    writeAuthorized(`${publicKeyOf(other)}\n`);
    const agent = await startFakeAgent(inHome('agent'), [other]);
    onTestFinished(agent.stop);
    vi.stubEnv('SSH_AUTH_SOCK', inHome('agent'));
    expect(await test(await start(loginShell(), byFile(false)), key.path)).toEqual({ state: 'rejected' });
  });
});

describe('the dialog', () => {
  const KEY_PATH = '/Users/max/.ssh/id_neu';
  const host = testHost(22, { id: 'web' });
  /** Stored hosts; the user answers every question with `secret`, or closes it without one. */
  const user = (stored: SSHHost[], secret?: string) => {
    const asked: SecretRequest[] = [];
    const saved: SSHHost[] = [];
    const withCredentials: WithCredentials = (target, connect) => connectWithCredentials(target, connect, {
      getHosts: () => stored,
      ask: async (request) => {
        asked.push(request);
        return secret === undefined ? null : { secret, save: true };
      },
      save: async (changed) => saved.push(changed),
    });
    return { asked, saved, withCredentials };
  };
  const run = (target: SSHHost, withCredentials: WithCredentials, ...errors: (string | undefined)[]) => {
    const testLogin = vi.fn(async (_host: SSHHost) => {
      const error = errors.shift();
      if (error) throw new Error(error);
    });
    return { testLogin, result: testKeyLogin(target, KEY_PATH, { withCredentials, testLogin, signal: new AbortController().signal }) };
  };

  it('never asks for the password, which would only hide that the key does not work', async () => {
    const { asked, withCredentials } = user([host], 'geheim');
    const { result, testLogin } = run(host, withCredentials, `${LOGIN_REJECTED} Nachricht des Servers: „nein“`);
    expect(await result).toEqual({ check: { state: 'rejected', serverText: 'nein' } });
    expect(asked).toEqual([]);
    expect(testLogin.mock.calls[0][0]).toMatchObject({ authType: 'key', keyPath: KEY_PATH, password: undefined });
    expect((await run(host, withCredentials, PASSWORD_MISSING).result).check).toEqual({ state: 'needsPassword' });
    expect(asked).toEqual([]);
  });

  it('asks for the passphrase and saves it once it has opened the key', async () => {
    const { asked, saved, withCredentials } = user([host], 'satz');
    expect(await run(host, withCredentials, PASSPHRASE_NEEDED).result).toEqual({ check: { state: 'works' }, passphrase: 'satz' });
    expect(asked).toMatchObject([{ kind: 'passphrase' }]);
    expect(saved).toEqual([{ ...host, passphrase: 'satz' }]);
    expect(hostWithKey(saved[0], KEY_PATH, 'satz')).toEqual({ ...host, authType: 'key', keyPath: KEY_PATH, passphrase: 'satz' });
  });

  it('does not save it for a host that stays as it is', async () => {
    const { saved, withCredentials } = user([host], 'satz');
    expect((await run(host, withCredentials, PASSPHRASE_NEEDED, LOGIN_REJECTED).result).check.state).toBe('rejected');
    expect(saved).toEqual([]);
  });

  it('keeps the passphrase of another key', async () => {
    const other = { ...host, authType: 'key' as const, keyPath: '/Users/max/.ssh/id_alt', passphrase: 'alt' };
    const { saved, withCredentials } = user([other], 'satz');
    const { result, testLogin } = run(other, withCredentials, PASSPHRASE_NEEDED);
    expect(await result).toEqual({ check: { state: 'works' }, passphrase: 'satz' });
    expect(testLogin.mock.calls.map(([{ passphrase }]) => passphrase)).toEqual([undefined, 'satz']);
    expect(saved).toEqual([]);
    expect(hostWithKey(other, KEY_PATH, 'satz').passphrase).toBeUndefined();
  });

  it('asks for the password of a jump host as always', async () => {
    const jump = testHost(23, { id: 'jump', label: 'Tor' });
    const behind = { ...host, jumpHostId: 'jump' };
    const { asked, withCredentials } = user([jump, behind], 'geheim');
    expect((await run(behind, withCredentials, `Jump-Host „Tor“ (127.0.0.1): ${LOGIN_REJECTED}`).result).check).toEqual({ state: 'works' });
    expect(asked).toMatchObject([{ kind: 'password', host: { id: 'jump' } }]);
  });

  it('tells a test that failed from one that the user has called off', async () => {
    const { withCredentials } = user([host]);
    expect((await run(host, withCredentials, 'Verbindung abgelehnt.').result).check).toEqual({ state: 'failed', message: 'Verbindung abgelehnt.' });
    expect((await run(host, withCredentials, PASSPHRASE_NEEDED).result).check).toEqual({ state: 'cancelled' });
    expect((await run(host, withCredentials, LOGIN_CANCELLED).result).check).toEqual({ state: 'cancelled' });
    const closed = AbortSignal.abort();
    const testLogin = vi.fn();
    expect((await testKeyLogin(host, KEY_PATH, { withCredentials, testLogin, signal: closed })).check).toEqual({ state: 'cancelled' });
    expect(testLogin).not.toHaveBeenCalled();
  });

  it('knows the hosts that use the key already', () => {
    const using = (keyPath: string | undefined, authType: SSHHost['authType'] = 'key') => usesKey({ ...host, authType, keyPath }, KEY_PATH);
    expect([using(KEY_PATH), using('~/.ssh/id_neu')]).toEqual([true, true]);
    expect([using(undefined), using('~/.ssh/id_neu.pub'), using('/Users/moritz/.ssh/id_neu'), using(KEY_PATH, 'password')]).toEqual([false, false, false, false]);
  });

  it('changes nothing but the login of the host', () => {
    const full: SSHHost = { ...host, group: 'Web', isProduction: true, startupCommand: 'htop', passphrase: 'alt', keyPath: '/alt' };
    expect(hostWithKey(full, KEY_PATH)).toEqual({ ...full, authType: 'key', keyPath: KEY_PATH, passphrase: undefined });
  });
});
