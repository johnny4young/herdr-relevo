// Git for the panels in a folder an agent can write to, where its `.git`, config and hooks are the agent's too. Git runs
// in macOS's sandbox: it can start only git's own programs, write only where it is told, and reach no network.
// A mod can't import from another mod's folder: Spaces and Files link to this file, and the installer copies it there.
export const SANDBOX = "/usr/bin/sandbox-exec";
// No attributes either (the empty tree's): the filters and diff drivers they name couldn't start, and a required one
// would fail the read.
export const NO_ATTRS = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
export const QUIET = ["--no-optional-locks", `--attr-source=${NO_ATTRS}`, "-c", "core.fsmonitor=false",
  "-c", "diff.autoRefreshIndex=false", "-c", "core.hooksPath=/dev/null", "-c", "log.showSignature=false"];
// git's binary and its programs' folder, by the real paths the sandbox matches.
export const FIND = `[ -x ${SANDBOX} ] || { echo "Relevo runs git only in macOS's sandbox-exec, which this machine doesn't have" >&2; exit 97; }
e=$(git --exec-path) && cd -P "$e" && e=$PWD && cd -P ../../bin && [ -x git ] && printf '%s\\n%s\\n' "$PWD/git" "$e" && exit
echo "Relevo could not find git's own programs to allow in its sandbox" >&2; exit 97`;
// A script's `git` runs sandboxed. `writable` lets it change a path that isn't a link, by the real path the sandbox
// matches, and turns off the config's hooks: one that can't start would stop the change. Its names start with _relevo_
// so that the script's own variables stay the script's.
export const PRELUDE = `_relevo_P=$1 _relevo_G=$2 _relevo_n=$3 _relevo_h=; shift 3
writable() { [ -n "$_relevo_h" ] || { _relevo_h=1; for _relevo_k in $(git config --name-only --get-regexp '^hook\\..*\\.(command|event)$'); do
  _relevo_k=\${_relevo_k#hook.}; case $_relevo_k in *"'"*) echo "Relevo can't turn off the hook $_relevo_k" >&2; exit 97;; esac
  export GIT_CONFIG_PARAMETERS="\${GIT_CONFIG_PARAMETERS:+$GIT_CONFIG_PARAMETERS }'hook.\${_relevo_k%.*}.enabled'='false'"; done; }
  for _relevo_p; do
  _relevo_d=$_relevo_p _relevo_b=; [ -d "$_relevo_d" ] || { _relevo_b=/\${_relevo_d##*/}; _relevo_d=\${_relevo_d%/*}; }; _relevo_o=$PWD
  case $_relevo_p in /*) [ ! -L "$_relevo_p" ] && cd -P "\${_relevo_d:-/}" 2>/dev/null && _relevo_d=$PWD && cd "$_relevo_o";; *) false;; esac &&
    case $_relevo_d$_relevo_b in *[\\"\\\\]*) false;; esac || { echo "Relevo can't let git change $_relevo_p" >&2; exit 97; }
  _relevo_P="$_relevo_P(allow file-write* (subpath \\"$_relevo_d$_relevo_b\\"))"
done; }
git() { ${SANDBOX} -p "$_relevo_P" "$_relevo_G" ${QUIET.join(" ")} "$@"; }
while [ "$_relevo_n" -gt 0 ]; do writable "$1"; shift; _relevo_n=$((_relevo_n - 1)); done
`;

const quoted = (path) => {
  if (!/^\//.test(path) || /["\\\n]/.test(path)) throw Error(`Relevo can't give git's sandbox the path ${JSON.stringify(path)}`);
  return `"${path}"`;
};
const profile = ({ git, programs }) => `(version 1)(allow default)(deny network*)(deny process-exec*)`
  + `(allow process-exec* (literal ${quoted(git)}) (subpath ${quoted(programs)}))(deny file-write*)(allow file-write* (literal "/dev/null"))`;
const refused = (why) => ({ code: 97, stdout: "", stderr: why });

// `exec` as the mod has it. The result runs ["git", ...args] or ["sh", "-c", script, name, ...args] like exec, with
// `writes` the paths git may change. Without the sandbox nothing runs: the result says why.
export function sandbox(exec) {
  const found = new Map();
  const paths = (on) => {
    const key = on ?? "";
    if (!found.has(key)) found.set(key, exec("sh", ["-c", FIND], { on }).then((r) => {
      const [git, programs] = String(r.stdout ?? "").split("\n");
      if (r.code !== 0 || !git || !programs) throw Error(String(r.stderr ?? "").trim().split("\n").pop() || "Relevo could not find git");
      return { git, programs };
    }).catch((e) => { found.delete(key); throw e; }));
    return found.get(key);
  };
  return async ([cmd, ...args], { writes = [], ...options } = {}) => {
    let p, rules;
    try { p = await paths(options.on); rules = profile(p); } catch (e) { return refused(String(e?.message ?? e)); }
    const [script, rest] = cmd === "git" ? ['git "$@"', args] : [args[1], args.slice(3)];
    const run = cmd === "git" && !writes.length ? exec(SANDBOX, ["-p", rules, p.git, ...QUIET, ...args], options)
      : exec("sh", ["-c", PRELUDE + script, "sh", rules, p.git, String(writes.length), ...writes, ...rest], options);
    const r = await run;
    const said = r.code !== 0 && String(r.stderr ?? "").split("\n").find((l) => l.startsWith("sandbox-exec: "));
    return said ? refused(`Relevo could not start git in its sandbox (${said.slice(14)})`) : r;
  };
}

// Why git didn't run, in one line; null when it did.
export const refusal = (r) => (r?.code === 97 ? String(r.stderr ?? "").trim().split("\n").pop() : null);
