import { describe, expect, it } from 'vitest';
import { asksForPassword } from '../src/utils/passwordPrompt';
import table from './passwordPrompts.json';

describe('the stored password', () => {
  it.each(table)('for %j: %j %s', (prompt, expected, username = 'user') => {
    expect(asksForPassword(prompt as string, username as string)).toBe(expected);
  });

  it('is decided on quickly, whatever a server sends', () => {
    const start = performance.now();
    for (const part of ["'s ", '@', '(a@', 'password for ', ' ', "a's"]) asksForPassword(part.repeat(200_000), 'user');
    expect(performance.now() - start).toBeLessThan(500);
  });
});
