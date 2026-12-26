import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import os from 'os';

/** Long enough for slow startup files; one that waits for something is not worth waiting for. */
const STARTUP_TIMEOUT_MS = 10000;
const COMMON_PATHS = ['/opt/homebrew/bin', '/usr/local/bin'];

export const userShell = (): string => process.env.SHELL || os.userInfo().shell || '/bin/sh';

let cached: Promise<NodeJS.ProcessEnv> | undefined;

/**
 * Environment the user has in a terminal. macOS gives an app only a short PATH, everything else is set
 * in the startup files of the shell. Reading them takes a moment, so that happens once per app run.
 */
export function loginEnvironment(): Promise<NodeJS.ProcessEnv> {
  cached ??= readLoginEnvironment();
  return cached;
}

/** Reads the startup files again next time, e.g. after a program was not found. */
export function forgetLoginEnvironment(): void {
  cached = undefined;
}

function readLoginEnvironment(): Promise<NodeJS.ProcessEnv> {
  // Windows gives every program the whole environment.
  if (process.platform === 'win32') return Promise.resolve({ ...process.env });
  return new Promise((resolve) => {
    const shell = userShell();
    // Startup files may print something, so the variables are enclosed in markers. Only absolute paths
    // and `;`, which every shell understands.
    const mark = `wayterm-${randomUUID()}`;
    const command = `/bin/echo ${mark}; /usr/bin/env -0; /bin/echo ${mark}`;
    const child = spawn(shell, [/\/t?csh$/.test(shell) ? '-ic' : '-ilc', command], {
      cwd: os.homedir(),
      // Own process group: an interactive shell must not reach for the terminal Wayterm was started from.
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let output = '';
    const finish = (env?: NodeJS.ProcessEnv): void => {
      clearTimeout(timer);
      child.stdout.destroy();
      // Without PATH there was no usable answer, e.g. from a system whose `env` does not know `-0`.
      resolve(env?.PATH ? env : { ...process.env, PATH: [process.env.PATH, ...COMMON_PATHS].filter(Boolean).join(':') });
    };
    const timer = setTimeout(() => {
      finish();
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        // Already gone
      }
    }, STARTUP_TIMEOUT_MS);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk;
      const variables = output.split(`${mark}\n`);
      if (variables.length < 3) return;
      finish(Object.fromEntries(variables[1].split('\0').filter(Boolean).map((entry) => {
        const separator = entry.indexOf('=');
        return [entry.slice(0, separator), entry.slice(separator + 1)];
      })));
    });
    child.on('error', () => finish());
    child.on('close', () => finish());
  });
}
