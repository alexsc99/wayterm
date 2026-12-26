import { useCallback, useEffect, useRef } from 'react';
import { Polling, type PollingOptions } from '../utils/polling';

/**
 * Asks regularly while the component exists and `isActive`. The functions in `options` are always those of the last
 * render; the times are those of the first one. Returns `refresh` of the polling.
 */
export function usePolling<T>(options: PollingOptions<T>, isActive: boolean): () => void {
  const optionsRef = useRef(options);
  const pollingRef = useRef<Polling<T>>();

  useEffect(() => {
    optionsRef.current = options;
  });

  useEffect(() => {
    const polling = new Polling<T>({
      ...optionsRef.current,
      ask: () => optionsRef.current.ask(),
      onAnswer: (answer) => optionsRef.current.onAnswer(answer),
      onFailure: (error) => optionsRef.current.onFailure(error),
    });
    pollingRef.current = polling;
    return () => polling.stop();
  }, []);

  useEffect(() => pollingRef.current?.setActive(isActive), [isActive]);

  return useCallback(() => pollingRef.current?.refresh(), []);
}
