/**
 * False for names no directory can contain. Servers are not trusted here: a name like `../x` in a
 * listing would make a download write outside of the chosen folder.
 */
export function isPlainFileName(name: string): boolean {
  return name !== '' && name !== '.' && name !== '..' && !/[/\0]/.test(name);
}

export function assertPlainFileName(name: string): void {
  if (!isPlainFileName(name)) {
    throw new Error(`Download abgebrochen: Der Server hat einen unzulässigen Dateinamen gesendet (${JSON.stringify(name)}).`);
  }
}
