import { app, BrowserWindow, nativeImage, type NativeImage, type WebContents } from 'electron';
import fs from 'fs';
import path from 'path';
import type { SSHHost } from '../../src/types';
import { localFileName } from '../../src/utils/localPath';
import { isPlainFileName } from './sftp/remoteNames';
import type { ProgressReceiver } from './sftp/types';
import type { SFTPService } from './SFTPService';

/** Followed by the process that the folder belongs to. */
const FOLDER_PREFIX = 'wayterm-drag-';
const FOLDER_NAME = /^wayterm-drag-(\d+)-/;

/** A sheet of paper, 64 x 64. macOS refuses a drag without an image, and the icon of the file itself is not there in time. */
const ICON = 'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAABCklEQVR42u3bMQqDQBCFYY/j9cQuOURuIAip0mqTe1jkFhJSCKbYKKxgmSXZmYf8D14/8yWsCG5REEIISUtVncql3dJpacjUi/Lyr4yLayPEXz40zTWM4zPM8/vvlUbY/va5lt8D1PVZD2EbLtfye4C+v+shWAIMw0MPwRpADsEDQArBC0AGwRNAAsEbwB1BAcAVQQXADcESQPLdQRwgHALgFzQAAAAAAAAAAMAPoG1vWQsAAJwBAAAAAAA8BQAAgDMAAAAAAOB4TwEAAOAMAAAAAAAAAAAAdAGyfy6f2nWWCDBZAGS/MJG6/DpLBOgsACyvzKR0nam0+lbQ4tLUt53iLDbLE0LIkfIB+sdoVG3a7soAAAAASUVORK5CYII=';

function isRunning(processId: number): boolean {
  try {
    return process.kill(processId, 0);
  } catch (error: unknown) {
    // Without the right to send a signal there is still somebody to receive it.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** Folders of runs that have not come to their end. */
function removeLeftovers(directory: string): void {
  for (const name of fs.readdirSync(directory)) {
    const owner = Number(FOLDER_NAME.exec(name)?.[1]);
    // This run has no folder yet, so one with its number is from an earlier process.
    if (!owner || (owner !== process.pid && isRunning(owner))) continue;
    fs.rm(path.join(directory, name), { recursive: true, force: true }, () => {});
  }
}

/** Several downloads are one transfer for the user, so each of them moves the progress on by its part only. */
const partOf = (window: BrowserWindow, index: number, count: number): ProgressReceiver => ({
  isDestroyed: () => window.isDestroyed(),
  webContents: {
    send: (channel, event) => window.webContents.send(channel, { ...event, percent: Math.floor((index * 100 + event.percent) / count) }),
  },
});

/** Files that are dragged out of the window, e.g. into the Finder. Those of a server are downloaded before. */
export class DragOutService {
  /** Holds all downloads of this run. Nobody else may look into it. */
  private folder: string | null = null;
  private icon: NativeImage | null = null;

  constructor(private readonly files: SFTPService) {
    try {
      removeLeftovers(app.getPath('temp'));
    } catch (error: unknown) {
      console.warn('[Drag] Leftover files could not be removed:', error);
    }
  }

  /** Starts a native drag with files of this Mac. Only works while the mouse button is down. */
  start(paths: unknown, sender: WebContents): void {
    if (!Array.isArray(paths) || paths.length === 0 || !paths.every((item): item is string => typeof item === 'string' && path.isAbsolute(item))) {
      throw new Error('Zum Herausziehen fehlen gültige Dateipfade.');
    }
    // macOS ends the drag without a word if one of them is missing.
    const missing = paths.find((item) => !fs.existsSync(item));
    if (missing !== undefined) throw new Error(`Diese Datei gibt es nicht mehr: ${missing}`);
    this.icon ??= nativeImage.createFromBuffer(Buffer.from(ICON, 'base64'), { scaleFactor: 2 });
    sender.startDrag({ file: paths[0], files: paths, icon: this.icon });
  }

  /**
   * Downloads files or folders of a server into a temporary folder. `files` are their paths there, `skipped` the
   * entries of folders that had to be left out.
   */
  async prepare(host: SSHHost, remotePaths: string[], transferId: string, sender: WebContents): Promise<{ files: string[]; skipped: string[] }> {
    const window = BrowserWindow.fromWebContents(sender);
    if (!window) throw new Error('Das Fenster ist schon geschlossen.');
    if (!Array.isArray(remotePaths) || remotePaths.length === 0) throw new Error('Es ist nichts ausgewählt.');
    const names = remotePaths.map((item) => path.posix.basename(String(item)));
    if (!names.every(isPlainFileName)) throw new Error('Einer der Pfade ist ungültig. Lade den Ordner neu und versuche es noch einmal.');

    const folder = fs.mkdtempSync(path.join(this.ownFolder(), 'download-'));
    try {
      const files: string[] = [];
      const skipped: string[] = [];
      for (const [index, remotePath] of remotePaths.entries()) {
        const localPath = freePath(folder, localFileName(names[index]));
        skipped.push(...await this.files.downloadFile(host, remotePath, localPath, transferId, partOf(window, index, remotePaths.length)));
        if (!fs.existsSync(localPath)) throw new Error(`Der Server hat „${names[index]}“ nicht gesendet.`);
        files.push(localPath);
      }
      return { files, skipped };
    } catch (error: unknown) {
      // The last block of a cancelled download may still be on its way to the disk.
      await fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
      throw error;
    }
  }

  /** Deletes the temporary files. What the Finder is still copying at that moment stays incomplete. */
  cleanUp(): void {
    if (!this.folder) return;
    try {
      fs.rmSync(this.folder, { recursive: true, force: true });
      this.folder = null;
    } catch (error: unknown) {
      // The next start tries again, and everything else still has to be ended now.
      console.warn('[Drag] Temporary files could not be removed:', error);
    }
  }

  private ownFolder(): string {
    // The system removes temporary files that are a few days old.
    if (!this.folder || !fs.existsSync(this.folder)) {
      this.folder = fs.mkdtempSync(path.join(app.getPath('temp'), `${FOLDER_PREFIX}${process.pid}-`));
    }
    return this.folder;
  }
}

/** Path for a new entry. The disk decides whether a name is taken, because for macOS `A.txt` and `a.txt` are the same. */
function freePath(folder: string, name: string): string {
  const { name: stem, ext } = path.parse(name);
  let candidate = path.join(folder, name);
  for (let number = 2; fs.existsSync(candidate); number++) candidate = path.join(folder, `${stem} ${number}${ext}`);
  return candidate;
}
