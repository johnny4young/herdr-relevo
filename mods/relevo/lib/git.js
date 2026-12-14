// Reads that write nothing under .git (index refresh, lock, fsmonitor cookie), which a folder watch would wake on.
export const GIT_READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];

// Only a URL whose host is exactly github.com names a GitHub repo.
export function githubRepo(url) {
  const u = (url ?? "").trim();
  const m = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(u);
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
