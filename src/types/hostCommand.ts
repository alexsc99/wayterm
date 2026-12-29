/** One command on one server, without a terminal. */
export interface HostCommandRequest {
  /** For `cancelHostCommand`. */
  runId: string;
  command: string;
  timeoutMs?: number;
  /** See `SSHConnectOptions`. */
  isOneOfMany?: boolean;
}

export interface HostCommandResult {
  stdout: string;
  stderr: string;
  /** Null if the server has not reported a status, e.g. after a signal. */
  code: number | null;
  /** Name of the signal that has ended the command, without `SIG`. */
  signal?: string;
  /** It ran longer than allowed. The output until then is there. */
  isTimedOut: boolean;
  /** There was more output than is kept; the rest is missing at the end. */
  isTruncated: boolean;
  /** The login of the connection needed the user, so it does not come back by itself. */
  neededUser?: boolean;
  durationMs: number;
}
