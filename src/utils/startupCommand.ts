/** `command` as it is typed: a control character in it would act as a key press. */
export const startupLine = (command: string | undefined): string => (command ?? '').replace(/\p{Cc}+/gu, ' ').trim();

/* eslint-disable no-control-regex */
const STRING_SEQUENCE = /\x1b[\]P^_X][^\x07\x1b]*(?:\x07|\x1b\\|$)/g;
const OTHER_SEQUENCE = /\x1b(?:\[[0-?]*[ -/]*[@-~]?|[ -/]*[0-~]?)/g;

/** What is left of the last line of an output on the screen, without colours and the like. */
export const visibleText = (line: string): string => line
  .replace(STRING_SEQUENCE, '')
  .replace(OTHER_SEQUENCE, '')
  .split('\r').at(-1)!
  .replace(/\p{Cc}/gu, '')
  .trim();

/**
 * Something the shell or its startup files want to know before there is a prompt: a new password, a code, a yes. A
 * word in the name of a host or folder does not count, nor does a question that has been answered in the same line.
 */
const LOGIN_QUESTION = new RegExp([
  String.raw`(?<![\w@./~-])(?:[\w-]*(?:passwor[dt]|kennwort|passphrase|passcode)|mot de passe|login|user ?name|benutzer(?:name)?|user|(?:[\w-]* )?code|otp|pin|token|yubikey|factor)(?![\w@./~-])[^:]*:$`,
  String.raw`\?$`,
  String.raw`[([](?:y(?:es)?|j(?:a)?)/n(?:o|ein)?(?:/[^)\]]*)?[)\]][:?]?$`,
  String.raw`--\s?(?:more|mehr|weiter)\s?--`,
  String.raw`\b(?:press|hit|drücke?|drücken sie)\b.*\b(?:key|enter|return|space|taste|eingabetaste|leertaste)\b`,
].join('|'), 'iu');

/** No question that matters is longer, and a server can send anything. */
const MAX_QUESTION_LENGTH = 300;

/** `text` is the last line on the screen. */
export const isLoginQuestion = (text: string): boolean => LOGIN_QUESTION.test(text.slice(-MAX_QUESTION_LENGTH).trim());

const TERMINAL_REPLIES = new RegExp(`^(?:${[
  // Kind of terminal, state, cursor position, modes, size, focus.
  String.raw`\x1b\[[?>=]?[\d;]*(?:c|n|R|\$y|t|u)`,
  String.raw`\x1b\[[IO]`,
  // Colours and settings.
  String.raw`\x1b[\]P][^\x07\x1b]*(?:\x07|\x1b\\)`,
].join('|')})+$`);
/* eslint-enable no-control-regex */

/** What the terminal itself answers to the questions of a shell. It comes the same way as the keys of the user. */
export const isTerminalReply = (input: string): boolean => TERMINAL_REPLIES.test(input);
