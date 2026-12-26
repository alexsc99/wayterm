import { createElement, createRef, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OverwriteConfirmModal } from '../src/components/OverwriteConfirmModal';
import { FileList } from '../src/components/sftp/FileList';
import { TransferPanel } from '../src/components/sftp/TransferPanel';
import type { FileViewState } from '../src/components/sftp/useFileView';
import { SFTPExplorer } from '../src/components/SFTPExplorer';
import type { SSHHost } from '../src/types';
import { DEFAULT_FILE_VIEW, type FileItem, visibleFiles } from '../src/utils/fileList';
import { extendTo, NO_SELECTION, selectOnly } from '../src/utils/fileSelection';
import { TransferQueue, type TransferJob } from '../src/utils/transferQueue';

// Markup only: there is no DOM here, so nothing can be clicked and effects do not run.

beforeEach(() => {
  // React reports that layout effects do nothing on a server.
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

const web = { id: 'web', label: 'Web', hostname: 'web.test', port: 22, username: 'user', authType: 'password' } as SSHHost;
const file = (name: string, more: Partial<FileItem> = {}): FileItem => ({
  name, path: `/srv/${name}`, isDirectory: false, size: 1536, modifyTime: 0, permissions: '644', ...more,
});

const count = (markup: string, part: string) => markup.split(part).length - 1;

function renderList(files: FileItem[], { filter = '', selection = NO_SELECTION, showHidden = true, isLoading = false } = {}): string {
  const view = { ...DEFAULT_FILE_VIEW, showHidden };
  const { rows, total } = visibleFiles(files, view, filter);
  const order = rows.map(({ path }) => path);
  const state: FileViewState = {
    folder: { hostId: 'web', path: '/srv', files },
    rows, order, total, view, filter, selection,
    selected: rows.filter(({ path }) => selection.selected.has(path)),
    setFilter: vi.fn(), sortBy: vi.fn(), toggleHidden: vi.fn(), setSelection: vi.fn(),
  };
  return renderToStaticMarkup(createElement(FileList, {
    listRef: createRef<HTMLDivElement>(), label: 'Dateien', accent: 'emerald', state, hasPermissions: true, isLoading,
    onOpen: vi.fn(), onGoUp: vi.fn(), onFind: vi.fn(), onDragStart: vi.fn(),
  }));
}

describe('FileList', () => {
  const files = ['c', 'a', 'b'].map((name) => file(name));

  it('is one stop for the focus and tells where the keyboard is', () => {
    const order = ['/srv/a', '/srv/b', '/srv/c'];
    const markup = renderList(files, { selection: extendTo(selectOnly('/srv/a'), order, '/srv/b') });
    expect(markup).toMatch(/^<div role="grid" aria-label="Dateien" aria-multiselectable="true" aria-rowcount="4"/);
    expect(count(markup, 'tabindex="0"')).toBe(1);
    expect(count(markup, 'aria-selected="true"')).toBe(2);
    expect(count(markup, 'aria-selected="false"')).toBe(1);
    const active = /aria-activedescendant="([^"]+)"/.exec(markup)?.[1];
    expect(markup).toContain(`<div id="${active}" role="row" aria-rowindex="3" aria-selected="true"`);
    expect(markup).toContain('aria-sort="ascending"');
  });

  it('renders only what is visible of a large folder', () => {
    const many = Array.from({ length: 5000 }, (_, index) => file(`f${index}`));
    expect(count(renderList(many), 'data-vrow')).toBeLessThan(50);
    // The place of the keyboard is not rendered
    expect(renderList(many, { selection: selectOnly('/srv/f4999') })).not.toContain('aria-activedescendant');
  });

  it('says why it is empty', () => {
    expect(renderList([])).toContain('Verzeichnis ist leer.');
    expect(renderList([], { isLoading: true })).toContain('Der Ordner wird geladen …');
    expect(renderList(files, { filter: 'xyz ' })).toContain('Nichts passt zu „xyz“.');
    expect(renderList([file('.env')], { showHidden: false })).toContain('Hier gibt es nur versteckte Dateien.');
  });
});

describe('TransferPanel', () => {
  const backend = {
    run: () => new Promise<never>(() => {}),
    findExisting: async () => [],
    ask: async () => 'cancel' as const,
    reach: async () => {},
    onDone: () => {},
    onTargetChanged: () => {},
  };
  const render = (queue: TransferQueue) => renderToStaticMarkup(createElement(TransferPanel, { queue }));

  /** The panel only reads the list, so its states need no real transfers. */
  function withJobs(...changes: Partial<TransferJob>[]): string {
    const queue = new TransferQueue(backend);
    queue.add({ kind: 'upload', host: { ...web, isProduction: true }, folder: '/srv' }, changes.map((_, index) => ({ name: `f${index}`, path: `/f${index}` })));
    const jobs = queue.getJobs().map((job, index) => ({ ...job, ...changes[index] }));
    return render(Object.assign(queue, { getJobs: () => jobs }));
  }

  it('takes no room without transfers', () => {
    expect(render(new TransferQueue(backend))).toBe('');
  });

  it('shows the running transfer in one line', () => {
    const markup = withJobs({ state: 'running', percent: 42, bytesPerSecond: 2048 }, {}, {});
    expect(markup).toContain('Hochladen: f0 · 2 warten');
    expect(markup).toContain('aria-valuenow="42"');
    expect(markup).toContain('2 KB/s');
    expect(markup).toContain('Alle abbrechen');
    expect(markup).toContain('aria-expanded="false"');
  });

  it('opens by itself when something has gone wrong', () => {
    const markup = withJobs({ state: 'done' }, { state: 'failed', note: 'Keine Rechte' }, { state: 'done', skipped: ['f2/socket'] }, { state: 'cancelled' });
    expect(markup).toContain('aria-expanded="true"');
    expect(markup).toContain('1 fehlgeschlagen · 1 unvollständig · 1 fertig · 1 abgebrochen');
    expect(markup).toContain('Keine Rechte');
    expect(markup).toContain('Nicht übertragen (defekter Link, Sonderdatei oder keine Leserechte): f2/socket');
    expect(markup).toContain('Wiederholen');
    expect(count(markup, '>PROD<')).toBe(4);
  });

  it('shows a part of a very long list', () => {
    const markup = withJobs({ state: 'failed' }, ...Array.from({ length: 499 }, () => ({})));
    expect(count(markup, 'noch einmal versuchen"')).toBe(2);
    expect(markup).toContain('… und 400 weitere');
  });
});

describe('OverwriteConfirmModal', () => {
  const question = (more: Partial<ComponentProps<typeof OverwriteConfirmModal>> = {}) =>
    renderToStaticMarkup(createElement(OverwriteConfirmModal, {
      targetDirectory: '/srv', existingNames: ['a'], newCount: 0, onChoose: vi.fn(), ...more,
    }));

  it('names the server if it is told, and marks production', () => {
    expect(question()).not.toContain('auf <span');
    expect(question({ server: web })).toContain('„Web“');
    expect(question({ server: web })).not.toContain('PROD');
    expect(question({ server: { ...web, isProduction: true } })).toContain('PROD');
  });

  it('offers to transfer only the new files if there are any', () => {
    expect(question()).not.toContain('Nur neue übertragen');
    expect(question({ newCount: 3 })).toContain('Nur neue übertragen (3)');
  });
});

describe('SFTPExplorer', () => {
  const render = (hosts: SSHHost[]) =>
    renderToStaticMarkup(createElement(SFTPExplorer, {
      hosts, isActive: true, selectedHost: null, onSelectHost: vi.fn(), withCredentials: vi.fn(),
    }));

  it('renders without a server', () => {
    const markup = render([]);
    expect(markup).toContain('Wähle oben einen Server aus');
    expect(markup).toContain('aria-label="Dateien auf diesem Mac"');
  });

  it('shows the first server, its groups and the mark for production', () => {
    const markup = render([{ ...web, isProduction: true, group: 'Kunden' }, { ...web, id: 'db', label: 'DB' }]);
    expect(markup).toContain('<optgroup label="Kunden">');
    expect(markup).toContain('<optgroup label="Ohne Gruppe">');
    expect(count(markup, '>PROD<')).toBe(1);
    // Until it is listed nothing can be sent there
    expect(markup).toContain('Der Ordner wird geladen …');
  });
});
