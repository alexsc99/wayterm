import crypto from 'crypto';
import type { SSHHost } from '../../src/types';
import type { ContainerAction, ContainerEngine, ContainerList, ServerStatus, StatusRequest, SystemLoad } from '../../src/types/monitor';
import {
  CpuSample, describeEngineError, ENGINE_NAMES, isContainerId, plainLog, readContainers, readCpu, readLoad, readStatus, Sections,
  SERVER_UNSUPPORTED, serverKey, splitSections,
} from '../../src/utils/serverStatus';
import { actionScript, COMMON_PATH, containersScript, loadScript, logsScript, statusScript, wrapScript } from './monitorScripts';
import { NO_COMMANDS, type RemoteCommands } from './RemoteCommands';
import { requireWatcher } from './windowWatch';

const LOAD_TIMEOUT_MS = 10_000;
const STATUS_TIMEOUT_MS = 20_000;
const CONTAINERS_TIMEOUT_MS = 10_000;
const LOGS_TIMEOUT_MS = 20_000;
/** Containers have 10 seconds to stop unless they are given more, and a restart consists of both. */
const ACTION_TIMEOUT_MS = 120_000;

/** The CPU time between two answers is only a measurement if they are neither too close nor too far apart. */
const MIN_SAMPLE_AGE_MS = 1000;
const MAX_SAMPLE_AGE_MS = 60_000;
/** While the overview is open the status bar shows its values, without asking on its own. */
const STATUS_VALID_MS = 8000;
/** For so long the network drives of a server are left alone after one has not answered. */
const LOCAL_DISKS_MS = 5 * 60_000;

const MAX_LOG_LINES = 5000;
const MAX_LOG_BYTES = 512 * 1024;

const NO_ANSWER = 'Der Server hat nicht rechtzeitig geantwortet.';
const ACTIONS: Readonly<Record<ContainerAction, string>> = { start: 'starten', stop: 'stoppen', restart: 'neu starten' };

/** What is known about a server from its former answers. */
interface KnownServer {
  sample?: CpuSample & { takenAt: number };
  /** From the last status. */
  load?: SystemLoad & { takenAt: number };
  localDisksUntil?: number;
  loading?: Promise<SystemLoad>;
}

interface Answer {
  sections: Sections;
  isTimedOut: boolean;
  neededUser?: boolean;
}

interface Question extends Partial<StatusRequest> {
  /** For the answer, without the login. */
  timeoutMs: number;
}

/** The values become part of a command, and they come from another process. */
function checkContainer(engine: ContainerEngine, containerId: string): void {
  if (!Object.hasOwn(ENGINE_NAMES, engine) || !isContainerId(containerId)) throw new Error('Diesen Container gibt es nicht.');
}

/** Load and containers of servers, asked with ordinary commands: nothing has to be installed there. */
export class ServerMonitor {
  private readonly servers = new Map<string, KnownServer>();

  constructor(private readonly commands: RemoteCommands, private readonly extraPath = COMMON_PATH) {}

  /** Only what the status bar shows. Never asks the user for anything. */
  async load(host: SSHHost): Promise<SystemLoad> {
    requireWatcher();
    const server = this.serverOf(host);
    if (server.load && Date.now() - server.load.takenAt < STATUS_VALID_MS) return server.load;
    server.loading ??= this.askLoad(host, server).finally(() => {
      server.loading = undefined;
    });
    return server.loading;
  }

  async status(host: SSHHost, request: StatusRequest): Promise<ServerStatus> {
    const server = this.serverOf(host);
    const isLocalOnly = server.localDisksUntil !== undefined && Date.now() < server.localDisksUntil;
    const { sections, isTimedOut, neededUser } = await this.ask(host, statusScript(isLocalOnly), { ...request, timeoutMs: STATUS_TIMEOUT_MS });
    // The disks come last. If only they are missing, everything else is still worth showing.
    if (isTimedOut && !sections.has('disks')) throw new Error(NO_ANSWER);
    const takenAt = Date.now();
    if (isTimedOut || sections.has('slow')) server.localDisksUntil = takenAt + LOCAL_DISKS_MS;
    const { percent, sample } = readCpu(sections);
    if (sample) server.sample = { ...sample, takenAt };
    server.load = { ...readLoad(sections, percent, host.username), takenAt };
    const status = readStatus(sections, percent, { user: host.username, hostname: host.hostname }, takenAt);
    return neededUser ? { ...status, neededUser } : status;
  }

  async containers(host: SSHHost, { automatic }: { automatic: boolean }): Promise<ContainerList> {
    const { sections, isTimedOut } = await this.ask(host, containersScript, { automatic, timeoutMs: CONTAINERS_TIMEOUT_MS });
    const list = readContainers(sections);
    // An engine that is only busy says nothing about its containers, so the former list stays the best one there is.
    if (isTimedOut && !sections.has(`${list.engine}-code`)) throw new Error(list.problem ?? NO_ANSWER);
    return list;
  }

  /** The last lines of both streams, in the order in which they were written, as plain text. */
  async containerLogs(host: SSHHost, engine: ContainerEngine, containerId: string, lines: number): Promise<string> {
    checkContainer(engine, containerId);
    const count = Math.min(MAX_LOG_LINES, Math.max(1, Math.floor(Number(lines)) || 1));
    const { sections, isTimedOut } = await this.ask(host, logsScript(engine, containerId, count, MAX_LOG_BYTES), { timeoutMs: LOGS_TIMEOUT_MS });
    if (isTimedOut) throw new Error(NO_ANSWER);
    const text = plainLog(sections.get('logs') ?? '');
    if (sections.get('code')?.trim() !== '0') throw new Error(describeEngineError(engine, text, 'Die Logs ließen sich nicht lesen.'));
    return text;
  }

  async containerAction(host: SSHHost, engine: ContainerEngine, containerId: string, action: ContainerAction): Promise<void> {
    checkContainer(engine, containerId);
    if (!Object.hasOwn(ACTIONS, action)) throw new Error('Diese Aktion gibt es nicht.');
    const { sections, isTimedOut } = await this.ask(host, actionScript(engine, containerId, action), { timeoutMs: ACTION_TIMEOUT_MS });
    if (isTimedOut) throw new Error(`${ENGINE_NAMES[engine]} ist nach ${ACTION_TIMEOUT_MS / 60_000} Minuten noch nicht fertig. Sieh in der Liste nach, wie es dem Container geht.`);
    if (sections.get('code')?.trim() !== '0') {
      throw new Error(describeEngineError(engine, sections.get('messages') ?? '', `Der Container ließ sich nicht ${ACTIONS[action]}.`));
    }
  }

  private serverOf(host: SSHHost): KnownServer {
    const key = serverKey(host);
    const server = this.servers.get(key) ?? {};
    this.servers.set(key, server);
    return server;
  }

  private async askLoad(host: SSHHost, server: KnownServer): Promise<SystemLoad> {
    const former = server.sample;
    const age = former ? Date.now() - former.takenAt : Infinity;
    const isComparable = age >= MIN_SAMPLE_AGE_MS && age <= MAX_SAMPLE_AGE_MS;
    const { sections, isTimedOut } = await this.ask(host, loadScript(!isComparable), { automatic: true, timeoutMs: LOAD_TIMEOUT_MS });
    if (isTimedOut) throw new Error(NO_ANSWER);
    const { percent, sample } = readCpu(sections, former);
    server.sample = sample && { ...sample, takenAt: Date.now() };
    return readLoad(sections, percent, host.username);
  }

  private async ask(host: SSHHost, script: string, { automatic = false, neededUserBefore, loginTimeoutMs, timeoutMs }: Question): Promise<Answer> {
    if (automatic) requireWatcher();
    const token = `wayterm-${crypto.randomBytes(8).toString('hex')}`;
    const login = new AbortController();
    const timer = loginTimeoutMs === undefined ? undefined : setTimeout(() => login.abort(new Error(NO_ANSWER)), loginTimeoutMs);
    const { stdout, isTimedOut, neededUser } = await this.commands
      .runScript(host, wrapScript(token, script, this.extraPath), { automatic, neededUserBefore, loginSignal: login.signal, timeoutMs })
      .catch((error: Error) => {
        throw error.message === NO_COMMANDS ? new Error(SERVER_UNSUPPORTED) : error;
      })
      .finally(() => clearTimeout(timer));
    const sections = splitSections(stdout, token);
    if (sections.size === 0) throw new Error(isTimedOut ? NO_ANSWER : SERVER_UNSUPPORTED);
    if (!isTimedOut && !sections.has('end')) throw new Error('Der Server hat mitten in der Antwort aufgehört. Versuch es noch einmal.');
    return { sections, isTimedOut, neededUser };
  }
}
