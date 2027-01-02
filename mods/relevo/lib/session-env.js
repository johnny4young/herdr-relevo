// What a Claude session hands the processes it starts. A Herdr core started from inside one passes them on to every
// terminal: an agent would take that session's account folder, and a child-session marker turns its transcript off.
// Skipping the account prompt is each launch's own choice.
export const PARENT_SESSION = ["CLAUDECODE", "CLAUDE_PID", "CLAUDE_CONFIG_DIR", "CLAUDE_EFFORT", "CLAUDE_PLUGIN_DATA",
  "CLAUDE_JOB_DIR", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_EXECPATH", "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG"];

// Picks the login shell: zsh on macOS; elsewhere $SHELL when it is zsh or bash, else zsh or bash. Not sh, which stays in
// front of what it runs: a timeout would miss the CLI, and the terminal would show sh as its agent. Kept on one line,
// because a terminal's command with a control character can't be run again.
export const SHELL_DISPATCH = 'relevo_script=$1; shift; relevo_shell=zsh; '
  + '[ -e /System/Library/CoreServices/SystemVersion.plist ] || case "${SHELL:-}" in /*/zsh|/*/bash) [ -f "$SHELL" ] && [ -x "$SHELL" ] && relevo_shell=$SHELL ;; esac; '
  + 'command -v "$relevo_shell" >/dev/null 2>&1 || relevo_shell=bash; '
  + 'command -v "$relevo_shell" >/dev/null 2>&1 || { echo "Relevo needs zsh or bash to run this." >&2; exit 127; }; '
  + 'exec "$relevo_shell" -ilc "$relevo_script" "${relevo_shell##*/}" "$@"';

// The person's login shell runs `script`, without those; their own shell files can still set any of them.
export const shellArgv = (script, ...args) => ["/usr/bin/env", ...PARENT_SESSION.flatMap((name) => ["-u", name]),
  "/bin/sh", "-c", SHELL_DISPATCH, "sh", script, ...args];

// Where a shellArgv launch keeps its script, or -1 for any other command. Its arguments come right after.
function scriptAt(launch) {
  const at = launch.indexOf(SHELL_DISPATCH);
  return at > 1 && launch[at - 1] === "-c" && launch[at - 2] === "/bin/sh" ? at + 2 : -1;
}
export const shellScript = (launch) => launch[scriptAt(launch)] ?? null;
export const shellArgs = (launch) => (scriptAt(launch) < 0 ? [] : launch.slice(scriptAt(launch) + 1));

const SHELL_STDERR_NOISE = /^-?bash: (?:cannot set terminal process group\b.*|no job control in this shell)$/;

// Without what an interactive bash prints when it has no terminal, which would pass for the command's own error.
export const cleanShellStderr = (stderr) => String(stderr ?? "")
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter((line) => line && !SHELL_STDERR_NOISE.test(line))
  .join("\n");

// Says which process the launcher is, on a line of its own, so runtime/codex-rpc.mjs can tell the server from what the
// shell files started.
const SERVER_MARK = `/bin/sh -c 'printf "\\nrelevo-server=%s\\n" "$PPID"'`;

// A shellArgv launch of `codex app-server`, run from / without the shell files' cd hooks, leaving their own jobs running.
// The last part keeps the login shell from turning into the server, which would make its own jobs look like the server's.
export function wrapServerLaunch(launch) {
  const at = scriptAt(launch);
  return launch.map((word, i) => (i !== at ? word
    : `if [ -n "\${ZSH_VERSION:-}" ]; then builtin setopt no_hup && builtin cd -q /; else builtin shopt -u huponexit; builtin cd /; fi && ( ${SERVER_MARK}; ${word} ); ( exit $? )`));
}

// Shell text as words, separators and the blanks between them; quotes, substitutions and redirections stay whole.
const SHELL_WORDS = /(?:\\\n|\s)+|&&|\|\||[;|]|(?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|\$\((?:[^()]|\([^()]*\))*\)|`[^`]*`|\$\{[^{}]*\}|[<>]&|&>|[^\s"'\\;|&`])+|./g;
const BLANK = /^(?:\\\n|\s)+$/;
// A line end separates commands, unless a backslash continues the line.
const separates = (token) => /^(&&|\|\||[;|&])$/.test(token) || (BLANK.test(token) && token.replace(/\\\n/g, "").includes("\n"));
// Everything that may stand before the CLI in its command.
const BEFORE_CLI = new RegExp(`^(?:(?:${[
  "\\w+\\+?=\\S*", "command", "exec", "nohup", "noglob", "nocorrect", "time", "env(?: -i| -u \\w+)*", "nice(?: -n -?\\d+)?",
  "caffeinate(?: -[dimsu]+)*", "npx(?: -y| --yes)*", "bunx", "mise exec --", "op run --",
].join("|")}) )*$`);
// No other `codex-…` name: a wrapper's -p can pick the account.
const isCodex = (word) => !/^\w+\+?=/.test(word) && /^codex(@[\w.-]+)?$/.test(word.split("/").pop());

// `codex app-server` takes no --profile (-p), so a launch of it goes without the launcher's and doesn't see what it sets.
// A reviewer keeps it: the profile can't trust the checkout, since a -c override outranks it.
export function withoutProfile(launch) {
  const at = scriptAt(launch);
  if (at < 0) return launch;
  const words = launch[at].match(SHELL_WORDS) ?? [];
  const out = [];
  let cli = false, before = "";
  for (let i = 0; i < words.length; i++) {
    const word = words[i].replace(/["'\\]/g, "");
    if (cli && /^(-p|--profile)$/.test(word)) {
      // Dropped only with its value right after it: taking anything else would change what runs.
      const gap = words[i + 1] ?? "", value = words[i + 2] ?? "";
      if (!BLANK.test(gap) || separates(gap) || !/^(?!\d*[<>])[^-;|&#)]/.test(value)) return launch;
      i += 2;
    } else if (!cli || !/^(-p|--profile=)/.test(word)) out.push(words[i]);
    // Only a CLI in command position: another command's -p, or one before the CLI, stays and the check fails on it.
    if (separates(words[i])) [cli, before] = [false, ""];
    else if (!cli && !BLANK.test(words[i])) {
      cli = isCodex(word) && BEFORE_CLI.test(before);
      before += `${word.replace(/\s/g, "_")} `;
    }
  }
  return launch.map((word, i) => (i === at ? out.join("") : word));
}
