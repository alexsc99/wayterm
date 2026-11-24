import fs from 'fs';
import path from 'path';

/**
 * Shell integration: prompt/command marks (OSC 133 A/C/D) and the working directory (OSC 7).
 *
 * zsh uses a wrapper ZDOTDIR whose dotfiles source the user's own files first; bash gets an rcfile
 * that emulates login startup; fish sources the hooks via --init-command. The same files serve local
 * sessions (persistent directory in userData) and remote opt-in sessions (temporary directory created
 * by a bootstrap script and removed once the shell has started).
 *
 * Environment used by the files:
 *   WAYTERM_SI_DIR        directory holding these files
 *   WAYTERM_USER_ZDOTDIR  the user's real ZDOTDIR (zsh)
 *   WAYTERM_SI_TMP        temporary directory to delete after startup (remote only)
 *   WAYTERM_CWD           directory to change into after startup (remote only)
 */

const FINISH_STARTUP = `if [ -n "$WAYTERM_CWD" ]; then cd -- "$WAYTERM_CWD" 2>/dev/null; fi
if [ -n "$WAYTERM_SI_TMP" ]; then rm -rf -- "$WAYTERM_SI_TMP"; fi
unset WAYTERM_CWD WAYTERM_SI_TMP`;

const ZSH_HOOKS = `if [[ -o interactive && -z $WAYTERM_SI_LOADED ]]; then
  typeset -g WAYTERM_SI_LOADED=1 __wayterm_running=
  __wayterm_precmd() {
    local s=$?
    if [[ -n $__wayterm_running ]]; then
      printf '\\033]133;D;%s\\007' "$s"
      __wayterm_running=
    fi
    local p=\${PWD//\\%/%25}
    p=\${p// /%20}
    printf '\\033]7;file://%s%s\\007' "$HOST" "$p"
    printf '\\033]133;A\\007'
    return $s
  }
  __wayterm_preexec() {
    __wayterm_running=1
    printf '\\033]133;C\\007'
  }
  precmd_functions=(__wayterm_precmd \${precmd_functions[@]})
  preexec_functions+=(__wayterm_preexec)
fi
`;

/** Runs a user dotfile with ZDOTDIR pointing at the user's directory; keeps changes the file makes to ZDOTDIR. */
const sourceUserZshFile = (name: string) => `if [[ -f "$WAYTERM_USER_ZDOTDIR/${name}" ]]; then
  ZDOTDIR=$WAYTERM_USER_ZDOTDIR
  . "$WAYTERM_USER_ZDOTDIR/${name}"
  WAYTERM_USER_ZDOTDIR=$ZDOTDIR
fi
ZDOTDIR=$WAYTERM_SI_DIR
`;

const ZSH_FILES: Record<string, string> = {
  '.zshenv': sourceUserZshFile('.zshenv'),
  '.zprofile': sourceUserZshFile('.zprofile'),
  // /etc/zshrc derives HISTFILE from ZDOTDIR while it still points here.
  '.zshrc': `if [[ $HISTFILE == "$WAYTERM_SI_DIR/.zsh_history" ]]; then HISTFILE=$WAYTERM_USER_ZDOTDIR/.zsh_history; fi
${sourceUserZshFile('.zshrc')}. "$WAYTERM_SI_DIR/hooks.zsh"
`,
  '.zlogin': `${sourceUserZshFile('.zlogin')}ZDOTDIR=$WAYTERM_USER_ZDOTDIR
unset WAYTERM_USER_ZDOTDIR WAYTERM_SI_DIR
${FINISH_STARTUP}
`,
  'hooks.zsh': ZSH_HOOKS,
};

/** Bash < 4.4 (macOS /bin/bash 3.2) has no PS0: a DEBUG trap marks the command start instead. */
const BASH_RC = `[ -r /etc/profile ] && . /etc/profile
if [ -r ~/.bash_profile ]; then . ~/.bash_profile
elif [ -r ~/.bash_login ]; then . ~/.bash_login
elif [ -r ~/.profile ]; then . ~/.profile
fi
if [[ $- == *i* && -z $WAYTERM_SI_LOADED ]]; then
  WAYTERM_SI_LOADED=1
  __wayterm_ready=
  # D is sent before every prompt; the terminal ignores it unless a C followed the previous A.
  __wayterm_precmd() {
    local s=$?
    printf '\\033]133;D;%s\\007' "$s"
    local p=\${PWD//\\%/%25}
    p=\${p// /%20}
    printf '\\033]7;file://%s%s\\007' "$HOSTNAME" "$p"
    printf '\\033]133;A\\007'
    return $s
  }
  if (( BASH_VERSINFO[0] > 4 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 4) )); then
    PS0='$(printf "\\033]133;C\\007")'"\${PS0}"
  else
    __wayterm_after_prompt() { local s=$?; __wayterm_ready=1; return $s; }
    __wayterm_preexec() {
      [[ -n $COMP_LINE || -z $__wayterm_ready ]] && return
      [[ $BASH_COMMAND == __wayterm_* ]] && return
      __wayterm_ready=
      printf '\\033]133;C\\007'
    }
    [[ -z $(trap -p DEBUG) ]] && trap '__wayterm_preexec' DEBUG
  fi
  if [[ $(declare -p PROMPT_COMMAND 2>/dev/null) == "declare -a"* ]]; then
    PROMPT_COMMAND=(__wayterm_precmd "\${PROMPT_COMMAND[@]}")
  else
    PROMPT_COMMAND="__wayterm_precmd\${PROMPT_COMMAND:+;$PROMPT_COMMAND}"
  fi
  if declare -F __wayterm_after_prompt >/dev/null; then
    PROMPT_COMMAND="$PROMPT_COMMAND;__wayterm_after_prompt"
  fi
fi
${FINISH_STARTUP}
`;

const FISH_HOOKS = `if status is-interactive; and not set -q WAYTERM_SI_LOADED
  set -g WAYTERM_SI_LOADED 1
  function __wayterm_prompt --on-event fish_prompt
    printf '\\e]7;file://%s%s\\a' (hostname) (string replace -a ' ' '%20' -- (string replace -a '%' '%25' -- $PWD))
    printf '\\e]133;A\\a'
  end
  function __wayterm_preexec --on-event fish_preexec
    printf '\\e]133;C\\a'
  end
  function __wayterm_postexec --on-event fish_postexec
    printf '\\e]133;D;%s\\a' $status
  end
end
`;

export type IntegratedShell = 'zsh' | 'bash' | 'fish';

export function detectShell(shellPath: string): IntegratedShell | null {
  const name = path.basename(shellPath);
  return name === 'zsh' || name === 'bash' || name === 'fish' ? name : null;
}

function writeIfChanged(file: string, content: string): void {
  try {
    if (fs.readFileSync(file, 'utf8') === content) return;
  } catch {
    // Missing: write below.
  }
  fs.writeFileSync(file, content, { mode: 0o644 });
}

export interface ShellLaunch {
  args: string[];
  env: Record<string, string>;
}

/** Writes the integration files below `baseDir` and returns spawn arguments/environment for `shellPath`, or null if unsupported. */
export function prepareLocalShell(
  shellPath: string,
  baseDir: string,
  env: NodeJS.ProcessEnv
): ShellLaunch | null {
  const shell = detectShell(shellPath);
  if (!shell) return null;
  const dir = path.join(baseDir, shell);
  fs.mkdirSync(dir, { recursive: true });
  if (shell === 'zsh') {
    for (const [name, content] of Object.entries(ZSH_FILES)) writeIfChanged(path.join(dir, name), content);
    return {
      args: ['--login'],
      env: { ZDOTDIR: dir, WAYTERM_SI_DIR: dir, WAYTERM_USER_ZDOTDIR: env.ZDOTDIR || env.HOME || '' },
    };
  }
  if (shell === 'bash') {
    const rc = path.join(dir, 'bashrc');
    writeIfChanged(rc, BASH_RC);
    return { args: ['--rcfile', rc, '-i'], env: {} };
  }
  const hooks = path.join(dir, 'hooks.fish');
  writeIfChanged(hooks, FISH_HOOKS);
  return { args: ['--login', '--init-command', `source ${quoteSh(hooks)}`], env: {} };
}

const quoteSh = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

const heredoc = (file: string, content: string) => `cat > "$d/${file}" <<'WAYTERM_EOF'\n${content}WAYTERM_EOF\n`;

/**
 * Command for an SSH exec channel (with pty) that starts the user's login shell with the integration.
 * The POSIX script travels base64-encoded inside single quotes, which every common login shell
 * (sh, bash, zsh, fish, tcsh) passes through literally. Shells other than zsh/bash, a missing
 * base64 or mktemp fall back to a plain login shell.
 */
export function remoteBootstrapCommand(cwd?: string): string {
  const script = `umask 077
${cwd ? `WAYTERM_CWD=${quoteSh(cwd)}; export WAYTERM_CWD` : ''}
s=\${SHELL:-/bin/sh}
d=$(mktemp -d "\${TMPDIR:-/tmp}/wayterm.XXXXXX" 2>/dev/null) || d=
case "$d:\${s##*/}" in
  ?*:zsh)
${Object.entries(ZSH_FILES).map(([name, content]) => heredoc(name, content)).join('')}    WAYTERM_USER_ZDOTDIR=\${ZDOTDIR:-$HOME} WAYTERM_SI_DIR=$d WAYTERM_SI_TMP=$d ZDOTDIR=$d
    export WAYTERM_USER_ZDOTDIR WAYTERM_SI_DIR WAYTERM_SI_TMP ZDOTDIR
    exec "$s" -l ;;
  ?*:bash)
${heredoc('bashrc', BASH_RC)}    WAYTERM_SI_TMP=$d; export WAYTERM_SI_TMP
    exec "$s" --rcfile "$d/bashrc" -i ;;
esac
[ -n "$d" ] && rm -rf -- "$d"
[ -n "$WAYTERM_CWD" ] && cd -- "$WAYTERM_CWD" 2>/dev/null
unset WAYTERM_CWD
exec "$s" -l
`;
  const encoded = Buffer.from(script, 'utf8').toString('base64');
  return `sh -c 'B=${encoded}; S=$(echo "$B" | base64 -d 2>/dev/null || echo "$B" | base64 -D 2>/dev/null); if [ -n "$S" ]; then eval "$S"; fi; exec "\${SHELL:-/bin/sh}" -l'`;
}
