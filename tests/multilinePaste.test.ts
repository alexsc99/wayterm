import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MultilinePasteModal } from '../src/components/MultilinePasteModal';

const render = (text: string, productionServers: string[] = []): string =>
  renderToStaticMarkup(createElement(MultilinePasteModal, { text, productionServers, onConfirm: () => {}, onCancel: () => {} }));

describe('MultilinePasteModal', () => {
  it('counts the lines the user has copied, not the line break at the end', () => {
    expect(render('eins\nzwei')).toContain('enthält 2 Zeilen.');
    expect(render('eins\r\nzwei\r\n')).toContain('enthält 2 Zeilen.');
    expect(render('eins\rzwei\r')).toContain('enthält 2 Zeilen.');
    expect(render('eins\n')).toContain('enthält eine Zeile mit Zeilenumbruch.');
    expect(render(Array.from({ length: 10 }, (_, index) => `zeile ${index}`).join('\n'))).toContain('(+2 weitere Zeilen)');
  });

  it('names the production servers and cannot be switched off for them', () => {
    expect(render('eins\nzwei')).toContain('type="checkbox"');
    const production = render('eins\nzwei', ['web', 'db']);
    expect(production).toContain('Der Text geht an „web“ und „db“.');
    expect(production).not.toContain('type="checkbox"');
  });
});
