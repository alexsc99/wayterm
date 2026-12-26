import type { ContainerAction, ContainerEngine } from '../../src/types/monitor';
import { CONTAINER_FORMAT } from '../../src/utils/serverStatus';
import { quoteSh } from './RemoteCommands';

// Scripts for `sh` on servers. They only use what every system has, or do without the value. `mark` starts a section
// of the answer, which `serverStatus.ts` reads.

/** A login without a terminal often lacks these, and container engines live in the last ones. */
export const COMMON_PATH = '/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin:/snap/bin';

const PROCESS_COUNT = 8;
/** `df` waits forever for a network drive whose server is gone. */
const DISK_SECONDS = 3;

/** The braces make the shell read all of it before a command could take away the rest. */
export const wrapScript = (token: string, script: string, extraPath: string): string => `
LC_ALL=C
export LC_ALL
PATH="\${PATH:+$PATH:}"${quoteSh(extraPath)}
export PATH
mark() { printf '\\n%s %s\\n' ${quoteSh(token)} "$1"; }
{
mark begin
${script}
mark end
} </dev/null 2>/dev/null`;

const IDENTITY = `
mark user
id -un
system=$(uname -s)
mark system
printf '%s\\n' "$system"`;

const MAC_CPU_AND_MEMORY = `
  mark memory
  sysctl -n hw.memsize
  vm_stat
  sysctl -n vm.swapusage
  mark cpu
  iostat -n 0 -w 1 -c 2`;

/** `isFirst`: there is no former answer to compare the CPU time with, so it has to be measured. */
export const loadScript = (isFirst: boolean): string => `${IDENTITY}
case $system in
Linux)
  mark memory
  cat /proc/meminfo
  mark cpu
  head -n 1 /proc/stat${isFirst ? `
  sleep 1
  head -n 1 /proc/stat` : ''}
  ;;
Darwin)${MAC_CPU_AND_MEMORY}
  ;;
esac`;

/**
 * Compares two readings of /proc/<pid>/stat. `ps` would give the average since the start of a process, which hides
 * what is going on now. The name in brackets may contain spaces and brackets itself, so the fields count from the last one.
 */
const BUSIEST_PROCESSES = `
$1 == "cpu" {
  now = 0
  for (i = 2; i <= 9; i++) now += $i
  elapsed = now - elapsed
  round++
  print
  next
}
{
  pid = $1
  rest = $0
  while ((i = index(rest, ")")) > 0) rest = substr(rest, i + 1)
  if (pid !~ /^[0-9]+$/ || split(rest, field, " ") < 22) next
  if (round == 1) { before[pid] = field[12] + field[13]; next }
  if (!(pid in before)) next
  used[pid] = field[12] + field[13] - before[pid]
  memory[pid] = field[22] + 0
}
END {
  for (n = 0; n < ${PROCESS_COUNT}; n++) {
    best = ""
    for (pid in used)
      if (best == "" || used[pid] > used[best] || (used[pid] == used[best] && memory[pid] > memory[best])) best = pid
    if (best == "") break
    share = (elapsed > 0 && used[best] > 0) ? 100 * cores * used[best] / elapsed : 0
    printf "%s %.1f\\n", best, share
    delete used[best]
  }
}`;

/** `isLocalOnly`: a network drive has not answered lately. */
export const statusScript = (isLocalOnly: boolean): string => `${IDENTITY}
mark hostname
uname -n
mark kernel
uname -sr
case $system in
Linux)
  mark release
  cat /etc/os-release || cat /usr/lib/os-release || head -n 1 /etc/redhat-release
  mark uptime
  cat /proc/uptime
  mark average
  cat /proc/loadavg
  cores=$(grep -c '^cpu[0-9]' /proc/stat)
  mark cores
  printf '%s\\n' "$cores"
  mark memory
  cat /proc/meminfo
  sample() { head -n 1 /proc/stat; cat /proc/[0-9]*/stat; }
  busiest=$({ sample; sleep 1; sample; } | awk -v cores="$cores" ${quoteSh(BUSIEST_PROCESSES)})
  mark cpu
  printf '%s\\n' "$busiest"
  folders= files=
  for pid in $(printf '%s\\n' "$busiest" | awk '$1 != "cpu" { print $1 }'); do
    folders="$folders /proc/$pid" files="$files /proc/$pid/status"
  done
  if [ -n "$folders" ]; then
    mark owners
    stat -c '%n %U' $folders
    mark details
    grep -H -E '^(Name|VmRSS):' $files
  fi
  ;;
*)
  if [ "$system" = Darwin ]; then
    mark release
    printf '%s %s\\n' "$(sw_vers -productName)" "$(sw_vers -productVersion)"
    mark uptime
    sysctl -n kern.boottime
    date +%s
    mark average
    sysctl -n vm.loadavg
    mark cores
    sysctl -n hw.ncpu${MAC_CPU_AND_MEMORY}
  fi
  mark processes
  ps -A -o pid= -o user= -o pcpu= -o pmem= -o comm= | sort -rn -k 3 | head -n ${PROCESS_COUNT}
  ;;
esac
limited() {
  "$@" &
  job=$!
  (sleep ${DISK_SECONDS}; kill -9 "$job") >/dev/null &
  guard=$!
  wait "$job"
  code=$?
  kill "$guard"
  return "$code"
}
mark disks
${isLocalOnly ? 'limited df -P -k -l' : `limited df -P -k
if [ $? -gt 128 ]; then
  mark slow
  mark disks
  limited df -P -k -l
fi`}`;

/** Both engines may be there, and the first one may be out of reach for the user. */
export const containersScript = `
exec 3>&1
for engine in docker podman; do
  command -v "$engine" >/dev/null || continue
  mark "$engine-messages"
  list=$("$engine" ps -a --format ${quoteSh(CONTAINER_FORMAT)} 2>&3 3>&-)
  code=$?
  mark "$engine-list"
  printf '%s\\n' "$list"
  mark "$engine-code"
  printf '%s\\n' "$code"
  [ "$code" = 0 ] && [ -n "$list" ] && break
done`;

/** The end of the logs matters if they are too long. */
export const logsScript = (engine: ContainerEngine, containerId: string, lines: number, maxBytes: number): string => `
mark logs
{
  ${engine} logs --tail ${lines} ${quoteSh(containerId)} 2>&1
  code=$?
  mark code
  printf '%s\\n' "$code"
} | tail -c ${maxBytes}`;

export const actionScript = (engine: ContainerEngine, containerId: string, action: ContainerAction): string => `
mark messages
${engine} ${action} ${quoteSh(containerId)} 2>&1
code=$?
mark code
printf '%s\\n' "$code"`;
