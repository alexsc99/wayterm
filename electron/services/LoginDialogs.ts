import { LoginDialogState, LoginQuestion, LoginReply } from '../../src/types';
import { LOGIN_REJECTED, splitServerText } from '../../src/utils/credentials';

/** Dialog of one login. Nothing appears before the server needs the user. */
export interface LoginDialog {
  isOpen: () => boolean;
  ask: (question: LoginQuestion) => Promise<string[]>;
  /** The server waits for something that has to be done elsewhere, as `serverText` says. */
  inform: (serverText: string) => void;
  /** Wayterm's guess why it is taking so long. */
  hint: (message: string) => void;
  /** The login has failed; resolves if the user wants to try again. */
  ended: (message: string) => Promise<void>;
  close: () => void;
}

interface OpenDialog {
  state: LoginDialogState;
  /** Gets the reply to the current step, unless it is to cancel the login. */
  onReply?: (reply: LoginReply) => void;
  cancel: () => void;
}

/** Login dialogs of all connections. The renderer only draws them and sends the replies. */
export class LoginDialogs {
  private readonly dialogs = new Map<number, OpenDialog>();
  private lastId = 0;

  /** `show` gets all open dialogs and returns false if there is no window for them. */
  constructor(private readonly show: (dialogs: LoginDialogState[]) => boolean) {}

  /** `cancel` has to end the login. */
  create(info: Pick<LoginDialogState, 'host' | 'targetLabel' | 'additional'>, cancel: () => void): LoginDialog {
    const id = ++this.lastId;
    let isClosed = false;
    const update = (change: Pick<LoginDialogState, 'phase'> & Partial<LoginDialogState>, onReply?: OpenDialog['onReply']): void => {
      if (isClosed) return;
      const former = this.dialogs.get(id)?.state ?? { id, step: 0, ...info, question: { serverText: '', prompts: [] } };
      this.dialogs.set(id, { state: { ...former, step: former.step + 1, message: undefined, ...change }, onReply, cancel });
      if (!this.publish()) cancel();
    };
    return {
      isOpen: () => this.dialogs.has(id),
      ask: (question) => new Promise((resolve, reject) => {
        update({ phase: 'question', question }, (reply) => {
          update({ phase: 'waiting' });
          if (reply.kind === 'answers') resolve(reply.answers);
          // Ends like a refused password, so that the dialog for the password opens.
          else reject(new Error(LOGIN_REJECTED));
        });
      }),
      inform: (serverText) => update({ phase: 'waiting', question: { serverText, prompts: [] } }),
      hint: (message) => {
        if (this.dialogs.get(id)?.state.phase === 'waiting') update({ phase: 'waiting', message });
      },
      ended: (error) => new Promise((resolve) => {
        const { message, serverText = '' } = splitServerText(error);
        update({ phase: 'ended', message, question: { serverText, prompts: [] } }, () => {
          update({ phase: 'waiting', question: { serverText: '', prompts: [] } });
          resolve();
        });
      }),
      close: () => {
        isClosed = true;
        if (this.dialogs.delete(id)) this.publish();
      },
    };
  }

  /** Reply of the user; ignored if the dialog has moved on in the meantime. */
  answer(id: number, step: number, reply: LoginReply): void {
    const dialog = this.dialogs.get(id);
    if (reply.kind === 'cancel') dialog?.cancel();
    else if (dialog?.state.step === step) dialog.onReply?.(reply);
  }

  private publish(): boolean {
    return this.show([...this.dialogs.values()].map(({ state }) => state));
  }
}
