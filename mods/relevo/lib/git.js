// Reads that write nothing under .git (index refresh, lock, fsmonitor cookie), which a folder watch would wake on.
// No hook either: with a relative core.hooksPath (husky) they are files an agent in that worktree can edit.
export const GIT_READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false", "-c", "core.hooksPath=/dev/null"];
// A partial clone's missing object is never fetched on demand: its config can name a program as the remote. Git before
// 2.45 doesn't know the first variable; the second allows it no transport.
export const OFFLINE = ["GIT_NO_LAZY_FETCH=1", "GIT_ALLOW_PROTOCOL=none"];
// Repository-location env vars inherited from the parent shell must not redirect `-C <dir>` reads to another repo.
export const GIT_ENV_UNSET = [
  "-u", "GIT_DIR", "-u", "GIT_COMMON_DIR", "-u", "GIT_WORK_TREE",
  "-u", "GIT_INDEX_FILE", "-u", "GIT_OBJECT_DIRECTORY", "-u", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
];
export const SH_GIT_READ = `${OFFLINE.join(" ")} git ${GIT_READ.join(" ")}`;
const READS = /^(rev-parse|for-each-ref|cherry|ls-remote|remote (-v|get-url)|worktree list|log|symbolic-ref --short)( |$)/;
// git outside the sandbox, as exec's first two arguments. A change needs the config's hooks off too, in `env`.
export const gitOutside = (env, ...args) => ["env", [...env, "git", ...GIT_READ, ...args]];
export function gitRead(...args) {
  const command = args.slice(args.findIndex((a, i) => !a.startsWith("-") && !["-c", "-C"].includes(args[i - 1]))).join(" ");
  if (!READS.test(command)) throw Error(`Not a read: git ${command}`);
  return gitOutside([...GIT_ENV_UNSET, ...(command.startsWith("ls-remote") ? OFFLINE.slice(0, 1) : OFFLINE)], ...args);
}

// Only a URL whose host is exactly github.com names a GitHub repo.
export function githubRepo(url) {
  const u = (url ?? "").trim();
  const m = /^(?:git@github\.com:|ssh:\/\/(?:git@)?github\.com\/|https:\/\/github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(u);
  return m?.[1] ?? null;
}

// A repository's default branch as origin has it ("origin/main"), or "" when origin doesn't say. `read` runs git with
// those arguments and gives its output, or null when it fails.
export async function originDefault(read) {
  const head = (await read(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]))?.trim();
  if (head) return head;
  for (const name of ["origin/main", "origin/master"]) if (await read(["rev-parse", "-q", "--verify", name]) !== null) return name;
  return "";
}

// A URL can carry a token, so what's shown never has its login. Only inside the real authority:
// in evil.example?@github.com the host is evil.example, and it must stay what's shown.
export const withoutLogin = (text) => String(text ?? "").replace(/(\w+:\/\/)[^/?#\\\s]*@/g, "$1");
