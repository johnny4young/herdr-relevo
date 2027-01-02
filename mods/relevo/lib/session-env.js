// What a Claude session hands the processes it starts. A Herdr core started from inside one passes them on to every
// terminal: an agent would take that session's account folder, and a child-session marker turns its transcript off.
// Skipping the account prompt is each launch's own choice.
export const PARENT_SESSION = ["CLAUDECODE", "CLAUDE_PID", "CLAUDE_CONFIG_DIR", "CLAUDE_EFFORT", "CLAUDE_PLUGIN_DATA",
  "CLAUDE_JOB_DIR", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_EXECPATH", "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG"];

// Single-line POSIX sh trampoline (no control chars, so terminal Restart stays typable). macOS prefers zsh; Linux
// honors an executable zsh/bash $SHELL, then falls back zsh -> bash -> /bin/sh.
export const SHELL_DISPATCH =
  's=$1; shift; sh_bin=""; '
  + 'if [ -e /System/Library/CoreServices/SystemVersion.plist ] && command -v zsh >/dev/null 2>&1; then sh_bin=zsh; '
  + 'else case "${SHELL:-}" in /*) case "${SHELL##*/}" in zsh|bash) [ -f "$SHELL" ] && [ -x "$SHELL" ] && sh_bin=$SHELL ;; esac ;; esac; '
  + 'if [ -z "$sh_bin" ]; then if command -v zsh >/dev/null 2>&1; then sh_bin=zsh; elif command -v bash >/dev/null 2>&1; then sh_bin=bash; else sh_bin=/bin/sh; fi; fi; fi; '
  + 'case "${sh_bin##*/}" in zsh|bash) exec "$sh_bin" -ilc "$s" "${sh_bin##*/}" "$@" ;; *) exec "$sh_bin" -lc "$s" "${sh_bin##*/}" "$@" ;; esac';

// The person's login shell runs `script`, without those; their own shell files can still set any of them.
export const shellArgv = (script, ...args) => [
  "/usr/bin/env",
  ...PARENT_SESSION.flatMap((name) => ["-u", name]),
  "/bin/sh", "-c", SHELL_DISPATCH, "sh", script, ...args,
];

function shellLayout(launch) {
  if (!Array.isArray(launch)) return null;
  for (let i = 2; i + 2 < launch.length; i++) {
    if (
      /(?:^|\/)sh$/.test(String(launch[i - 2]))
      && launch[i - 1] === "-c"
      && launch[i] === SHELL_DISPATCH
      && launch[i + 1] === "sh"
    ) {
      return { script: i + 2, args: i + 3 };
    }
  }
  for (let ilc = 1; ilc + 1 < launch.length; ilc++) {
    if (launch[ilc] === "-ilc" && /(?:^|\/)(?:zsh|bash)$/.test(String(launch[ilc - 1]))) {
      return { script: ilc + 1, args: ilc + 3 };
    }
  }
  return null;
}

export const shellScript = (launch) => {
  const layout = shellLayout(launch);
  return layout ? launch[layout.script] : null;
};

export const shellArgs = (launch) => {
  const layout = shellLayout(launch);
  return layout ? launch.slice(layout.args) : [];
};

const SHELL_STDERR_NOISE = /^-?bash: (?:cannot set terminal process group\b.*|no job control in this shell)$/;

// Drops non-TTY `bash -ilc` job-control warnings so silent failures keep their fallback message.
export const cleanShellStderr = (stderr) => String(stderr ?? "")
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter((line) => line && !SHELL_STDERR_NOISE.test(line))
  .join("\n");

// Says which process the launcher is, on a line of its own, so runtime/codex-rpc.mjs can tell the server from what the
// shell files started.
const SERVER_MARK = `/bin/sh -c 'printf "\\nrelevo-server=%s\\n" "$PPID"'`;

// A shellArgv launch of `codex app-server`, run from /: the shell files can change folder (without their cd hooks).
// The last part keeps the login shell from turning into the server, which would make its own jobs look like the server's.
export function wrapServerLaunch(launch) {
  const layout = shellLayout(launch);
  if (!layout) return launch;
  return launch.map((word, i) => (i !== layout.script ? word
    : `if [ -n "\${ZSH_VERSION:-}" ]; then builtin setopt no_hup && builtin cd -q /; elif [ -n "\${BASH_VERSION:-}" ]; then builtin shopt -u huponexit 2>/dev/null || true; builtin cd /; else command cd /; fi && ( ${SERVER_MARK}; ${word} ); ( exit $? )`));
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
  const layout = shellLayout(launch);
  if (!layout) return launch;
  const at = layout.script;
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
