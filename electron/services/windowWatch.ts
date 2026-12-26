import { BrowserWindow, powerMonitor } from 'electron';
import { NOBODY_WATCHES } from '../../src/utils/serverStatus';

/**
 * Fails if nobody can see the answer to a question that the app asks on its own. The renderer cannot find that out:
 * without background throttling its pages count as visible all the time.
 */
export function requireWatcher(): void {
  const isShown = BrowserWindow.getAllWindows().some((window) => window.isVisible() && !window.isMinimized());
  if (!isShown || powerMonitor.getSystemIdleState(60) === 'locked') throw new Error(NOBODY_WATCHES);
}
