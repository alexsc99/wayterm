/** macOS notification from the renderer; a click brings the window to the front and runs `onClick`. */
export function showDesktopNotification(title: string, body: string, onClick?: () => void): void {
  if (typeof Notification === 'undefined' || Notification.permission === 'denied') return;
  try {
    const notification = new Notification(title, { body });
    notification.onclick = () => {
      window.electronAPI?.focusWindow();
      onClick?.();
    };
  } catch {
    // Notifications unavailable (e.g. blocked by the system): nothing to show.
  }
}

/** "42 s", "3 min 5 s", "1 h 2 min". */
export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ${seconds % 60} s`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}
