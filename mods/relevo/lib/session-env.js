// What a Claude session hands the processes it starts. A Herdr core started from inside one passes them on to every
// terminal: an agent would take that session's account folder, and a child-session marker turns its transcript off.
export const PARENT_SESSION = ["CLAUDECODE", "CLAUDE_PID", "CLAUDE_CONFIG_DIR", "CLAUDE_EFFORT", "CLAUDE_PLUGIN_DATA",
  "CLAUDE_JOB_DIR", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_EXECPATH", "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN"];

// The person's login shell runs `script`, without those; their own shell files can still set any of them.
export const shellArgv = (script, ...args) => ["/usr/bin/env", ...PARENT_SESSION.flatMap((name) => ["-u", name]),
  "zsh", "-ilc", script, ...(args.length ? ["zsh", ...args] : [])];

// Says which process the launcher is, on a line of its own, so runtime/codex-rpc.mjs can tell the server from what the
// shell files started.
const SERVER_MARK = `/bin/sh -c 'printf "\\nrelevo-server=%s\\n" "$PPID"'`;

// A shellArgv launch of `codex app-server`, run from /: the shell files can change folder (-q: without their cd hooks).
// The last part keeps zsh from turning into the server, which would make the shell files' own jobs look like its.
export function wrapServerLaunch(launch) {
  const at = launch.indexOf("-ilc") + 1;
  return launch.map((word, i) => (i !== at ? word : `builtin setopt no_hup && builtin cd -q / && ( ${SERVER_MARK}; ${word} ); ( exit $? )`));
}

// Shell text as words, separators and the spaces between them; quotes and substitutions stay whole.
const SHELL_WORDS = /\s+|&&|\|\||[;|]|(?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|\$\((?:[^()]|\([^()]*\))*\)|`[^`]*`|\$\{[^{}]*\}|&(?!&)|[^\s"'\\;|&`])+|./g;
const SEPARATOR = /^(&&|\|\||[;|])$/;
const isCodex = (word) => /^codex([-@][\w.-]+)?$/.test(word.split("/").pop());

// `codex app-server` takes no --profile (-p), so a launch of it goes without the launcher's and doesn't see what it sets.
// A reviewer keeps it: the profile can't trust the checkout, since a -c override outranks it.
export function withoutProfile(launch) {
  const at = launch.indexOf("-ilc") + 1;
  const words = launch[at].match(SHELL_WORDS) ?? [];
  const out = [];
  let cli = false;
  for (let i = 0; i < words.length; i++) {
    const word = words[i].replace(/["'\\]/g, "");
    if (cli && /^(-p|--profile)$/.test(word)) i += 2;
    else if (!cli || !/^(-p|--profile=)/.test(word)) out.push(words[i]);
    // Only the CLI's own command: a `mkdir -p` after `cd ~/codex &&` keeps its flag.
    cli = !SEPARATOR.test(words[i]) && (cli || isCodex(word));
  }
  return launch.map((word, i) => (i === at ? out.join("") : word));
}
