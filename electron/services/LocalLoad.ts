import { execFile } from 'child_process';
import os from 'os';
import type { SystemLoad } from '../../src/types/monitor';
import { cpuPercentBetween, CpuSample, readVmStat } from '../../src/utils/serverStatus';
import { requireWatcher } from './windowWatch';

const VM_STAT_TIMEOUT_MS = 2000;
/** For the first answer. */
const MEASURING_MS = 500;
/** The CPU time between two answers is only a measurement if they are neither too close nor too far apart. */
const MIN_SAMPLE_AGE_MS = 250;
const MAX_SAMPLE_AGE_MS = 60_000;

function sampleCpu(): CpuSample {
  const cores = os.cpus().map(({ times }) => times);
  const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0);
  return { total: sum(cores.flatMap((times) => Object.values(times))), idle: sum(cores.map(({ idle }) => idle)) };
}

/** Used memory in bytes. Null if macOS does not tell, and on other systems, where the free memory says it all. */
const readUsedMemory = (vmStat: string): Promise<number | null> => new Promise((resolve) => {
  if (process.platform !== 'darwin') return resolve(null);
  execFile(vmStat, { timeout: VM_STAT_TIMEOUT_MS, env: { LC_ALL: 'C' } }, (error, stdout) => resolve(error ? null : readVmStat(stdout)));
});

/** Load of this computer. */
export class LocalLoad {
  private former?: CpuSample & { takenAt: number };
  private reading?: Promise<SystemLoad>;

  constructor(private readonly vmStat = '/usr/bin/vm_stat') {}

  async read(): Promise<SystemLoad> {
    requireWatcher();
    this.reading ??= this.measure().finally(() => {
      this.reading = undefined;
    });
    return this.reading;
  }

  private async measure(): Promise<SystemLoad> {
    const [cpuPercent, usedBytes] = await Promise.all([this.readCpu(), readUsedMemory(this.vmStat)]);
    const totalBytes = os.totalmem();
    return {
      user: os.userInfo().username,
      cpuPercent,
      // The free memory alone would make every Mac look full, because macOS uses the rest as a cache.
      memoryPercent: Math.min(100, (100 * (usedBytes ?? totalBytes - os.freemem())) / totalBytes),
    };
  }

  private async readCpu(): Promise<number | null> {
    let before = this.former;
    const age = before ? Date.now() - before.takenAt : Infinity;
    if (!before || age < MIN_SAMPLE_AGE_MS || age > MAX_SAMPLE_AGE_MS) {
      before = { ...sampleCpu(), takenAt: Date.now() };
      await new Promise((resolve) => setTimeout(resolve, MEASURING_MS));
    }
    this.former = { ...sampleCpu(), takenAt: Date.now() };
    return cpuPercentBetween(before, this.former);
  }
}
