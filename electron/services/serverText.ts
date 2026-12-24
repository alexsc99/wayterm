import { Prompt } from 'ssh2';
import { LoginQuestion } from '../../src/types';

export const MAX_TEXT_LENGTH = 2000;
/** A server can send much more, and cleaning it would block the app. */
const MAX_RAW_LENGTH = 20_000;
const MAX_LABEL_LENGTH = 100;

/** Colours and other commands for a terminal. */
// eslint-disable-next-line no-control-regex
const ESCAPE_SEQUENCE = /\x1b\[[0-?]*[ -/]*[@-~]/g;

/** Text of a server without characters that control the display or turn the writing direction. */
export const plain = (text: string): string => text
  .slice(0, MAX_RAW_LENGTH)
  .replace(ESCAPE_SEQUENCE, '')
  .replace(/\r\n?/g, '\n')
  .replace(/(?![\n\t])[\p{Cc}\p{Cf}]/gu, '')
  .trim()
  .slice(0, MAX_TEXT_LENGTH);

/** A request of the server for the dialog: the last line of a prompt is its label, everything else goes into the text. */
export function describeQuestion(texts: string[], prompts: Prompt[]): LoginQuestion {
  const told = texts.map(plain);
  const labels = prompts.map(({ prompt, echo }) => {
    const lines = plain(prompt).split('\n');
    const label = lines.at(-1)!.replace(/\s*:$/, '');
    const isShort = label.length <= MAX_LABEL_LENGTH;
    told.push(plain(lines.slice(0, isShort ? -1 : undefined).join('\n')));
    return { label: isShort ? label : `${label.slice(0, MAX_LABEL_LENGTH - 1)}…`, echo: echo === true };
  });
  return { serverText: plain(told.filter(Boolean).join('\n')), prompts: labels };
}
