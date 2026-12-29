/** Load of a computer. Values that could not be found out are null. */
export interface SystemLoad {
  user: string;
  cpuPercent: number | null;
  memoryPercent: number | null;
}

export interface ServerDisk {
  mount: string;
  device: string;
  totalBytes: number;
  usedBytes: number;
  /** For ordinary users. Together with `usedBytes` less than the total: a part is reserved or belongs to other volumes. */
  availableBytes: number;
}

export interface ServerProcess {
  pid: number;
  user: string;
  /** Of one CPU core, so it can be more than 100, like in `top`. */
  cpuPercent: number;
  memoryPercent: number;
  command: string;
}

export interface ServerStatus extends SystemLoad {
  hostname: string;
  /** E.g. `Ubuntu 24.04.1 LTS`. */
  system?: string;
  kernel?: string;
  uptimeSeconds: number | null;
  /** Averages of the last 1, 5 and 15 minutes. */
  loadAverage: [number, number, number] | null;
  cpuCount: number | null;
  memory: { totalBytes: number; usedBytes: number } | null;
  swap: { totalBytes: number; usedBytes: number } | null;
  disks: ServerDisk[];
  /** Those with the highest CPU load. */
  processes: ServerProcess[];
  takenAt: number;
  /** The login needed the user, so another one would ask them again. */
  neededUser?: boolean;
}

export interface StatusRequest {
  /** Not asked for by the user: fails instead of asking them (`isLoginRequired`). */
  automatic: boolean;
  /** Known from an earlier run of the app, see `SSHConnectOptions`. */
  neededUserBefore?: boolean;
  /** Ends only the login; without it the usual times apply. */
  loginTimeoutMs?: number;
}

export type ContainerEngine = 'docker' | 'podman';
export type ContainerAction = 'start' | 'stop' | 'restart';

export interface ServerContainer {
  id: string;
  name: string;
  image: string;
  isRunning: boolean;
  /** In the words of the engine, e.g. `Up 3 days (healthy)`. */
  status: string;
  ports: string;
}

export interface ContainerList {
  /** Null if the server has neither Docker nor Podman. */
  engine: ContainerEngine | null;
  containers: ServerContainer[];
  /** Why there is no list although there is an engine. */
  problem?: string;
}
