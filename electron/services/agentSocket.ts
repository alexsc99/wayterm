import fs from 'fs';

const PIPES = '\\\\.\\pipe\\';
/** Of the service „OpenSSH Authentication Agent“, which is switched off by default. */
const WINDOWS_AGENT = 'openssh-ssh-agent';

/** Where the ssh-agent of the user can be reached. Undefined if there is none. */
export function agentSocket(): string | undefined {
  if (process.env.SSH_AUTH_SOCK) return process.env.SSH_AUTH_SOCK;
  if (process.platform !== 'win32') return undefined;
  try {
    return fs.readdirSync(PIPES).includes(WINDOWS_AGENT) ? PIPES + WINDOWS_AGENT : undefined;
  } catch {
    return undefined;
  }
}
