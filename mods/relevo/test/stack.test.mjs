import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { detectMergedBase, isPermanentBranch, isStackedPR } from "../lib/stack.js";
import { restackBranch } from "../runtime/stack.mjs";

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd, args) => execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();

function setupStackedRepo(dir, { conflict = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(dir, "base.txt"), "v1\n");
  fs.writeFileSync(path.join(dir, "shared.txt"), "line1\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "--no-verify", "-q", "-m", "initial"]);

  // Parent feature branch feat/parent
  git(dir, ["checkout", "-q", "-b", "feat/parent"]);
  fs.writeFileSync(path.join(dir, "parent.txt"), "parent work 1\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "--no-verify", "-q", "-m", "parent commit 1"]);
  fs.writeFileSync(path.join(dir, "parent.txt"), "parent work 2\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "--no-verify", "-q", "-m", "parent commit 2"]);
  const parentTip = git(dir, ["rev-parse", "HEAD"]);

  // Child stacked branch feat/child on top of feat/parent
  git(dir, ["checkout", "-q", "-b", "feat/child"]);
  if (conflict) {
    fs.writeFileSync(path.join(dir, "shared.txt"), "child edit\n");
  } else {
    fs.writeFileSync(path.join(dir, "child.txt"), "child work\n");
  }
  git(dir, ["add", "."]);
  git(dir, ["commit", "--no-verify", "-q", "-m", "child commit"]);

  // Squash-merge feat/parent into main and delete feat/parent
  git(dir, ["checkout", "-q", "main"]);
  fs.writeFileSync(path.join(dir, "parent.txt"), "parent work 2\n");
  if (conflict) fs.writeFileSync(path.join(dir, "shared.txt"), "main conflicting edit\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "--no-verify", "-q", "-m", "feat: parent (#10)"]);
  git(dir, ["branch", "-D", "feat/parent"]);

  return { parentTip };
}

test("detectMergedBase ignores permanent branches and still-existing remote branches", () => {
  assert.equal(isPermanentBranch("develop"), true);
  assert.equal(isPermanentBranch("release/2.0"), true);
  assert.equal(isPermanentBranch("feat/parent"), false);

  const pr = { number: 11, headRefName: "feat/child", baseRefName: "feat/parent", isDraft: false, isCrossRepository: false };
  assert.equal(isStackedPR(pr), true);
  assert.equal(isStackedPR({ ...pr, baseRefName: "develop" }), false);
  assert.equal(isStackedPR({ ...pr, baseRefName: "trunk" }, "trunk"), false);

  const mergedParent = [{ number: 10, state: "MERGED", headRefName: "feat/parent", baseRefName: "main", headRefOid: "a".repeat(40), isCrossRepository: false }];
  assert.equal(detectMergedBase({ pr, basePRs: mergedParent, remoteBaseExists: true }), null);
  // Newest PR closed without merging overrides an older merged PR with the same branch name.
  assert.equal(detectMergedBase({ pr, basePRs: [{ number: 12, state: "CLOSED", headRefName: "feat/parent", baseRefName: "main" }, ...mergedParent], remoteBaseExists: false }), null);
  assert.deepEqual(detectMergedBase({ pr, basePRs: mergedParent, remoteBaseExists: false }), {
    from: "feat/parent", into: "main", tip: "a".repeat(40), prNumber: 10,
  });
});

test("restackBranch cleanly rebases only child commits onto squash-merged main and retargets PR", async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-stack-ok-")));
  const { parentTip } = setupStackedRepo(tmp, { conflict: false });

  const ghCalls = [];
  const res = await restackBranch({
    repoDir: tmp,
    branch: "feat/child",
    fromBase: "feat/parent",
    intoBase: "main",
    tip: parentTip,
    prNumber: 11,
    prRepo: "acme/app",
    execGh: async (args) => { ghCalls.push(args); return { code: 0, stdout: "", stderr: "" }; },
  });

  assert.equal(res.ok, true);
  assert.equal(res.retargeted, true);
  assert.equal(res.fork, parentTip);
  assert.equal(ghCalls.length, 1);
  assert.deepEqual(ghCalls[0], ["pr", "edit", "11", "--repo", "acme/app", "--base", "main"]);

  // Only the 1 child commit should sit above main (parent commits were NOT replayed).
  const count = Number(git(tmp, ["rev-list", "--count", "main..feat/child"]));
  assert.equal(count, 1);
  assert.equal(git(tmp, ["log", "-1", "--format=%s", "feat/child"]), "child commit");

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("restackBranch aborts cleanly on conflict without retargeting PR", async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-stack-conflict-")));
  const { parentTip } = setupStackedRepo(tmp, { conflict: true });
  const beforeHead = git(tmp, ["rev-parse", "feat/child"]);
  const ghCalls = [];

  const res = await restackBranch({
    repoDir: tmp,
    branch: "feat/child",
    fromBase: "feat/parent",
    intoBase: "main",
    tip: parentTip,
    prNumber: 11,
    prRepo: "acme/app",
    execGh: async (args) => { ghCalls.push(args); return { code: 0, stdout: "", stderr: "" }; },
  });

  assert.equal(res.ok, false);
  assert.equal(res.retargeted, false);
  assert.equal(ghCalls.length, 0, "PR must not be retargeted when rebase conflicts");
  assert.ok(res.conflict.includes("shared.txt"));
  assert.equal(git(tmp, ["rev-parse", "feat/child"]), beforeHead, "rebase --abort must restore original HEAD");
  assert.equal(fs.existsSync(path.join(tmp, ".git", "rebase-merge")), false);

  fs.rmSync(tmp, { recursive: true, force: true });
});
