import { Client } from 'ssh2';

const DEFAULT_TIMEOUT_MS = 30_000;
/** File contents pass through the channel, so slow links need more time than plain commands. */
const CONFIRMED_TIMEOUT_MS = 120_000;
const BEGIN_LINE = Buffer.from('WAYTERM_BEGIN\n');
const DONE_LINE = Buffer.from('WAYTERM_DONE\n');

/** Quotes a remote path for a POSIX shell; `~` / `~/…` expand via "$HOME". */
export function escapeShellPath(remotePath: string): string {
  if (!remotePath || remotePath === '~') {
    return '"$HOME"';
  }
  if (remotePath.startsWith('~/')) {
    const sub = remotePath.slice(2).replace(/'/g, "'\\''");
    return `"$HOME"/'${sub}'`;
  }
  return `'${remotePath.replace(/'/g, "'\\''")}'`;
}

/** Runs one remote command over an exec channel; `input` is sent to its stdin. */
function runExec(
  client: Client,
  command: string,
  timeoutMs: number,
  input?: Buffer
): Promise<{ stdout: Buffer; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | null = null;

    client.exec(command, (err, stream) => {
      if (err) {
        return reject(err);
      }

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try {
            stream.close();
            stream.destroy();
          } catch {
            // ignore
          }
          reject(new Error(`Zeitüberschreitung bei Remote-Befehl: ${command}`));
        }, timeoutMs);
      }

      stream.on('data', (chunk: Buffer | string) => {
        stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });

      stream.stderr.on('data', (chunk: Buffer | string) => {
        stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });

      stream.on('error', (streamErr: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer ?? undefined);
        reject(streamErr);
      });

      stream.on('close', (code?: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer ?? undefined);
        resolve({
          stdout: Buffer.concat(stdoutChunks),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          code: typeof code === 'number' ? code : null,
        });
      });

      if (input) stream.end(input);
    });
  });
}

/**
 * Runs one remote command and collects stdout/stderr/exit code. A missing exit status counts as 0,
 * because some servers never send one; use `execConfirmed` where a silent failure would lose data.
 */
export async function execCommand(
  client: Client,
  command: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<{ stdout: string; stderr: string; code: number }> {
  const { stdout, stderr, code } = await runExec(client, command, timeoutMs);
  return { stdout: stdout.toString('utf8'), stderr, code: code ?? 0 };
}

/**
 * Runs a command that must not fail unnoticed and returns its raw stdout. The remote shell itself
 * confirms the start and the success: an exit status can be missing, and a dropped connection ends
 * the channel just like a finished command. Output printed by login scripts is cut off as well.
 */
export async function execConfirmed(
  client: Client,
  command: string,
  failureMessage: string,
  input?: Buffer
): Promise<Buffer> {
  const { stdout, stderr } = await runExec(
    client,
    `echo WAYTERM_BEGIN && ${command} && echo WAYTERM_DONE`,
    CONFIRMED_TIMEOUT_MS,
    input
  );
  const begin = stdout.indexOf(BEGIN_LINE);
  const end = stdout.length - DONE_LINE.length;
  if (begin === -1 || end < begin + BEGIN_LINE.length || !stdout.subarray(end).equals(DONE_LINE)) {
    throw new Error(stderr.trim() || failureMessage);
  }
  return stdout.subarray(begin + BEGIN_LINE.length, end);
}
