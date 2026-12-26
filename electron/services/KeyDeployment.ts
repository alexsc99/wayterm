import crypto from 'crypto';
import { utils } from 'ssh2';
import type { SSHHost } from '../../src/types';
import type { HostCommandResult } from '../../src/types/hostCommand';
import { withServerText } from '../../src/utils/credentials';
import { quoteSh, type RemoteCommands } from './RemoteCommands';
import { plain } from './serverText';

/** Those that Wayterm can log in with. */
const KEY_TYPES = ['ssh-ed25519', 'ssh-rsa', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521'];

interface PublicKey {
  type: string;
  /** Base64, without anything that a shell or a pattern would treat specially. */
  body: string;
  /** For `authorized_keys`. */
  line: string;
}

export function parsePublicKey(text: string): PublicKey {
  const [, type, body, comment = ''] = /^(\S+)[ \t]+(\S+)(?:[ \t]+(.*))?$/.exec(text.trim()) ?? [];
  if (!type) {
    throw new Error('Das ist kein öffentlicher Schlüssel. Er steht in einer einzigen Zeile, die zum Beispiel mit „ssh-ed25519“ anfängt.');
  }
  if (!KEY_TYPES.includes(type)) throw new Error('Diese Art von Schlüssel unterstützt Wayterm nicht. Nimm einen vom Typ Ed25519, RSA oder ECDSA.');
  const parsed = utils.parseKey(`${type} ${body}`);
  // Written out again it has to be the same: ssh2 ignores what follows the key, and a curve that does not fit the type.
  if (parsed instanceof Error || parsed.getPublicSSH().toString('base64') !== body) {
    throw new Error('Der öffentliche Schlüssel ist beschädigt. Erzeuge die Datei mit der Endung „.pub“ neu.');
  }
  return { type, body, line: [type, body, comment.replace(/\p{Cc}+/gu, ' ').trim()].filter(Boolean).join(' ') };
}

/**
 * Says how it went in a line that begins with `mark`, because the startup files of the shell may print something as
 * well. It is a function, so that nothing happens before the server has all of it.
 */
export const deployScript = ({ type, body, line }: PublicKey, mark: string): string => `
type=${quoteSh(type)}
body=${quoteSh(body)}
line=${quoteSh(line)}
answer() { printf '\\n%s %s\\n' ${quoteSh(mark)} "$*"; }

# A key may have options in front of it. Their values are left out, because they can contain blanks and other keys.
holds_key() {
  grep "$body" "$file" 2>/dev/null | sed -e '/^[ \t]*#/d' -e 's/\\\\"//g' -e 's/"[^"]*"//g' | (
    while read -r first second third rest; do
      if [ "$first $second" = "$type $body" ] || [ "$second $third" = "$type $body" ]; then exit 3; fi
    done
    exit 0
  )
  [ $? -eq 3 ]
}

# Somebody may have forgotten the line break at the end of the file.
append_key() {
  if [ -s "$file" ] && [ -n "$(tail -c 1 "$file")" ]; then printf '\\n%s\\n' "$line"; else printf '%s\\n' "$line"; fi >> "$file"
}

main() {
  LC_ALL=C
  export LC_ALL
  PATH=$PATH:/usr/sbin:/sbin
  # For new files only, those that exist keep their mode.
  umask 077
  if [ -z "$HOME" ] || ! cd "$HOME" 2>/dev/null; then answer home; return; fi
  folder=.ssh
  # There root has a place of its own, as in ssh-copy-id.
  if [ -f /etc/openwrt_release ] && [ "$(id -u)" = 0 ]; then folder=/etc/dropbear; fi
  file=$folder/authorized_keys
  if [ ! -d "$folder" ]; then
    reason=$(mkdir "$folder" 2>&1) || { answer write "$reason"; return; }
  fi
  if [ -e "$file" ] && [ ! -r "$file" ]; then answer read; return; fi
  result=present
  if ! holds_key; then
    reason=$(append_key 2>&1) || { answer write "$reason"; return; }
    result=added
  fi
  # SELinux keeps sshd away from files without the right mark.
  if command -v restorecon >/dev/null 2>&1; then restorecon -F "$folder" "$file" >/dev/null 2>&1; fi
  if holds_key; then answer "$result"; else answer lost; fi
}
main`;

const WRITE_PROBLEMS: readonly [RegExp, string][] = [
  [/read-only file system/i, 'Der Server kann dort nichts speichern, das Dateisystem ist schreibgeschützt.'],
  [/no space left|quota exceeded/i, 'Auf dem Server ist kein Speicherplatz mehr frei. Schaffe dort Platz und versuche es noch einmal.'],
  [/permission denied|not permitted/i, 'Du darfst ~/.ssh/authorized_keys auf dem Server nicht ändern. Prüfe dort, wem der Ordner und die Datei gehören.'],
];

function describeFailure(answer: string, reason: string): Error {
  switch (answer) {
    case 'home':
      return new Error('Dein Home-Verzeichnis gibt es auf dem Server nicht. Lege es an und versuche es noch einmal.');
    case 'read':
      return new Error('Du darfst ~/.ssh/authorized_keys auf dem Server nicht lesen. Prüfe dort, wem die Datei gehört.');
    case 'write': {
      const [, message] = WRITE_PROBLEMS.find(([pattern]) => pattern.test(reason)) ?? [];
      return new Error(withServerText(message ?? 'Der Schlüssel lässt sich auf dem Server nicht eintragen.', plain(reason)));
    }
    default:
      return new Error('Der Schlüssel steht nach dem Eintragen nicht in der Datei. Sieh dir ~/.ssh/authorized_keys auf dem Server an.');
  }
}

/** The script has not said anything. */
function describeSilence({ code, isTimedOut, stdout, stderr }: HostCommandResult): Error {
  if (isTimedOut) {
    return new Error('Der Server hat zu lange nicht geantwortet. Versuche es noch einmal. Falls der Schlüssel schon eingetragen ist, kommt er nicht doppelt hinein.');
  }
  const message = code === 127
    ? 'Auf dem Server fehlt das Programm „sh“.'
    : 'Der Server hat den Befehl zum Eintragen nicht ausgeführt.';
  return new Error(withServerText(`${message} Kopiere den Schlüssel und trage ihn dort von Hand ein.`, plain(stderr.trim() || stdout)));
}

/** Adds a public key to `~/.ssh/authorized_keys` of the account, like ssh-copy-id. `present`: it was there already. */
export async function deployKey(
  commands: Pick<RemoteCommands, 'runScript'>, host: SSHHost, publicKey: string, loginSignal?: AbortSignal
): Promise<'added' | 'present'> {
  const key = parsePublicKey(publicKey);
  const mark = `wayterm-${crypto.randomBytes(8).toString('hex')}`;
  const result = await commands.runScript(host, deployScript(key, mark), { loginSignal });
  const [, answer, reason] = new RegExp(`^${mark} (\\w+) ?(.*)$`, 'm').exec(result.stdout) ?? [];
  if (!answer) throw describeSilence(result);
  if (answer === 'added' || answer === 'present') return answer;
  throw describeFailure(answer, reason);
}
