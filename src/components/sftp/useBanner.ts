import { useCallback, useEffect, useState } from 'react';

export interface BannerMessage {
  type: 'error' | 'success' | 'info';
  text: string;
}

const SUCCESS_MS = 4000;

/** One message above the lists. A success disappears by itself, everything else stays until it is closed or replaced. */
export function useBanner(): {
  message: BannerMessage | null;
  show: (type: BannerMessage['type'], text: string) => void;
  /** For an error that follows from another one, which tells more and stays. */
  showFollowUp: (text: string) => void;
  close: () => void;
} {
  const [message, setMessage] = useState<BannerMessage | null>(null);

  useEffect(() => {
    if (message?.type !== 'success') return;
    const timer = setTimeout(() => setMessage(null), SUCCESS_MS);
    return () => clearTimeout(timer);
  }, [message]);

  const show = useCallback((type: BannerMessage['type'], text: string) => setMessage({ type, text }), []);
  const showFollowUp = useCallback((text: string) => setMessage((shown) => (shown?.type === 'error' ? shown : { type: 'error', text })), []);
  const close = useCallback(() => setMessage(null), []);
  return { message, show, showFollowUp, close };
}
