import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { terminalWindowName, windowFeatures, type WindowPlacement } from '../utils/terminalWindow';

type View = Window & typeof globalThis;

/** An open window that a terminal can be shown in. */
export interface TerminalWindow {
  view: View;
  /** For `createPortal`: this page goes on rendering, only somewhere else. */
  root: HTMLElement;
}

interface OpenWindow extends TerminalWindow {
  id: string;
  /** The styles are there, without which the terminal would get a wrong size. */
  ready: Promise<unknown>;
  close: () => void;
}

const STYLES_TIMEOUT_MS = 1000;

let openedCount = 0;

/** Gives the empty window the styles of this page and its theme, now and after every change. */
function preparePage(view: View): Pick<OpenWindow, 'root' | 'ready'> & { stop: () => void } {
  const page = view.document;
  // Without a doctype the page would be laid out by the rules of the nineties.
  page.open();
  page.write('<!doctype html><html><head></head><body></body></html>');
  page.close();

  const styles = Array.from(document.querySelectorAll<HTMLLinkElement | HTMLStyleElement>('link[rel="stylesheet"], style'), (original) => {
    const copy = page.importNode(original, true);
    if (original.tagName !== 'LINK') {
      page.head.append(copy);
      return undefined;
    }
    (copy as HTMLLinkElement).href = (original as HTMLLinkElement).href;
    return new Promise<void>((resolve) => {
      copy.addEventListener('load', () => resolve());
      copy.addEventListener('error', () => resolve());
      page.head.append(copy);
    });
  });

  const source = document.documentElement;
  const copyTheme = () => {
    for (const { name, value } of Array.from(source.attributes)) page.documentElement.setAttribute(name, value);
  };
  copyTheme();
  const observer = new MutationObserver(copyTheme);
  observer.observe(source, { attributes: true });

  page.body.className = document.body.className;
  const root = page.createElement('div');
  page.body.append(root);
  return {
    root,
    ready: Promise.race([Promise.all(styles), new Promise((resolve) => setTimeout(resolve, STYLES_TIMEOUT_MS))]),
    stop: () => observer.disconnect(),
  };
}

/**
 * Takes over the frames of the window. xterm waits for one before it draws again, but a minimized window has none and a
 * closed one never will. Returns a function that runs what is still waiting at once.
 */
function trackFrames(view: View): () => void {
  const waiting = new Map<number, FrameRequestCallback>();
  const request = view.requestAnimationFrame.bind(view);
  const cancel = view.cancelAnimationFrame.bind(view);
  view.requestAnimationFrame = (callback) => {
    const id = request((time) => {
      waiting.delete(id);
      callback(time);
    });
    waiting.set(id, callback);
    return id;
  };
  view.cancelAnimationFrame = (id) => {
    waiting.delete(id);
    cancel(id);
  };
  return () => {
    for (const [id, callback] of Array.from(waiting)) {
      view.cancelAnimationFrame(id);
      callback(view.performance.now());
    }
  };
}

function openWindow(sessionId: string, placement: WindowPlacement): OpenWindow | null {
  openedCount += 1;
  const id = `${sessionId}.${openedCount}`;
  const view = window.open('about:blank', terminalWindowName(id), windowFeatures(placement)) as View | null;
  if (!view) return null;
  const { root, ready, stop } = preparePage(view);
  const finishFrames = trackFrames(view);
  return {
    id,
    view,
    root,
    ready,
    close: () => {
      stop();
      finishFrames();
      window.electronAPI?.closeTerminalWindow(id);
    },
  };
}

interface TerminalWindowsOptions {
  /** The user closes the window: the terminal goes back to the main one. */
  onClosing: (sessionId: string) => void;
  onFailed: (sessionId: string) => void;
}

/**
 * Keeps a window open for every session in `detached`. Returns those that are ready, by session, and a function that
 * brings one to the front. A window closes once its session is no longer in `detached`, after the terminal has left.
 */
export function useTerminalWindows(detached: ReadonlyMap<string, WindowPlacement>, options: TerminalWindowsOptions) {
  const [ready, setReady] = useState<ReadonlyMap<string, TerminalWindow>>(new Map());
  const openRef = useRef(new Map<string, OpenWindow>());
  const optionsRef = useRef(options);
  optionsRef.current = options;

  // Layout effect: runs after React has taken the terminal out of a window that is not needed any more.
  useLayoutEffect(() => {
    const open = openRef.current;
    for (const [sessionId, own] of Array.from(open)) {
      if (detached.has(sessionId)) continue;
      open.delete(sessionId);
      own.close();
      setReady((prev) => new Map(Array.from(prev).filter(([id]) => id !== sessionId)));
    }
    for (const [sessionId, placement] of detached) {
      if (open.has(sessionId)) continue;
      const own = openWindow(sessionId, placement);
      if (!own) {
        optionsRef.current.onFailed(sessionId);
        continue;
      }
      open.set(sessionId, own);
      void own.ready.then(() => {
        if (open.get(sessionId) === own) setReady((prev) => new Map(prev).set(sessionId, { view: own.view, root: own.root }));
      });
    }
  }, [detached]);

  useEffect(() => {
    const open = openRef.current;
    const unsubscribe = window.electronAPI?.onTerminalWindowClosing((id) => {
      const sessionId = Array.from(open).find(([, own]) => own.id === id)?.[0];
      if (sessionId) optionsRef.current.onClosing(sessionId);
      // Nothing of ours is in it.
      else window.electronAPI?.closeTerminalWindow(id);
    });
    return () => {
      unsubscribe?.();
      open.forEach((own) => own.close());
      open.clear();
    };
  }, []);

  const terminalWindows = useMemo<ReadonlyMap<string, TerminalWindow>>(
    () => new Map(Array.from(ready).filter(([sessionId]) => detached.has(sessionId))),
    [ready, detached],
  );
  const focusWindow = (sessionId: string) => {
    const own = openRef.current.get(sessionId);
    if (own) window.electronAPI?.focusTerminalWindow(own.id);
  };
  return { terminalWindows, focusWindow };
}
