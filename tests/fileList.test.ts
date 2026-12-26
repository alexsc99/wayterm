import { describe, expect, it } from 'vitest';
import {
  childPath,
  columnsFor,
  columnTemplate,
  countFiles,
  DEFAULT_FILE_VIEW,
  describeFile,
  describeSelection,
  entryTowards,
  type FileItem,
  type FileSort,
  formatFileSize,
  formatFileTime,
  listPaths,
  nextSort,
  parseFileView,
  sortFiles,
  visibleFiles,
} from '../src/utils/fileList';

const file = (name: string, more: Partial<FileItem> = {}): FileItem => ({
  name,
  path: `/data/${name}`,
  isDirectory: false,
  size: 0,
  modifyTime: 0,
  ...more,
});
const folder = (name: string, more: Partial<FileItem> = {}) => file(name, { isDirectory: true, ...more });
const names = (files: FileItem[]) => files.map(({ name }) => name);
const by = (column: FileSort['column'], isDescending = false): FileSort => ({ column, isDescending });

describe('sortFiles', () => {
  it('sorts names like a human, with folders first', () => {
    const files = [file('file10'), file('File2'), folder('zeta'), file('äpfel'), file('birnen'), folder('alpha'), file('file1')];
    expect(names(sortFiles(files, by('name')))).toEqual(['alpha', 'zeta', 'äpfel', 'birnen', 'file1', 'File2', 'file10']);
    expect(names(sortFiles(files, by('name', true)))).toEqual(['zeta', 'alpha', 'file10', 'File2', 'file1', 'birnen', 'äpfel']);
  });

  it('does not change the list it gets', () => {
    const files = [file('b'), file('a')];
    sortFiles(files, by('name'));
    expect(names(files)).toEqual(['b', 'a']);
  });

  it('keeps names that only differ in case in the same order, whatever comes first', () => {
    expect(names(sortFiles([file('readme'), file('README')], by('name')))).toEqual(['README', 'readme']);
    expect(names(sortFiles([file('README'), file('readme')], by('name')))).toEqual(['README', 'readme']);
  });

  it('sorts by size, equal ones by name in both directions', () => {
    const files = [file('b', { size: 5 }), file('big', { size: 900 }), file('a', { size: 5 })];
    expect(names(sortFiles(files, by('size')))).toEqual(['a', 'b', 'big']);
    expect(names(sortFiles(files, by('size', true)))).toEqual(['big', 'a', 'b']);
  });

  it('does not sort folders by their size, which says nothing', () => {
    const files = [folder('b', { size: 4096 }), folder('a', { size: 96 }), folder('c', { size: 1 })];
    expect(names(sortFiles(files, by('size', true)))).toEqual(['a', 'b', 'c']);
  });

  it('sorts by time and by permissions', () => {
    const files = [
      file('new', { modifyTime: 300, permissions: '600' }),
      file('old', { modifyTime: 100, permissions: '755' }),
      file('middle', { modifyTime: 200, permissions: '44' }),
    ];
    expect(names(sortFiles(files, by('modified')))).toEqual(['old', 'middle', 'new']);
    expect(names(sortFiles(files, by('modified', true)))).toEqual(['new', 'middle', 'old']);
    expect(names(sortFiles(files, by('permissions')))).toEqual(['middle', 'new', 'old']);
  });
});

describe('nextSort', () => {
  it('turns the same column round and starts others in their usual direction', () => {
    expect(nextSort(by('name'), 'name')).toEqual(by('name', true));
    expect(nextSort(by('name', true), 'name')).toEqual(by('name'));
    expect(nextSort(by('name', true), 'permissions')).toEqual(by('permissions'));
    expect(nextSort(by('name'), 'size')).toEqual(by('size', true));
    expect(nextSort(by('size', true), 'size')).toEqual(by('size'));
    expect(nextSort(by('name'), 'modified')).toEqual(by('modified', true));
  });
});

describe('visibleFiles', () => {
  const files = [file('.env'), file('Access.log'), file('error.log'), folder('.git'), folder('logs')];

  it('shows everything by default', () => {
    expect(visibleFiles(files, DEFAULT_FILE_VIEW, '')).toMatchObject({ total: 5 });
    expect(names(visibleFiles(files, DEFAULT_FILE_VIEW, '  ').rows)).toHaveLength(5);
  });

  it('filters by a part of the name, whatever its case', () => {
    const { rows, total } = visibleFiles(files, DEFAULT_FILE_VIEW, ' LOG ');
    expect(names(rows)).toEqual(['logs', 'Access.log', 'error.log']);
    expect(total).toBe(5);
  });

  it('leaves hidden files out of the total if they are not shown', () => {
    const { rows, total } = visibleFiles(files, { ...DEFAULT_FILE_VIEW, showHidden: false }, 'e');
    expect(names(rows)).toEqual(['Access.log', 'error.log']);
    expect(total).toBe(3);
  });

  it('finds umlauts of either notation', () => {
    const decomposed = file('Übersicht.txt'.normalize('NFD'));
    expect(visibleFiles([decomposed], DEFAULT_FILE_VIEW, 'übers'.normalize('NFC')).rows).toEqual([decomposed]);
    expect(visibleFiles([file('Übersicht.txt')], DEFAULT_FILE_VIEW, 'übers'.normalize('NFD')).rows).toHaveLength(1);
  });

  it('takes the filter literally', () => {
    expect(names(visibleFiles([file('a.b'), file('axb'), file('a*')], DEFAULT_FILE_VIEW, 'a.b').rows)).toEqual(['a.b']);
    expect(names(visibleFiles([file('a.b'), file('a*')], DEFAULT_FILE_VIEW, '*').rows)).toEqual(['a*']);
  });
});

describe('columnsFor', () => {
  it('shows all columns if there is room, permissions only for servers', () => {
    expect(columnsFor(600, true, 'name')).toEqual(['name', 'size', 'modified', 'permissions']);
    expect(columnsFor(600, false, 'name')).toEqual(['name', 'size', 'modified']);
  });

  it('gives up the less important ones first', () => {
    expect(columnsFor(400, true, 'name')).toEqual(['name', 'size', 'modified']);
    // Two lists in the smallest window next to the sidebar
    expect(columnsFor(328, true, 'name')).toEqual(['name', 'size']);
    expect(columnsFor(200, true, 'name')).toEqual(['name']);
    expect(columnsFor(0, true, 'name')).toEqual(['name']);
  });

  it('keeps the column the list is sorted by', () => {
    expect(columnsFor(328, true, 'modified')).toEqual(['name', 'modified']);
    expect(columnsFor(328, true, 'permissions')).toEqual(['name', 'size', 'permissions']);
  });

  it('never needs more room than there is', () => {
    for (let width = 250; width < 700; width += 1) {
      const fixed = columnTemplate(columnsFor(width, true, 'size')).match(/\d+(?=px)/g) ?? [];
      const used = fixed.reduce((sum, value) => sum + Number(value) + 8, 0);
      expect(width - 38 - used).toBeGreaterThanOrEqual(140);
    }
  });
});

describe('texts', () => {
  it('writes sizes the German way', () => {
    expect([0, 1, 1023, 1024, 1536, 1048576, 5 * 1024 ** 4].map(formatFileSize)).toEqual([
      '0 B', '1 B', '1.023 B', '1 KB', '1,5 KB', '1 MB', '5 TB',
    ]);
    expect(formatFileSize(1024 ** 2 - 1)).toBe('1 MB');
    expect(formatFileSize(5000 * 1024 ** 5)).toBe('5.000 PB');
    expect([NaN, -1, Infinity].map(formatFileSize)).toEqual(['–', '–', '–']);
  });

  it('writes times short', () => {
    expect(formatFileTime(new Date(2026, 11, 24, 9, 7).getTime())).toBe('24.12.26, 09:07');
    expect(formatFileTime(NaN)).toBe('–');
    expect(formatFileTime(1e18)).toBe('–');
  });

  it('counts files and folders', () => {
    expect(countFiles([file('a')])).toBe('1 Datei');
    expect(countFiles([file('a'), file('b')])).toBe('2 Dateien');
    expect(countFiles([folder('a')])).toBe('1 Ordner');
    expect(countFiles([folder('a'), folder('b')])).toBe('2 Ordner');
    expect(countFiles([folder('a'), file('b')])).toBe('2 Einträge');
    expect(countFiles([])).toBe('0 Dateien');
  });

  it('describes the selection', () => {
    expect(describeSelection([])).toBe('Nichts ausgewählt');
    expect(describeSelection([file('a.txt')])).toBe('Ausgewählt: a.txt');
    expect(describeSelection([folder('logs')])).toBe('Ausgewählt: logs (Ordner)');
    expect(describeSelection([file('a', { size: 1024 }), file('b', { size: 512 })])).toBe('Ausgewählt: 2 Dateien, 1,5 KB');
    expect(describeSelection([file('a', { size: 1024 }), folder('b')])).toBe('Ausgewählt: 2 Einträge');
  });

  it('tells in the tooltip what narrow lists leave out', () => {
    const text = describeFile(file('a.txt', { size: 2048, permissions: '640', isSymlink: true, modifyTime: new Date(2026, 0, 2, 3, 4, 5).getTime() }));
    expect(text).toBe('a.txt\nDatei (Verknüpfung), 2 KB\nGeändert: Freitag, 2. Januar 2026 um 03:04:05\nRechte: 640');
    expect(describeFile(folder('x'))).not.toContain('Rechte');
  });
});

describe('paths', () => {
  it('lists only the first ones of many', () => {
    expect(listPaths(['/a', '/b'])).toBe('/a\n/b');
    const lines = listPaths(Array.from({ length: 12 }, (_, index) => `/${index}`)).split('\n');
    expect(lines).toHaveLength(11);
    expect(lines.slice(-2)).toEqual(['/9', '… und 2 weitere']);
  });

  it('joins folder and name', () => {
    expect(childPath('/var/www', 'a')).toBe('/var/www/a');
    expect(childPath('/var/www/', 'a')).toBe('/var/www/a');
    expect(childPath('/', 'a')).toBe('/a');
    expect(childPath('.', 'a')).toBe('a');
    expect(childPath('', '/a')).toBe('a');
    expect(childPath('sub', 'a')).toBe('sub/a');
  });

  it('finds the folder one has come from', () => {
    expect(entryTowards('/var', '/var/www')).toBe('/var/www');
    expect(entryTowards('/var', '/var/www/html/css')).toBe('/var/www');
    expect(entryTowards('/', '/var/www')).toBe('/var');
    expect(entryTowards('/var/www', '/var')).toBeNull();
    expect(entryTowards('/var', '/var')).toBeNull();
    expect(entryTowards('/var', '/variable/x')).toBeNull();
    expect(entryTowards('.', '/var')).toBeNull();
  });
});

describe('parseFileView', () => {
  it('reads what was saved', () => {
    const view = { sort: by('modified', true), showHidden: false };
    expect(parseFileView(JSON.stringify(view), 'local')).toEqual(view);
  });

  it('falls back to the default for each damaged part', () => {
    for (const raw of [null, '', '{', 'null', '7', '[]', '{"sort":null}', '{"sort":{"column":"owner"}}']) {
      expect(parseFileView(raw, 'remote')).toEqual(DEFAULT_FILE_VIEW);
    }
    expect(parseFileView('{"sort":{"column":"size","isDescending":"yes"},"showHidden":0}', 'remote')).toEqual({
      sort: by('size'),
      showHidden: true,
    });
  });

  it('does not sort local files by permissions, which their list does not have', () => {
    const raw = JSON.stringify({ sort: by('permissions', true), showHidden: false });
    expect(parseFileView(raw, 'local')).toEqual({ sort: by('name'), showHidden: false });
    expect(parseFileView(raw, 'remote').sort).toEqual(by('permissions', true));
  });
});
