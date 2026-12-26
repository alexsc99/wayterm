import fs from 'fs';
import path from 'path';

export interface LocalShell {
  file: string;
  args: string[];
}

/** An app of the Microsoft Store is a link that `existsSync` cannot follow. */
function isThere(file: string): boolean {
  try {
    fs.lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

/** Shell for a terminal on this PC: PowerShell 7 if it is installed, otherwise the one that comes with Windows. */
export function windowsShell(env: NodeJS.ProcessEnv, exists: (file: string) => boolean = isThere): LocalShell {
  const { win32 } = path;
  const systemRoot = env.SystemRoot || 'C:\\Windows';
  const candidates = [
    env.ProgramFiles && win32.join(env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe'),
    env.LOCALAPPDATA && win32.join(env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'pwsh.exe'),
    win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  ];
  const powerShell = candidates.find((candidate) => candidate && exists(candidate));
  if (powerShell) return { file: powerShell, args: ['-NoLogo'] };
  return { file: env.ComSpec || win32.join(systemRoot, 'System32', 'cmd.exe'), args: [] };
}

export const localShell = (env: NodeJS.ProcessEnv): LocalShell =>
  process.platform === 'win32' ? windowsShell(env) : { file: env.SHELL || '/bin/zsh', args: ['--login'] };
