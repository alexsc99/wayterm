import { useEffect, useLayoutEffect, useState } from 'react';
import type { useOverwritePrompt } from '../../hooks/useOverwritePrompt';
import type { WithCredentials } from '../../hooks/useLoginDialogs';
import type { SSHHost } from '../../types';
import { LOGIN_CANCELLED } from '../../utils/credentials';
import { TRANSFER_CANCELLED } from '../../utils/transferNotice';
import { TransferQueue, type TransferBackend } from '../../utils/transferQueue';

interface TransferQueueOptions extends Pick<TransferBackend, 'onDone' | 'onTargetChanged'> {
  withCredentials: WithCredentials;
  askOverwrite: ReturnType<typeof useOverwritePrompt>['askOverwrite'];
  /** A transfer has found out what a server can do. This has to stay the same function. */
  onProtocol: (hostId: string, protocol: 'sftp' | 'scp') => void;
}

function electronApi(): NonNullable<typeof window.electronAPI> {
  if (!window.electronAPI) throw new Error('Dateiübertragung nicht verfügbar.');
  return window.electronAPI;
}

/** Cancels a request of the main process along with `signal`. */
async function cancellable<T>(id: string, signal: AbortSignal, request: () => Promise<T>): Promise<T> {
  if (signal.aborted) throw new Error(TRANSFER_CANCELLED);
  const cancel = () => void window.electronAPI?.cancelTransfer(id);
  signal.addEventListener('abort', cancel);
  try {
    return await request();
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

/** The queue stays the same, but what it calls belongs to one rendering: every further one has to pass its own with `setOptions`. */
export function createQueue(options: TransferQueueOptions) {
  /** Hosts completed by what the user has entered for a transfer, so that the next one does not ask again. */
  const completedHosts = new WeakMap<SSHHost, SSHHost>();
  let lastRequest = 0;

  const withLogin = async <T>(host: SSHHost, signal: AbortSignal, request: (host: SSHHost) => Promise<T>): Promise<T> => {
    const answer = await options.withCredentials(
      completedHosts.get(host) ?? host,
      async (current) => {
        const value = await request(current);
        completedHosts.set(host, current);
        return { value };
      },
      signal
    );
    if (!answer) throw new Error(LOGIN_CANCELLED);
    return answer.value;
  };

  const queue = new TransferQueue({
    run: ({ target: { kind, host }, sourcePaths, targetPath }, transferId, signal) =>
      withLogin(host, signal, (current) => cancellable(transferId, signal, async () => {
        const api = electronApi();
        if (kind === 'prepare') return api.prepareFileDrag(current, [...sourcePaths], transferId);
        if (kind === 'download') return { skipped: await api.downloadSFTP(current, sourcePaths[0], targetPath, transferId) };
        await api.uploadSFTP(current, sourcePaths[0], targetPath, transferId);
        return {};
      })),
    findExisting: ({ kind, host, folder }, names, signal) =>
      kind === 'download'
        ? electronApi().findExistingLocal(folder, names)
        : withLogin(host, signal, (current) => electronApi().findExistingSFTP(current, folder, names)),
    reach: async (host, signal) => {
      const requestId = `reach_${Date.now()}_${++lastRequest}`;
      await withLogin(host, signal, (current) =>
        cancellable(requestId, signal, () => electronApi().resolveSFTPPath(current, '.', requestId)));
    },
    ask: ({ target: { kind, host, folder }, existingNames, newCount }, signal) =>
      options.askOverwrite({
        targetDirectory: folder === '.' ? '~' : folder,
        existingNames,
        newCount,
        server: kind === 'upload' ? host : undefined,
      }, signal),
    onDone: (job, result) => options.onDone(job, result),
    onTargetChanged: (target) => options.onTargetChanged(target),
  });
  return {
    queue,
    setOptions: (next: TransferQueueOptions) => {
      options = next;
    },
  };
}

/** Queue for the transfers of the file manager. It lives as long as the component, whatever that shows. */
export function useTransferQueue(options: TransferQueueOptions): TransferQueue {
  const { onProtocol } = options;
  const [{ queue, setOptions }] = useState(() => createQueue(options));
  useLayoutEffect(() => setOptions(options));

  useEffect(() => window.electronAPI?.onTransferProgress((event) => {
    const job = queue.progress(event);
    if (job && event.protocol) onProtocol(job.target.host.id, event.protocol);
  }), [queue, onProtocol]);

  return queue;
}
