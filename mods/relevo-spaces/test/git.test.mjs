// From this folder: node --test 'test/*.test.mjs'.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  READ,
  STATUS_ARGS,
  buildGitRecord,
  isNotGitRepoError,
  parsePorcelainV2,
  repoNameFromGitDir,
} from "../lib/git.js";

test("parsePorcelainV2: clean branch with upstream and zero ahead/behind", () => {
  const out = [
    "# branch.oid 1234567890abcdef1234567890abcdef12345678",
    "# branch.head main",
    "# branch.upstream origin/main",
    "# branch.ab +0 -0",
    "",
  ].join("\n");
  assert.deepEqual(parsePorcelainV2(out), { branch: "main", ahead: 0, behind: 0, changed: 0 });
});

test("parsePorcelainV2: detached HEAD returns null branch and preserves dirty count", () => {
  const out = [
    "# branch.oid 1234567890abcdef1234567890abcdef12345678",
    "# branch.head (detached)",
    "1 .M N... 100644 100644 100644 aaa bbb src/app.js",
  ].join("\n");
  assert.deepEqual(parsePorcelainV2(out), { branch: null, ahead: 0, behind: 0, changed: 1 });
});

test("parsePorcelainV2: branch without upstream and initial unborn branch keep zero ahead/behind", () => {
  const noUpstream = "# branch.oid abcdef\n# branch.head feat/local-only\n";
  assert.deepEqual(parsePorcelainV2(noUpstream), { branch: "feat/local-only", ahead: 0, behind: 0, changed: 0 });

  const initial = "# branch.oid (initial)\n# branch.head main\n? README.md\n";
  assert.deepEqual(parsePorcelainV2(initial), { branch: "main", ahead: 0, behind: 0, changed: 1 });
});

test("parsePorcelainV2: parses ahead and behind counters", () => {
  const out = "# branch.head feature/auth\n# branch.upstream origin/feature/auth\n# branch.ab +12 -3\n";
  assert.deepEqual(parsePorcelainV2(out), { branch: "feature/auth", ahead: 12, behind: 3, changed: 0 });
});

test("parsePorcelainV2: counts staged, unstaged, renamed, unmerged/conflict and untracked entries", () => {
  const out = [
    "# branch.oid abc123",
    "# branch.head fix/parser",
    "# branch.ab +2 -1",
    "1 M. N... 100644 100644 100644 a b staged.js",
    "1 .M N... 100644 100644 100644 a b unstaged.js",
    "1 MM N... 100644 100644 100644 a b both.js",
    "2 R. N... 100644 100644 100644 a b R100 new-name.js\told-name.js",
    "2 C. N... 100644 100644 100644 a b C100 copy.js\torig.js",
    "u UU N... 100644 100644 100644 100644 a b c conflict.js",
    "u AA N... 100644 100644 100644 100644 a b c both-added.js",
    "? untracked.txt",
    "? dir/nested.txt",
  ].join("\n");
  assert.deepEqual(parsePorcelainV2(out), { branch: "fix/parser", ahead: 2, behind: 1, changed: 9 });
});

test("parsePorcelainV2: preserves special characters in branch names", () => {
  for (const name of [
    "feat/PROJ-42_add+v2.0@ops",
    "release/2026.12-rc.1",
    "user/café-branch",
    "fix/#42-parser",
  ]) {
    const parsed = parsePorcelainV2(`# branch.head ${name}\n`);
    assert.equal(parsed.branch, name);
  }
});

test("parsePorcelainV2: handles empty, null, undefined and comment-only inputs", () => {
  const empty = { branch: null, ahead: 0, behind: 0, changed: 0 };
  assert.deepEqual(parsePorcelainV2(""), empty);
  assert.deepEqual(parsePorcelainV2(null), empty);
  assert.deepEqual(parsePorcelainV2(undefined), empty);
  assert.deepEqual(parsePorcelainV2("# branch.head   \n# unknown.header foo\n"), empty);
});

test("repoNameFromGitDir handles standard, bare and trailing-slash git directories", () => {
  assert.equal(repoNameFromGitDir("/work/relevo/.git"), "relevo");
  assert.equal(repoNameFromGitDir("/srv/repos/relevo.git"), "relevo");
  assert.equal(repoNameFromGitDir("/srv/repos/bare-repo.git/"), "bare-repo");
  assert.equal(repoNameFromGitDir("/work/nested/app/.git"), "app");
});

test("buildGitRecord marks linked worktrees and encodes machine scope in repo key", () => {
  const parsed = { branch: "main", ahead: 1, behind: 0, changed: 2 };
  const mainCheckout = buildGitRecord({ root: "/work/app", repo: "/work/app/.git", parsed });
  assert.equal(mainCheckout.name, "app");
  assert.equal(mainCheckout.linked, false);
  assert.equal(mainCheckout.repo, JSON.stringify([null, "/work/app/.git"]));
  assert.equal(mainCheckout.branch, "main");
  assert.equal(mainCheckout.changed, 2);

  const worktree = buildGitRecord({ root: "/work/app-wt", repo: "/work/app/.git", on: "vps", parsed });
  assert.equal(worktree.name, "app");
  assert.equal(worktree.linked, true);
  assert.equal(worktree.repo, JSON.stringify(["vps", "/work/app/.git"]));
});

test("isNotGitRepoError distinguishes non-repo errors from transient failures", () => {
  assert.equal(isNotGitRepoError("fatal: not a git repository (or any of the parent directories): .git"), true);
  assert.equal(isNotGitRepoError("Not A Git Repository"), true);
  assert.equal(isNotGitRepoError("fatal: index.lock: File exists"), false);
  assert.equal(isNotGitRepoError(""), false);
  assert.equal(isNotGitRepoError(null), false);
});

test("READ and STATUS_ARGS use lock-free porcelain v2 with branch headers", () => {
  assert.ok(READ.includes("--no-optional-locks"));
  assert.ok(STATUS_ARGS.includes("--porcelain=v2"));
  assert.ok(STATUS_ARGS.includes("--branch"));
});
