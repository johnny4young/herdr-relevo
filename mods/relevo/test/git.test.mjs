// GIT_READ against a real repo: the reads the Inbox repeats must not touch what its folder watch looks at.
import "./fake/git-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GIT_READ } from "../lib/git.js";
import { removals } from "../lib/removal.js";

function snapshot(dir, out = {}) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name), s = statSync(path);
    if (s.isDirectory()) snapshot(path, out);
    else out[path] = s.mtimeMs;
  }
  return out;
}

test("GIT_READ: status, diff and ls-files write nothing under .git, even with a stale index", () => {
  const repo = mkdtempSync(join(tmpdir(), "relevo-git-"));
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  try {
    git("init", "-q");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    // A commit starts background maintenance, whose lock would come and go between the snapshots.
    git("config", "maintenance.auto", "false");
    writeFileSync(join(repo, "a.txt"), "one\n");
    git("add", ".");
    git("commit", "-qm", "first");
    // Same content with a new time: a plain `git diff` or `git status` would refresh the index.
    const later = new Date(Date.now() + 60000);
    utimesSync(join(repo, "a.txt"), later, later);
    const before = snapshot(join(repo, ".git"));
    git(...GIT_READ, "diff", "HEAD", "--shortstat");
    git(...GIT_READ, "ls-files", "--others", "--exclude-standard");
    git(...GIT_READ, "status", "--porcelain");
    assert.deepEqual(snapshot(join(repo, ".git")), before);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("GIT_READ runs no hook from the worktree, even when the index changes", () => {
  const repo = mkdtempSync(join(tmpdir(), "relevo-git-")), git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  try {
    git("init", "-q");
    git("config", "core.hooksPath", ".husky");
    mkdirSync(join(repo, ".husky"));
    writeFileSync(join(repo, ".husky", "post-index-change"), "#!/bin/sh\n: > ran\n", { mode: 0o755 });
    git(...GIT_READ, "add", "-A");
    assert.equal(existsSync(join(repo, "ran")), false);
    git("rm", "-rq", "--cached", ".");
    assert.equal(existsSync(join(repo, "ran")), true, "the hook works");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("deleting a branch runs no hook, and stops when the config's hooks can't be told", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relevo-branch-"));
  const git = (...args) => execFileSync("git", ["-c", "user.email=a@b.c", "-c", "user.name=t", ...args], { cwd: dir, encoding: "utf8" });
  const exec = async (cmd, args) => {
    const r = spawnSync(cmd, args, { encoding: "utf8" });
    return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
  };
  const { deleteLocalBranch } = removals(exec);
  try {
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "one");
    for (const name of ["control", "feat", "kept"]) git("branch", name);
    const ran = join(dir, "ran");
    mkdirSync(join(dir, ".husky"));
    writeFileSync(join(dir, ".husky/reference-transaction"), `#!/bin/sh\necho folder >> "${ran}"\n`, { mode: 0o755 });
    git("config", "core.hooksPath", ".husky");
    git("config", "hook.h.command", `echo config >> "${ran}"; :`);
    git("config", "hook.h.event", "reference-transaction");
    git("branch", "-D", "control");
    assert.ok(existsSync(ran), "plain git runs the hook");
    rmSync(ran);

    const r = await deleteLocalBranch(dir, "feat");
    assert.equal(r.code, 0, r.stderr);
    assert.equal(existsSync(ran), false);

    const unreadable = removals(async (cmd, args) => (args.includes("--get-regexp") ? { code: 128, stdout: "", stderr: "fatal: bad config" } : exec(cmd, args)));
    assert.deepEqual(await unreadable.deleteLocalBranch(dir, "kept"), { code: 1, stdout: "", stderr: "fatal: bad config" });
    appendFileSync(join(dir, ".git/config"), Buffer.from('[hook "\xff"]\n\tcommand = true\n\tevent = reference-transaction\n', "latin1"));
    assert.match((await deleteLocalBranch(dir, "kept")).stderr, /isn't UTF-8/);
    assert.equal(git("branch", "--list", "--format=%(refname:short)"), "kept\nmain\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const how of ["delete", "cancel"]) {
  test(`${how}: hooks that can't be told stop it before anything goes, and a branch git keeps is told`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "relevo-half-")), main = join(dir, "main"), tree = join(dir, "tree");
    const git = (...args) => execFileSync("git", ["-c", "user.email=a@b.c", "-c", "user.name=t", ...args], { cwd: main, encoding: "utf8" });
    const exec = async (cmd, args, options) => {
      const r = spawnSync(cmd, args, { cwd: options?.cwd, encoding: "utf8" });
      return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
    };
    const { remove } = removals(exec, ([cmd, ...args], options) => exec(cmd, args, options));
    try {
      mkdirSync(main);
      git("init", "-q", "-b", "main");
      git("commit", "-q", "--allow-empty", "-m", "one");
      git("worktree", "add", "-q", "-b", "feat", tree);
      const config = readFileSync(join(main, ".git/config"));
      appendFileSync(join(main, ".git/config"), Buffer.from('[hook "\xff"]\n\tcommand = true\n\tevent = reference-transaction\n', "latin1"));
      await assert.rejects(remove({ how, main, path: tree, branch: "feat" }), /isn't UTF-8/);
      assert.ok(existsSync(tree));

      writeFileSync(join(main, ".git/config"), config);
      writeFileSync(join(main, ".git/refs/heads/feat.lock"), "");
      const out = await remove({ how, main, path: tree, branch: "feat" });
      assert.equal(existsSync(tree), false);
      assert.match(out.kept, /feat/);
      assert.equal((await remove({ how: "cancel", main, path: tree, branch: "never-made" })).kept, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
