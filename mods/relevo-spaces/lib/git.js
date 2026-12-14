// Pure git status (--porcelain=v2) parsing and repo record helpers.

const base = (path) => String(path ?? "").replace(/\/+$/, "").split("/").pop();

// Reads only: no index.lock held while an agent commits, and no program the repo's config names (fsmonitor, external diff).
export const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false", "-c", "diff.external=",
  "-c", "submodule.recurse=false", "-c", "status.submoduleSummary=false"];

export const STATUS_ARGS = ["status", "--porcelain=v2", "--branch", "--untracked-files=normal", "--ignore-submodules=all"];

export const isNotGitRepoError = (stderr) => /not a git repository/i.test(stderr ?? "");

export const repoNameFromGitDir = (repo) => (repo.endsWith("/.git") ? base(repo.slice(0, -5)) : base(repo).replace(/\.git$/, ""));

// Parses `git status --porcelain=v2 --branch`: branch name, ahead/behind counts and changed file count in one call.
export function parsePorcelainV2(stdout) {
  let branch = null, ahead = 0, behind = 0, changed = 0;
  for (const line of String(stdout ?? "").split("\n")) {
    if (!line) continue;
    if (line.startsWith("# branch.head ")) {
      const head = line.slice(14).trim();
      branch = head && head !== "(detached)" ? head : null;
    } else if (line.startsWith("# branch.ab ")) {
      const m = /\+(\d+)\s+-(\d+)/.exec(line);
      if (m) { ahead = Number(m[1]) || 0; behind = Number(m[2]) || 0; }
    } else if (!line.startsWith("#")) {
      changed += 1;
    }
  }
  return { branch, ahead, behind, changed };
}

export function buildGitRecord({ root, repo, on = null, parsed }) {
  return {
    name: repoNameFromGitDir(repo),
    ...parsed,
    top: root,
    repo: JSON.stringify([on, repo]),
    gitDir: repo,
    linked: repo !== `${root}/.git`,
  };
}
