// GIT_READ against a real repo: the reads the Inbox repeats must not touch what its folder watch looks at.
import "./fake/git-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, statSync, utimesSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GIT_READ } from "../lib/git.js";
import { removals } from "../lib/removal.js";
import { HOOKS } from "../lib/trusted-git.js";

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

test("deleteLocalBranch disables core.hooksPath and config hooks, and fails closed on hook config errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relevo-del-branch-"));
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const git = (...args) => execFileSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", ...args], { cwd: repo, encoding: "utf8" });
  try {
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "one\n");
    git("add", ".");
    git("commit", "-qm", "init");
    git("branch", "feat");
    git("branch", "keep-me");

    const hooksPathMarker = join(dir, "hooks-path.ran");
    const configHookMarker = join(dir, "config-hook.ran");
    mkdirSync(join(repo, ".husky"));
    writeFileSync(join(repo, ".husky", "reference-transaction"), `#!/bin/sh\necho "$*" >> '${hooksPathMarker}'\n`, { mode: 0o755 });
    const configHookScript = join(dir, "config-hook.sh");
    writeFileSync(configHookScript, `#!/bin/sh\necho "$*" >> '${configHookMarker}'\n`, { mode: 0o755 });

    git("config", "core.hooksPath", ".husky");
    git("config", "hook.h.command", configHookScript);
    git("config", "hook.h.event", "reference-transaction");

    // Positive control: verify unhardened ref update fires core.hooksPath and check if git runs config hooks.
    git("update-ref", "refs/heads/probe", "HEAD");
    assert.equal(existsSync(hooksPathMarker), true, "positive control: unhardened core.hooksPath hook runs");
    const supportsConfigHooks = existsSync(configHookMarker);
    git("-c", "core.hooksPath=/dev/null", "-c", "hook.h.enabled=false", "update-ref", "-d", "refs/heads/probe");
    rmSync(hooksPathMarker, { force: true });
    rmSync(configHookMarker, { force: true });

    const seen = [];
    const realExec = async (cmd, args, opts) => {
      seen.push([cmd, ...args]);
      const r = spawnSync(cmd, args, { cwd: opts?.cwd, encoding: "utf8" });
      return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    };
    const { deleteLocalBranch } = removals(realExec);
    const res = await deleteLocalBranch(repo, "feat");
    assert.equal(res.code, 0, res.stderr);
    assert.equal(git("-c", "core.hooksPath=/dev/null", "branch", "--list", "feat").trim(), "");
    assert.equal(existsSync(hooksPathMarker), false, "core.hooksPath hook must not run on deleteLocalBranch");
    if (supportsConfigHooks) assert.equal(existsSync(configHookMarker), false, "config hook must not run on deleteLocalBranch");
    const branchCall = seen.find((argv) => argv.includes("branch") && argv.includes("feat"));
    assert.ok(branchCall, `expected branch delete call in ${JSON.stringify(seen)}`);
    assert.equal(branchCall[0], "env", "expected config hook suppression via env");
    assert.ok(branchCall.some((a) => a.startsWith("GIT_CONFIG_PARAMETERS=") && a.includes("'hook.h.enabled'='false'")), `expected hook.h.enabled=false in ${JSON.stringify(branchCall)}`);
    for (const flag of GIT_READ) assert.ok(branchCall.includes(flag), `expected ${flag} in ${JSON.stringify(branchCall)}`);

    // Fail closed when reading HOOKS config fails with exit 128 or exit 1 + stderr.
    for (const failure of [{ code: 128, stdout: "", stderr: "fatal: bad config\n" }, { code: 1, stdout: "", stderr: "error: unreadable config\n" }]) {
      const failSeen = [];
      const failingExec = async (cmd, args, opts) => {
        failSeen.push([cmd, ...args]);
        if (cmd === "git" && args.includes(HOOKS.at(-1))) return failure;
        return realExec(cmd, args, opts);
      };
      const failed = await removals(failingExec).deleteLocalBranch(repo, "keep-me");
      assert.notEqual(failed.code, 0, `must fail closed on HOOKS exit ${failure.code}`);
      assert.equal(failSeen.some((argv) => argv.includes("branch")), false, "must not run git branch when HOOKS fails");
      assert.equal(git("-c", "core.hooksPath=/dev/null", "branch", "--list", "keep-me").trim(), "keep-me");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
