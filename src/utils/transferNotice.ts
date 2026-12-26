/** Error of a transfer that the user has cancelled. The interface recognises it by this text. */
export const TRANSFER_CANCELLED = 'Übertragung abgebrochen';

/** One line about the entries a folder download left out. */
export function describeSkipped(skipped: readonly string[]): string {
  const more = skipped.length > 3 ? ` und ${skipped.length - 3} weitere` : '';
  return `Nicht übertragen (defekter Link, Sonderdatei oder keine Leserechte): ${skipped.slice(0, 3).join(', ')}${more}`;
}
