import type { SSHHost, LoginDialogState, LoginReply } from '../../src/types';
import { LoginDialogs } from '../../electron/services/LoginDialogs';
import { SshLinks } from '../../electron/services/SshLinks';
import type { HostKeyVerifier } from '../../electron/services/HostKeyVerifier';
import { trustAllHostKeys } from './sshTestServer';

/**
 * Connections for a service under test. `answers` plays the user: it sees every state of a dialog and may reply to it.
 * Without it nobody answers, so a login that needs the user stays open.
 */
export function testLinks(getHosts: () => SSHHost[] = () => [], options: {
  answers?: (dialog: LoginDialogState) => LoginReply | undefined;
  hostKeyVerifier?: HostKeyVerifier;
  onLogin?: () => void;
  timing?: ConstructorParameters<typeof SshLinks>[1];
} = {}): {
  links: SshLinks;
  dialogs: LoginDialogs;
  /** Every state that the user has seen, in order. */
  shown: LoginDialogState[];
} {
  const shown: LoginDialogState[] = [];
  const dialogs = new LoginDialogs((open) => {
    for (const dialog of open) {
      if (shown.some(({ id, step }) => id === dialog.id && step === dialog.step)) continue;
      shown.push(dialog);
      const reply = options.answers?.(dialog);
      if (reply) setImmediate(() => dialogs.answer(dialog.id, dialog.step, reply));
    }
    return true;
  });
  const links = new SshLinks({
    hostKeyVerifier: options.hostKeyVerifier ?? trustAllHostKeys,
    resolveHosts: getHosts,
    dialogs,
    onLogin: options.onLogin ?? (() => {}),
  }, options.timing);
  return { links, dialogs, shown };
}
