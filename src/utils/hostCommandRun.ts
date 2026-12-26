import type { WithCredentials } from '../hooks/useLoginDialogs';
import type { SSHHost } from '../types';
import type { HostCommandRequest, HostCommandResult } from '../types/hostCommand';
import { formatDuration } from './desktopNotification';
import { hostName } from './hostGroups';

export const MAX_PARALLEL = 5;
/** Whoever closes this many logins in a row does not want to be asked by all the other servers as well. */
export const MAX_GIVEN_UP_LOGINS = 3;
/** Error of the main process if the connection is lost while a command starts or runs. */
const CONNECTION_LOST = 'Die Verbindung wurde getrennt.';
const MAX_PREVIEW_LENGTH = 200;

/** How a command has ended. Servers with the same end share one object. */
export interface CommandOutput extends Omit<HostCommandResult, 'durationMs'> {
  /** Unique within a run. */
  id: number;
  /** First line that says something. */
  preview: string;
}

export type HostRun = { readonly host: SSHHost } & (
  | { readonly phase: 'waiting' | 'running' }
  | { readonly phase: 'ok' | 'failed' | 'timeout'; readonly output: CommandOutput; readonly durationMs: number }
  | {
      readonly phase: 'unreachable';
      readonly reason: string;
      /** The command may have run, although nobody knows how it has ended. */
      readonly hasBegun: boolean;
    }
  | {
      readonly phase: 'cancelled';
      /** What was cancelled: the place in the queue, the login or command, or only the question for a password. */
      readonly during: 'waiting' | 'running' | 'login';
    }
);

export interface HostCommandRunState {
  readonly runs: readonly HostRun[];
  /** Some servers are not done yet. */
  readonly isRunning: boolean;
  /** No further server starts until `resume`, because the user has closed several logins. */
  readonly isPaused: boolean;
}

/** Null if the user has given up the login. Aborting `signal` ends the login or the command. */
export type ExecuteCommand = (host: SSHHost, signal: AbortSignal) => Promise<HostCommandResult | null>;

export const isOpen = ({ phase }: HostRun): boolean => phase === 'waiting' || phase === 'running';

export const isFailure = ({ phase }: HostRun): boolean => phase === 'failed' || phase === 'timeout' || phase === 'unreachable';

/** Colours, window titles, links and other commands for a terminal. */
// eslint-disable-next-line no-control-regex
const ESCAPE_SEQUENCES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b[\]PX^_][^\x07\x1b\n]*(?:\x07|\x1b\\)|\x1b[ -/]*[0-~]/g;

/** Shows a control character as what it is. */
function controlPicture(char: string): string {
  const code = char.charCodeAt(0);
  if (code < 0x20) return String.fromCharCode(0x2400 + code);
  return code === 0x7f ? '\u2421' : '\ufffd';
}

/** Output of a server as plain text: without escape sequences, with visible control characters. */
export const cleanOutput = (text: string): string => text
  .replace(ESCAPE_SEQUENCES, '')
  // A progress bar writes over its line; as lines of their own nothing is hidden.
  .replace(/\r+\n?/g, '\n')
  // They turn the writing direction, so that a text reads differently from what it is.
  .replace(/[\u202a-\u202e\u2066-\u2069]/g, '')
  .replace(/(?![\n\t])\p{Cc}/gu, controlPicture);

/** Rows to show a long output with. A very long line takes several of them. */
export function outputRows(text: string, maxLength = 300): string[] {
  const rows: string[] = [];
  // By characters, so that none is cut in two.
  const piece = new RegExp(`.{1,${maxLength}}`, 'gsu');
  for (const line of text.replace(/\n$/, '').split('\n')) {
    if (line.length <= maxLength) rows.push(line);
    else for (const [part] of line.matchAll(piece)) rows.push(part);
  }
  return rows;
}

const firstLine = (text: string): string => /\S[^\n]{0,1000}/.exec(text)?.[0].slice(0, MAX_PREVIEW_LENGTH) ?? '';

const isSameOutput = (a: Omit<CommandOutput, 'id' | 'preview'>, b: Omit<CommandOutput, 'id' | 'preview'>): boolean =>
  a.code === b.code && a.signal === b.signal && a.isTimedOut === b.isTimedOut && a.isTruncated === b.isTruncated &&
  a.stdout === b.stdout && a.stderr === b.stderr;

/**
 * One command on several servers, a few of them at the same time. Keeps the result of each.
 * `state` is replaced with every change, and so are the entries of the servers that have changed.
 */
export class HostCommandRun {
  readonly startedAt = Date.now();
  private current: HostCommandRunState;
  private readonly listeners = new Set<() => void>();
  /** Also those that were cancelled a moment ago and are not over yet. */
  private readonly active = new Set<AbortController>();
  private readonly controllers = new Map<string, AbortController>();
  private outputs: CommandOutput[] = [];
  private outputCount = 0;
  private givenUpLogins = 0;
  private isHeld = false;

  constructor(hosts: readonly SSHHost[], private execute: ExecuteCommand) {
    this.current = { runs: hosts.map((host) => ({ host, phase: 'waiting' })), isRunning: hosts.length > 0, isPaused: false };
    this.startNext();
  }

  get state(): HostCommandRunState {
    return this.current;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Ends one server, or all that are not done yet. */
  cancel(hostId?: string): void {
    const aborted: AbortController[] = [];
    this.change((run) => {
      if (!isOpen(run) || (hostId !== undefined && run.host.id !== hostId)) return run;
      const controller = this.controllers.get(run.host.id);
      if (controller) aborted.push(controller);
      return { host: run.host, phase: 'cancelled', during: run.phase === 'running' ? 'running' : 'waiting' };
    });
    for (const controller of aborted) controller.abort();
  }

  /** `hosts` are all that still exist. A server that has been deleted while it waited is not meant any more. */
  cancelDeleted(hosts: readonly SSHHost[]): void {
    const ids = new Set(hosts.map(({ id }) => id));
    for (const { host, phase } of this.current.runs) if (phase === 'waiting' && !ids.has(host.id)) this.cancel(host.id);
  }

  resume(): void {
    this.letGo();
    // The place of the last closed login is free, so that at least one server starts.
    this.startNext();
  }

  /**
   * Runs the command again where it has failed. `hosts` are the current ones: a password may be another one by now.
   * With another `execute` the time limit can be a new one.
   */
  retryFailed(hosts: readonly SSHHost[], execute: ExecuteCommand = this.execute): void {
    if (this.current.isRunning) return;
    this.execute = execute;
    const byId = new Map(hosts.map((host) => [host.id, host]));
    this.letGo();
    // These can come again, and then their rows stay as they are. Older ones are not needed, and they can be large.
    const shown = new Set(this.current.runs.map((run) => ('output' in run ? run.output : undefined)));
    this.outputs = this.outputs.filter((output) => shown.has(output));
    this.change((run) => {
      const host = isFailure(run) && byId.get(run.host.id);
      return host ? { host, phase: 'waiting' } : run;
    });
    this.startNext();
  }

  private change(edit: (run: HostRun) => HostRun): void {
    const runs = this.current.runs.map(edit);
    this.current = {
      runs,
      isRunning: runs.some(isOpen),
      isPaused: this.isHeld && runs.some(({ phase }) => phase === 'waiting'),
    };
    for (const listener of this.listeners) listener();
  }

  private letGo(): void {
    this.givenUpLogins = 0;
    this.isHeld = false;
  }

  private countLogin(isGivenUp: boolean): void {
    this.givenUpLogins = isGivenUp ? this.givenUpLogins + 1 : 0;
    if (this.givenUpLogins >= MAX_GIVEN_UP_LOGINS) this.isHeld = true;
  }

  private startNext(): void {
    while (this.active.size < MAX_PARALLEL && !this.isHeld) {
      const next = this.current.runs.find(({ phase }) => phase === 'waiting');
      if (!next) return;
      void this.runOn(next.host);
    }
  }

  private async runOn(host: SSHHost): Promise<void> {
    const controller = new AbortController();
    const { signal } = controller;
    this.active.add(controller);
    this.controllers.set(host.id, controller);
    this.change((run) => (run.host.id === host.id ? { host, phase: 'running' } : run));
    let ended: HostRun | undefined;
    try {
      const result = await this.execute(host, signal);
      if (!signal.aborted) {
        ended = result ? this.endedWith(host, result) : { host, phase: 'cancelled', during: 'login' };
        this.countLogin(!result);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ended = { host, phase: 'unreachable', reason: cleanOutput(message), hasBegun: message === CONNECTION_LOST };
    }
    this.active.delete(controller);
    this.controllers.delete(host.id);
    // After a cancel nothing changes any more, no matter how it has ended: that is what the user has seen.
    if (ended && !signal.aborted) this.change((run) => (run.host.id === host.id ? ended : run));
    this.startNext();
  }

  private endedWith(host: SSHHost, { durationMs, ...result }: HostCommandResult): HostRun {
    const phase = result.isTimedOut ? 'timeout' : result.code === 0 ? 'ok' : 'failed';
    return { host, phase, output: this.share(result), durationMs };
  }

  private share({ stdout, stderr, signal, ...rest }: Omit<HostCommandResult, 'durationMs'>): CommandOutput {
    // The name comes from the server and is shown in our own words.
    const signalName = signal !== undefined && !/^[A-Z0-9]{1,10}$/.test(signal) ? 'unbekannt' : signal;
    const output = { ...rest, signal: signalName, stdout: cleanOutput(stdout), stderr: cleanOutput(stderr) };
    const same = this.outputs.find((other) => isSameOutput(other, output));
    if (same) return same;
    const [first, second] = output.code === 0 ? [output.stdout, output.stderr] : [output.stderr, output.stdout];
    const shared = { ...output, id: this.outputCount++, preview: firstLine(first) || firstLine(second) };
    this.outputs.push(shared);
    return shared;
  }
}

/** Hosts with the secrets that were entered for them and have worked, so that the next command does not ask again. */
const completedHosts = new WeakMap<SSHHost, SSHHost>();

/** Runs a command on one server through the main process, asking for missing passwords. For `ExecuteCommand`. */
export async function executeOnHost(
  api: Pick<NonNullable<Window['electronAPI']>, 'runHostCommand' | 'cancelHostCommand'>,
  withCredentials: WithCredentials,
  host: SSHHost,
  request: Omit<HostCommandRequest, 'runId'>,
  signal: AbortSignal
): Promise<HostCommandResult | null> {
  const runId = crypto.randomUUID();
  signal.addEventListener('abort', () => api.cancelHostCommand(runId), { once: true });
  const ended: { result?: HostCommandResult } = {};
  const connect = async (current: SSHHost): Promise<HostCommandResult | null> => {
    // The answer to the question for the password may have been on its way when the user has cancelled.
    if (signal.aborted) return null;
    ended.result = await api.runHostCommand(current, { ...request, runId });
    completedHosts.set(host, current);
    return ended.result;
  };
  try {
    return await withCredentials(completedHosts.get(host) ?? host, connect, signal);
  } catch (error) {
    // Only saving the password has failed. As a failure of the command it would invite to run that a second time.
    if (ended.result) return ended.result;
    throw error;
  }
}

/** Servers to show in one row. */
export interface ResultRow {
  key: string;
  runs: readonly HostRun[];
}

export const singleRows = (runs: readonly HostRun[]): ResultRow[] => runs.map((run) => ({ key: run.host.id, runs: [run] }));

/**
 * One row for all servers with the same output and status, the others as they are. The largest group comes first, so
 * that the exceptions follow. As long as something runs, the order stays, because somebody may be reading.
 */
export function groupEqualOutputs(runs: readonly HostRun[]): ResultRow[] {
  const equal = new Map<CommandOutput, HostRun[]>();
  const others: HostRun[] = [];
  for (const run of runs) {
    if (!('output' in run)) others.push(run);
    else if (!equal.get(run.output)?.push(run)) equal.set(run.output, [run]);
  }
  const isDone = !runs.some(isOpen);
  const groups = Array.from(equal)
    .sort(([a, membersOfA], [b, membersOfB]) => (isDone ? membersOfB.length - membersOfA.length : 0) || a.id - b.id)
    .map(([{ id }, members]) => ({ key: `output-${id}`, runs: members }));
  return [...groups, ...singleRows(others)];
}

export interface RunCounts {
  ok: number;
  failed: number;
  cancelled: number;
  running: number;
  waiting: number;
}

export function countRuns(runs: readonly HostRun[]): RunCounts {
  const count = (matches: (run: HostRun) => boolean): number => runs.filter(matches).length;
  return {
    ok: count(({ phase }) => phase === 'ok'),
    failed: count(isFailure),
    cancelled: count(({ phase }) => phase === 'cancelled'),
    running: count(({ phase }) => phase === 'running'),
    waiting: count(({ phase }) => phase === 'waiting'),
  };
}

/** „7 OK, 2 mit Fehler, 1 abgebrochen“ */
export const describeCounts = ({ ok, failed, cancelled }: RunCounts): string =>
  [`${ok} OK`, failed > 0 && `${failed} mit Fehler`, cancelled > 0 && `${cancelled} abgebrochen`].filter(Boolean).join(', ');

/** After a preposition: „auf 1 Server“, „auf 3 Servern“. */
export const countServers = (count: number): string => (count === 1 ? '1 Server' : `${count} Servern`);

/** Short status for a list. */
export function describeStatus(run: HostRun): string {
  switch (run.phase) {
    case 'waiting': return 'Wartet';
    case 'running': return 'Läuft';
    case 'ok': return 'OK';
    case 'timeout': return 'Zeitlimit';
    case 'cancelled': return 'Abgebrochen';
    case 'unreachable': return run.hasBegun ? 'Verbindung verloren' : 'Nicht ausgeführt';
    case 'failed': {
      const { code, signal } = run.output;
      if (signal !== undefined) return `Signal ${signal}`;
      return code === null ? 'Ohne Status' : `Exit-Status ${code}`;
    }
  }
}

/** What the short status leaves open; undefined if there is nothing to add. */
export function explainStatus(run: HostRun): string | undefined {
  switch (run.phase) {
    case 'timeout':
      return 'Der Befehl hat länger gebraucht als erlaubt und wurde beendet. Manche Server lassen ihn trotzdem weiterlaufen.';
    case 'unreachable':
      return run.hasBegun ? 'Ob der Befehl zu Ende gelaufen ist, lässt sich nicht sagen.' : undefined;
    case 'failed':
      return run.output.code === null && run.output.signal === undefined
        ? 'Der Server hat nicht gemeldet, ob der Befehl erfolgreich war.'
        : undefined;
    case 'cancelled':
      if (run.during === 'login') return 'Du hast die Anmeldung abgebrochen. Der Befehl ist nicht gelaufen.';
      return run.during === 'waiting'
        ? 'Der Befehl ist nicht gelaufen.'
        : 'Falls der Befehl schon lief, kann er auf dem Server etwas geändert haben. Manche Server lassen ihn auch weiterlaufen.';
    default:
      return undefined;
  }
}

/** „0,4 s“, „42 s“, „3 min 5 s“ */
export const describeDuration = (ms: number): string =>
  ms < 9950 ? `${(ms / 1000).toFixed(1).replace('.', ',')} s` : formatDuration(ms);

/** Both outputs one after the other, for the clipboard. */
export const joinOutput = ({ stdout, stderr }: Pick<CommandOutput, 'stdout' | 'stderr'>): string =>
  [stdout, stderr].filter(Boolean).map((text, index, { length }) => (index < length - 1 && !text.endsWith('\n') ? `${text}\n` : text)).join('');

export const TRUNCATED_NOTE = 'Die Ausgabe ist gekürzt. Wayterm behält nur den Anfang, höchstens 1 MB.';

/** Indented, so that no server can write a line that looks like the heading of another one. */
const indent = (text: string): string => `  ${text.replace(/\n$/, '').replace(/\n/g, '\n  ')}`;

function describeRun(run: HostRun): string {
  const { host } = run;
  const status = describeStatus(run);
  const parts = [
    `=== ${hostName(host)} (${host.username}@${host.hostname}:${host.port || 22})${host.isProduction ? ' – Produktivserver' : ''}`,
    'durationMs' in run ? `${status}, ${describeDuration(run.durationMs)}` : status,
  ];
  const explanation = explainStatus(run);
  if (run.phase === 'unreachable') parts.push(indent(run.reason));
  if (explanation) parts.push(explanation);
  if ('output' in run) {
    const { stdout, stderr, isTruncated } = run.output;
    if (stdout) parts.push('Ausgabe:', indent(stdout));
    if (stderr) parts.push('Fehlerausgabe:', indent(stderr));
    if (isTruncated) parts.push(TRUNCATED_NOTE);
    if (!stdout && !stderr) parts.push('Keine Ausgabe.');
  }
  return parts.join('\n');
}

/** All results for a text file. Without the command, because that may contain a password. */
export const exportRuns = (runs: readonly HostRun[], startedAt: number): string =>
  [
    `Sammelbefehl vom ${new Date(startedAt).toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'medium' })}\n${describeCounts(countRuns(runs))}`,
    ...runs.map(describeRun),
  ].join('\n\n') + '\n';
