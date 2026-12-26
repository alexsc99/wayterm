import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import os from 'os';
import { Duplex } from 'stream';
import { SSHHost } from '../../src/types';
import { forgetLoginEnvironment, userShell } from './loginEnvironment';
import { plain } from './serverText';

/** After the end of the connection the command may finish on its own for this long. */
const EXIT_GRACE_MS = 1000;
const MAX_STDERR_CHARS = 500;
const COMMAND_NOT_FOUND = 127;

/** What OpenSSH refuses in host and user names, because the shell would interpret it. */
export const UNSAFE_VALUE = /^-|[\s'"`$\\;&<>|(){},\p{Cc}]/u;
/** What `cmd.exe` interprets in addition. */
const UNSAFE_FOR_CMD = /[%^!]/;

/** Replaces the tokens of a proxy command like OpenSSH. */
export function expandProxyCommand(host: SSHHost): string {
  const values: Record<string, string> = {
    h: host.hostname,
    n: host.hostname,
    p: String(host.port || 22),
    r: host.username,
  };
  return (host.proxyCommand ?? '').replace(/%(.?)/gu, (token, key: string) => {
    if (key === '%') return '%';
    const value = values[key];
    if (value === undefined) throw new Error(`Der Proxy-Befehl enthält „${token}“. Möglich sind %h, %p, %r, %n und %%.`);
    if (UNSAFE_VALUE.test(value) || (process.platform === 'win32' && UNSAFE_FOR_CMD.test(value))) throw new Error(`Der Proxy-Befehl kann „${value}“ nicht verwenden: Leerzeichen und Sonderzeichen der Shell sind darin nicht erlaubt.`);
    return value;
  });
}

const running = new Set<() => void>();

/** For the end of the app, which does not wait for commands to finish on their own. */
export function stopProxyCommands(): void {
  for (const stop of running) stop();
}

/** Starts a command line in the shell of the system. */
function startInShell(command: string, env: NodeJS.ProcessEnv): ChildProcessWithoutNullStreams {
  const cwd = os.homedir();
  if (process.platform === 'win32') {
    // With /s everything between the first and the last quote is the command, as it was typed.
    return spawn(env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${command}"`], { cwd, env, windowsHide: true, windowsVerbatimArguments: true });
  }
  // `detached` makes it the leader of a process group, which can be ended as a whole.
  return spawn(userShell(), ['-c', `exec ${command}`], { cwd, env, detached: true });
}

/**
 * Starts the proxy command of a host; its input and output are the connection to the server. The
 * command ends together with the stream, including the processes it has started itself.
 * It has `connectTimeoutMs` for the first byte of the server.
 */
export function startProxyCommand(host: SSHHost, env: NodeJS.ProcessEnv, connectTimeoutMs: number): Duplex {
  const child = startInShell(expandProxyCommand(host), env);
  let stderr = '';
  let isConnected = false;

  const signalGroup = (signal: NodeJS.Signals): void => {
    if (process.platform === 'win32') {
      // Windows knows neither signals nor process groups, but whose child a process is.
      if (child.pid && child.exitCode === null) {
        spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
      }
      return;
    }
    try {
      process.kill(-child.pid!, signal);
    } catch {
      // Not started or already gone
    }
  };
  const stop = (): void => signalGroup('SIGHUP');

  const stream = new Duplex({
    read: () => child.stdout.resume(),
    write: (chunk, _encoding, done) => {
      child.stdin.write(chunk, () => done());
    },
    final: (done) => {
      child.stdin.end();
      setTimeout(() => stream.destroy(), EXIT_GRACE_MS);
      done();
    },
    destroy: (error, done) => {
      clearTimeout(connectTimer);
      running.delete(stop);
      stop();
      setTimeout(() => signalGroup('SIGKILL'), EXIT_GRACE_MS);
      done(error);
    },
  });
  const fail = (reason: string): void => {
    // With `ssh -W` these are the words of a server.
    const details = plain(stderr).replace(/\s+/g, ' ');
    stream.destroy(new Error(`Proxy-Befehl ${reason}${details ? `: ${details}` : '.'}`));
  };
  const connectTimer = setTimeout(
    () => fail(`hat nach ${connectTimeoutMs / 1000} s noch keine Verbindung hergestellt`),
    connectTimeoutMs
  );
  const finish = (): void => {
    if (stream.destroyed) return;
    const { exitCode, signalCode } = child;
    if (exitCode === COMMAND_NOT_FOUND) forgetLoginEnvironment();
    if (stream.writableEnded || (exitCode === 0 && isConnected)) stream.destroy();
    else fail(exitCode === null ? `wurde beendet (${signalCode ?? 'Ausgabe geschlossen'})` : `wurde beendet (Exit-Code ${exitCode})`);
  };
  // Processes started by the command may keep its output open, so `close` can be a long time coming.
  const finishSoon = (): void => void setTimeout(finish, EXIT_GRACE_MS);

  running.add(stop);
  child.stdout.once('data', () => {
    isConnected = true;
    clearTimeout(connectTimer);
  });
  child.stdout.on('data', (chunk: Buffer) => {
    if (!stream.push(chunk)) child.stdout.pause();
  });
  child.stdout.once('end', finishSoon);
  child.stderr.setEncoding('utf8').on('data', (text: string) => {
    stderr = (stderr + text).slice(-MAX_STDERR_CHARS);
  });
  // EPIPE; the end of the process is reported below.
  child.stdin.on('error', () => {});
  child.once('error', (error) => fail(`konnte nicht gestartet werden (${error.message})`));
  child.once('exit', finishSoon);
  child.once('close', finish);
  return stream;
}
