import { ClientChannel } from 'ssh2';
import { BrowserWindow } from 'electron';
import { SSHConnectOptions, SSHConnectResult, SSHHost } from '../../src/types';
import { startupLine } from '../../src/utils/startupCommand';
import { FlowController } from './FlowControl';
import { sessionLog } from './SessionLogService';
import { isRefusedChannel } from './SshConnection';
import { SshLink, SshLinks } from './SshLinks';
import { remoteBootstrapCommand } from './shellIntegration';
import { StartupCommand } from './StartupCommand';

// Missing in the type definitions.
declare module 'ssh2' {
  interface ShellOptions { agentForward?: boolean }
  interface ExecOptions { agentForward?: boolean }
}

interface ActiveSession {
  link: SshLink;
  stream: ClientChannel;
  window: BrowserWindow;
  onDestroyed: () => void;
  buffer: Buffer[];
  bufferedBytes: number;
  flushTimer: NodeJS.Timeout | null;
  flush: () => void;
  closed: boolean;
  flow: FlowController;
  /** Everything that goes to the shell passes it. */
  startup?: StartupCommand;
  /** Exit status once the shell has ended by itself, undefined after a lost connection. */
  exitCode: () => number | undefined;
}

const MAX_BUFFER_BYTES = 16384; // 16KB max micro-batch buffer
const BATCH_WINDOW_MS = 10;     // 10ms micro-batch window (8ms-12ms)

/** Explains the errors of ssh2 for a server that lets the user in, but not into a terminal. */
function describeRefusal(error: Error, { portForwards }: SSHHost): Error {
  if (error.message === 'Unable to exec') {
    return new Error('Der Server führt keine Befehle aus. Die Shell-Integration braucht das, du kannst sie in den Einstellungen des Hosts ausschalten.');
  }
  if (!isRefusedChannel(error) && !/^Unable to (request a pseudo-terminal|open shell)/.test(error.message)) return error;
  const tunnelHint = portForwards?.length ? ' Weiterleitungen kannst du über „Tunnel“ auf der Host-Karte starten.' : '';
  return new Error(`Der Server erlaubt keine Terminal-Sitzung.${tunnelHint}`);
}

export class SSHService {
  constructor(private readonly links: SshLinks) {}

  private sessions = new Map<string, ActiveSession>();
  private pending = new Map<string, () => void>();
  private pendingDimensions = new Map<string, { cols: number; rows: number }>();

  private cleanupSession(sessionId: string, emitClosed: boolean = true, expected?: ActiveSession): void {
    const session = this.sessions.get(sessionId);
    if (!session || (expected && session !== expected)) return;
    this.pendingDimensions.delete(sessionId);
    if (session.closed) return;
    session.closed = true;
    session.startup?.stop();

    // Flush any pending buffered data before closing
    session.flush();

    if (session.flushTimer) {
      clearTimeout(session.flushTimer);
      session.flushTimer = null;
    }
    sessionLog.stop(sessionId);

    this.sessions.delete(sessionId);

    try {
      if (!session.window.isDestroyed() && !session.window.webContents.isDestroyed()) {
        session.window.webContents.removeListener('destroyed', session.onDestroyed);
      }
    } catch {
      // Ignore listener removal errors if webContents is already destroyed
    }

    try {
      if (session.stream) {
        session.stream.on('error', () => {});
        session.stream.close();
        session.stream.end();
      }
    } catch {
      // Ignore stream closing errors
    }

    // Also takes the ssh-agent away from the server, even if the end of a paused stream is never reported.
    session.link.close();

    if (emitClosed && !session.window.isDestroyed() && !session.window.webContents.isDestroyed()) {
      session.window.webContents.send('ssh:closed', { sessionId, exitCode: session.exitCode() });
    }
  }

  /** `link` is the connection of the terminal; whoever wants to use it longer needs `another()`. */
  public async connect(
    sessionId: string,
    host: SSHHost,
    cols: number,
    rows: number,
    window: BrowserWindow,
    { cwd, automatic, neededUserBefore, isOneOfMany }: SSHConnectOptions = {}
  ): Promise<SSHConnectResult & { link: SshLink }> {
    this.disconnect(sessionId);

    const controller = new AbortController();
    const cancel = (): void => controller.abort();
    let session: ActiveSession | null = null;
    const onDestroyed = (): void => {
      if (session) this.cleanupSession(sessionId, false, session);
      else cancel();
    };
    const windowAlive = (): boolean => !window.isDestroyed() && !window.webContents.isDestroyed();

    if (!windowAlive()) throw new Error('Hauptfenster nicht verfügbar');
    this.pending.set(sessionId, cancel);
    window.webContents.once('destroyed', onDestroyed);

    try {
      let exitCode: number | undefined;
      let hasExited = false;
      let forwardsAgent = host.agentForwarding === true;
      let notice: string | undefined;
      const { link, session: stream } = await this.links.openSession<ClientChannel>(
        host,
        {
          automatic,
          neededUserBefore,
          isOneOfMany,
          signal: controller.signal,
          onHint: (text) => {
            if (windowAlive()) window.webContents.send('ssh:hint', { sessionId, text });
          },
        },
        (client, done) => {
          const dims = this.pendingDimensions.get(sessionId) || { cols: cols || 80, rows: rows || 24 };
          const pty = { term: 'xterm-256color', cols: dims.cols, rows: dims.rows };
          const open = (): void => {
            const onChannel = (error: Error | undefined, channel: ClientChannel): void => {
              if (forwardsAgent && error?.message === 'Unable to request agent forwarding') {
                forwardsAgent = false;
                notice = 'Der Server erlaubt keine Agent-Weiterleitung.';
                open();
                return;
              }
              // Attached right away: a shell that ends at once may already have sent its status.
              channel?.once('exit', (code: number | null) => {
                exitCode = code ?? undefined;
                hasExited = true;
                session?.startup?.stop();
              });
              done(error, channel);
            };
            // Shell integration needs control over the startup files, which only an exec channel offers.
            if (host.shellIntegration) {
              client.exec(remoteBootstrapCommand(cwd?.startsWith('/') ? cwd : undefined), { pty, agentForward: forwardsAgent }, onChannel);
            } else {
              client.shell(pty, { agentForward: forwardsAgent }, onChannel);
            }
          };
          open();
        }
      );
      if (forwardsAgent) link.forwardAgent();

      if (this.pending.get(sessionId) === cancel) this.pending.delete(sessionId);
      const active: ActiveSession = {
        link,
        stream,
        window,
        onDestroyed,
        buffer: [],
        bufferedBytes: 0,
        flushTimer: null,
        closed: false,
        flow: new FlowController(() => stream.pause(), () => stream.resume()),
        exitCode: () => exitCode,
        flush: () => {
          if (active.flushTimer) {
            clearTimeout(active.flushTimer);
            active.flushTimer = null;
          }
          if (active.buffer.length === 0) return;
          const chunk =
            active.buffer.length === 1
              ? active.buffer[0]
              : Buffer.concat(active.buffer, active.bufferedBytes);
          active.buffer = [];
          active.bufferedBytes = 0;
          sessionLog.append(sessionId, chunk);
          if (windowAlive()) {
            window.webContents.send(`ssh:data:${sessionId}`, chunk);
            active.flow.sent(chunk.length);
          }
        },
      };
      const command = startupLine(host.startupCommand);
      if (command && !hasExited) {
        active.startup = new StartupCommand(command, host.shellIntegration === true, (data) => this.send(active, data));
      }
      session = active;
      this.sessions.set(sessionId, active);
      sessionLog.start(sessionId, `${host.username}@${host.label || host.hostname}`);

      const latestDims = this.pendingDimensions.get(sessionId);
      if (latestDims) {
        this.pendingDimensions.delete(sessionId);
        if (stream.writable) {
          try {
            stream.setWindow(latestDims.rows, latestDims.cols, 0, 0);
          } catch {
            // Ignore resize error if stream is closing
          }
        }
      }

      // Micro-batched binary buffer stream to renderer
      stream.on('data', (chunk: Buffer) => {
        if (active.closed) return;
        active.startup?.watch(chunk);
        active.buffer.push(chunk);
        active.bufferedBytes += chunk.length;
        if (active.bufferedBytes >= MAX_BUFFER_BYTES) {
          active.flush();
        } else if (!active.flushTimer) {
          active.flushTimer = setTimeout(() => active.flush(), BATCH_WINDOW_MS);
        }
      });
      stream.on('error', () => this.cleanupSession(sessionId, true, active));
      stream.on('end', () => active.flush());
      stream.on('close', () => this.cleanupSession(sessionId, true, active));
      link.onLost(() => this.cleanupSession(sessionId, true, active));
      return { neededUser: link.neededUser, notice, link };
    } catch (error) {
      if (this.pending.get(sessionId) === cancel) {
        this.pending.delete(sessionId);
        this.pendingDimensions.delete(sessionId);
      }
      try {
        if (windowAlive()) window.webContents.removeListener('destroyed', onDestroyed);
      } catch {
        // Ignore listener removal errors
      }
      throw describeRefusal(error as Error, host);
    }
  }

  public write(sessionId: string, data: string | Uint8Array): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (session.startup) session.startup.write(data);
    else this.send(session, data);
  }

  private send({ closed, stream }: ActiveSession, data: string | Uint8Array): void {
    if (closed || !stream.writable) return;
    try {
      stream.write(data);
    } catch {
      // Safe write: catch any write errors (e.g. socket closed / EPIPE)
    }
  }

  public ack(sessionId: string, amount: number): void {
    this.sessions.get(sessionId)?.flow.ack(amount);
  }

  public resize(sessionId: string, cols: number, rows: number): void {
    if (cols <= 0 || rows <= 0) return;
    const session = this.sessions.get(sessionId);
    if (session) {
      if (!session.closed && session.stream && session.stream.writable) {
        try {
          session.stream.setWindow(rows, cols, 0, 0);
        } catch {
          // Ignore resize error if stream is closing
        }
      }
    } else if (this.pending.has(sessionId)) {
      this.pendingDimensions.set(sessionId, { cols, rows });
    }
  }

  public disconnect(sessionId: string): void {
    this.pending.get(sessionId)?.();
    this.pendingDimensions.delete(sessionId);
    this.cleanupSession(sessionId, true);
  }

  public get sessionCount(): number {
    return this.sessions.size;
  }

  public disconnectAll(): void {
    for (const cancel of Array.from(this.pending.values())) cancel();
    this.pendingDimensions.clear();
    const sessionIds = Array.from(this.sessions.keys());
    for (const sessionId of sessionIds) {
      this.cleanupSession(sessionId, true);
    }
  }
}
