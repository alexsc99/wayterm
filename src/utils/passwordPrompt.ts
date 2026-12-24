/**
 * Prompts that ask for the password of an account, and nothing else. Everything unknown goes to the user:
 * a code, a PIN or a new password must never be answered with the stored password.
 * The iOS app has the same rule; tests/passwordPrompts.json holds for both.
 */
const PASSWORD_PROMPT = new RegExp([
  String.raw`^(?:\((\S+@[^\s@)]+)\)\s*)?`,
  String.raw`(?:(\S+)'s\s+|(?:please\s+)?enter\s+(?:your\s+)?)?`,
  String.raw`(?:(?:ldap|unix|ad)\s+)?`,
  String.raw`(?:password|passwort|kennwort|mot\s+de\s+passe|first\s+factor)`,
  String.raw`(?:\s+(?:for|für)\s+(\S+?))?\s*:?$`,
].join(''), 'iu');

/** No server asks for a password with more than this. */
const MAX_LENGTH = 200;

/** True if a server asks for the password of `username`, and not for that of another account. */
export function asksForPassword(prompt: string, username: string): boolean {
  // PAM puts its messages in front of the question.
  const question = prompt.trim().split(/[\r\n]/).pop()!.trim();
  const match = question.length <= MAX_LENGTH ? PASSWORD_PROMPT.exec(question) : null;
  const account = username.toLowerCase();
  return match !== null && match.slice(1).every((name: string | undefined) =>
    name === undefined || name.toLowerCase() === account || name.toLowerCase().startsWith(`${account}@`));
}
