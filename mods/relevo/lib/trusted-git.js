// Git for the panels in a folder an agent can write to, where its `.git`, config and hooks are the agent's too. Git runs
// in macOS's sandbox: it can start only git's own programs, write only where it is told, and reach no network.
// A mod can't import from another mod's folder: Spaces and Files link to this file, and the installer copies it there.
export const SANDBOX = "/usr/bin/sandbox-exec";
// No attributes either: they come from the empty tree of the repository's object format. The filters and diff drivers
// they name couldn't start, and a required one would fail the read.
export const NO_ATTRS = { sha1: "4b825dc642cb6eb9a060e54bf8d69288fbee4904", sha256: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321" };
export const QUIET = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false",
  "-c", "core.hooksPath=/dev/null", "-c", "log.showSignature=false"];
// What sandbox() asks git itself: the folder's object format, and the config's hooks before a change.
export const FORMAT = ["rev-parse", "--show-object-format"];
export const HOOKS = ["config", "--name-only", "-z", "--get-regexp", "^hook\\..*\\.(command|event)$"];
// What HOOKS lists in `dir`, read outside the sandbox: { out }, or { error } when it can't be told, so nothing runs
// with a hook still on. In the C locale, where a name that isn't UTF-8 matches too.
export async function configHooks(exec, dir) {
  const r = await exec("env", ["LC_ALL=C", "git", ...QUIET, "-C", dir, ...HOOKS]);
  const out = String(r.stdout ?? ""), said = String(r.stderr ?? "").trim();
  if (r.code !== 0 && (r.code !== 1 || out || said)) return { error: said.split("\n")[0] || "Relevo could not read git's hook config" };
  return out.includes("\uFFFD") ? { error: "A hook name in this repository's config isn't UTF-8 text" } : { out };
}
// Transports Relevo's remotes use. A per-protocol setting beats protocol.allow, so each other one is named: ext::
// and fd:: can start a program. Submodules stay off because their config isn't the base repository's.
export const PROTOCOLS = [["allow", "never"], ["https.allow", "always"], ["ssh.allow", "always"], ["file.allow", "always"],
  ["ext.allow", "never"], ["fd.allow", "never"], ["git.allow", "never"], ["http.allow", "never"]].flatMap(([k, v]) => ["-c", `protocol.${k}=${v}`])
  .concat(["-c", "push.recurseSubmodules=no", "-c", "fetch.recurseSubmodules=no"]);
// Attributes can be turned off from git 2.40 on; an older one would read them.
export const VERSION = `v=$(git version 2>/dev/null); set -- $v; v=\${3:-}; m=\${v%%.*}; n=\${v#*.}; n=\${n%%.*}
[ "$m" -gt 2 ] 2>/dev/null || { [ "$m" -eq 2 ] && [ "$n" -ge 40 ]; } 2>/dev/null || { echo "Relevo needs git 2.40 or later, which can turn attributes off; this git is \${v:-missing}, at $(command -v git || echo "no path")" >&2; exit 97; }`;
// git's binary and its programs' folder, by the real paths the sandbox matches.
export const FIND = `[ -x ${SANDBOX} ] || { echo "Relevo runs git only in macOS's sandbox-exec, which this machine doesn't have" >&2; exit 97; }
${VERSION}
e=$(git --exec-path) && cd -P "$e" && e=$PWD && cd -P ../../bin && [ -x git ] && printf '%s\\n%s\\n' "$PWD/git" "$e" && exit
echo "Relevo could not find git's own programs to allow in its sandbox" >&2; exit 97`;
// A script's `git` runs sandboxed, with the hooks it is given off. `writable` lets it change a path by its real path,
// which the sandbox matches: one with a link in it is refused. Its names start with _relevo_ so that the script's own
// variables stay the script's.
export const PRELUDE = `_relevo_P=$1 _relevo_G=$2 _relevo_A=$3 _relevo_n=$5; [ -z "$4" ] || export GIT_CONFIG_PARAMETERS="\${GIT_CONFIG_PARAMETERS:+$GIT_CONFIG_PARAMETERS }$4"; shift 5
writable() { for _relevo_p; do
  _relevo_d=$_relevo_p _relevo_b=; [ -d "$_relevo_d" ] || { _relevo_b=/\${_relevo_d##*/}; _relevo_d=\${_relevo_d%/*}; }; _relevo_o=$PWD
  case $_relevo_p in /*) [ ! -L "$_relevo_p" ] && cd -P "\${_relevo_d:-/}" 2>/dev/null && [ "$PWD" = "\${_relevo_d:-/}" ] && cd "$_relevo_o";; *) false;; esac &&
    case $_relevo_d$_relevo_b in *[\\"\\\\]*|*"
"*) false;; esac || { echo "Relevo can't let git change $_relevo_p" >&2; exit 97; }
  _relevo_P="$_relevo_P(allow file-write* (subpath \\"$_relevo_d$_relevo_b\\"))"
done; }
git() { ${SANDBOX} -p "$_relevo_P" "$_relevo_G" \${_relevo_A:+"--attr-source=$_relevo_A"} ${QUIET.join(" ")} "$@"; }
while [ "$_relevo_n" -gt 0 ]; do writable "$1"; shift; _relevo_n=$((_relevo_n - 1)); done
`;

const quoted = (path) => {
  if (!/^\//.test(path) || /["\\\n]/.test(path)) throw Error(`Relevo can't give git's sandbox the path ${JSON.stringify(path)}`);
  return `"${path}"`;
};
// A pipe the agent put where git reads (an index, a pointer) fails the read instead of hanging it.
const profile = ({ git, programs }, more = []) => `(version 1)(allow default)(deny network*)(deny process-exec*)`
  + `(allow process-exec* (literal ${quoted(git)}) (subpath ${quoted(programs)})${more.map((p) => ` (literal ${quoted(p)})`).join("")})(deny file-read* (vnode-type FIFO))`
  + `(deny file-write*)(allow file-write* (literal "/dev/null"))`;
const refused = (why) => ({ code: 97, stdout: "", stderr: why });
// Each hook the config names, off, in the form GIT_CONFIG_PARAMETERS takes.
export const hooksOff = (out) => [...new Set(String(out ?? "").split("\0").filter(Boolean).map((k) => k.slice(5, k.lastIndexOf("."))))]
  .map((name) => `'hook.${name.replaceAll("'", "'\\''")}.enabled'='false'`).join(" ");

// `exec` as the mod has it. The result runs ["git", ...args] or ["sh", "-c", script, name, ...args] like exec, with
// `writes` the paths git may change. `attributes` keeps the repository's, for `programs` (by real path) to filter.
// Without the sandbox nothing runs: the result says why.
export function sandbox(exec) {
  const found = new Map(), formats = new Map();
  const paths = (on) => {
    const key = on ?? "";
    if (!found.has(key)) found.set(key, exec("sh", ["-c", FIND], { on }).then((r) => {
      const [git, programs] = String(r.stdout ?? "").split("\n");
      if (r.code !== 0 || !git || !programs) return { why: String(r.stderr ?? "").trim().split("\n").pop() || "Relevo could not find git" };
      return { git, programs };
    }).then((p) => { if (p.why) found.delete(key); return p; }, (e) => { found.delete(key); throw e; }));
    return found.get(key);
  };
  // One git command guesses sha1, and a wrong guess fails as "bad --attr-source" and is asked. A script is asked first:
  // it may hide that error, or go on after it.
  const probing = new Map();
  const probeFormat = (key, p, rules, options) => {
    if (!probing.has(key)) {
      const task = exec(SANDBOX, ["-p", rules, p.git, ...QUIET, ...FORMAT], options).catch(() => null).then((r) => {
        const format = r?.code === 0 && r.stdout.trim() === "sha256" ? "sha256" : "sha1";
        if (r) { if (formats.size > 1000) formats.clear(); formats.set(key, format); }
        return format;
      }).finally(() => probing.delete(key));
      probing.set(key, task);
    }
    return probing.get(key);
  };
  // `ownHooks`: the script turns the config's hooks off itself.
  const once = async ([cmd, ...args], { writes = [], attributes = false, programs = [], ownHooks = false, ...options }, forceProbe = false) => {
    // A machine that can't be reached throws, as exec does; one that can't sandbox git says why.
    const p = await paths(options.on);
    if (p.why) return refused(p.why);
    let rules;
    try { rules = profile(p, programs); } catch (e) { return refused(String(e?.message ?? e)); }
    const on = { cwd: options.cwd, on: options.on, ...(options.env ? { env: options.env } : {}) };
    const key = `${on.on ?? ""}\0${on.cwd ?? ""}`;
    const format = attributes ? null : formats.get(key) ?? (forceProbe || cmd !== "git" ? await probeFormat(key, p, rules, on) : "sha1");
    const attrs = attributes ? "" : NO_ATTRS[format];
    const [script, rest] = cmd === "git" ? ['git "$@"', args] : [args[1], args.slice(3)];
    if (cmd === "git" && !writes.length) return exec(SANDBOX, ["-p", rules, p.git, ...(attrs ? [`--attr-source=${attrs}`] : []), ...QUIET, ...args], options);
    // A hook that can't start would stop the change.
    const hooks = !ownHooks && (writes.length || /\bwritable\b/.test(script)) ? hooksOff((await exec(SANDBOX, ["-p", rules, p.git, ...QUIET, ...HOOKS], on)).stdout) : "";
    return exec("sh", ["-c", PRELUDE + script, "sh", rules, p.git, attrs, hooks, String(writes.length), ...writes, ...rest], options);
  };
  return async (command, options = {}) => {
    let probed = false;
    for (let tries = 0; ; tries++) {
      const r = await once(command, options, probed);
      if (r.code !== 0 && /bad --attr-source/.test(r.stderr ?? "")) {
        formats.delete(`${options.on ?? ""}\0${options.cwd ?? ""}`);
        // Never a script: what it did before failing would be done twice.
        if (!probed && command[0] === "git") { probed = true; continue; }
      }
      const said = r.code !== 0 && String(r.stderr ?? "").split("\n").find((l) => l.startsWith("sandbox-exec: "));
      if (!said) return r;
      // git moved, as an upgrade does: found again once.
      found.delete(options.on ?? "");
      if (tries) return refused(`Relevo could not start git in its sandbox (${said.slice(14)})`);
    }
  };
}

// Why git didn't run, in one line; null when it did.
export const refusal = (r) => (r?.code === 97 ? String(r.stderr ?? "").trim().split("\n").pop() : null);
