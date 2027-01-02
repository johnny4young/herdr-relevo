// The review pane on a branch with no PR: uncommitted work, or everything since its base.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fake, resetFake } from "./fake/herdr.mjs";
import { fakeCx, find, flush, text, click } from "./fake/ui.mjs";

const { ReviewDiff, reviewPR } = await import("../review.js");
const settled = async () => { for (let i = 0; i < 12; i++) await flush(); };
const diffs = () => fake.execs.filter((l) => l.includes(" diff ") && l.includes("--numstat")).map((l) => l.split(" diff ")[1].split(" ")[0]);

function git({ base = "origin/main\n", mergeBase = "abc123\n" } = {}) {
  fake.exec = (cmd, args) => {
    if (cmd !== "git") return null;
    if (args.includes("symbolic-ref")) return base ? { stdout: base } : { code: 1, stdout: "" };
    if (args.includes("merge-base")) return { stdout: mergeBase };
    if (args.includes("--numstat")) return { stdout: args.includes("abc123") ? "1\t0\tcommitted.txt\n2\t1\tedited.txt\n" : "2\t1\tedited.txt\n" };
    return null;
  };
}

async function open(p = {}) {
  fake.props = { root: "/work/app", ...p };
  const v = new ReviewDiff(), cx = fakeCx();
  v.init(p, cx);
  await settled();
  return { v, cx };
}

beforeEach(() => {
  resetFake();
  git();
});

test("it starts on uncommitted work, and All changes compares with the branch's base", async () => {
  const { v, cx } = await open();
  assert.deepEqual(v.files.map((f) => f.path), ["edited.txt"]);
  assert.equal(diffs().at(-1), "HEAD");
  v.setScope("all", cx);
  await settled();
  assert.equal(diffs().at(-1), "abc123");
  assert.deepEqual(v.files.map((f) => f.path), ["committed.txt", "edited.txt"]);
  assert.match(v.subject(), /against origin\/main, committed and uncommitted/);
  v.setScope("uncommitted", cx);
  await settled();
  assert.deepEqual(v.files.map((f) => f.path), ["edited.txt"]);
  assert.equal(v.subject(), undefined);
});

test("without a base branch it says so and shows the uncommitted work", async () => {
  git({ base: "" });
  fake.exec = ((inner) => (cmd, args, o) => (args.includes("rev-parse") ? { code: 1, stdout: "" } : inner(cmd, args, o)))(fake.exec);
  const { v, cx } = await open({ root: "/work/nobase" });
  v.setScope("all", cx);
  await settled();
  assert.equal(diffs().at(-1), "HEAD");
  assert.equal(v.empty(), "No base branch to compare with");
  assert.equal(v.subject(), undefined);
});

test("a PR review has no picker; a branch review does", async () => {
  const { v } = await open();
  assert.ok(find(v.header(fake.theme ?? {}), "rv-scope"));
  const { v: pr } = await open({ pr: { repo: "me/app", number: 3, url: "u", base: "main" } });
  assert.equal(find(pr.header(fake.theme ?? {}), "rv-scope"), null);
  assert.match(text(pr.header(fake.theme ?? {})), /app #3 · against main/);
});

test("review scope is a named native keyboard control that changes comparison without accepting or sending", async () => {
  const { v, cx } = await open();
  const scope = find(v.render(), "rv-scope-all");
  assert.equal(scope.kind, "button"); assert.equal(scope.tabIndex, 0);
  assert.equal(scope.hasFocusStyle, true); assert.match(scope.accessibleLabel, /branch base/);
  assert.equal(scope.isSelected, false);
  click(scope, cx); await settled();
  assert.equal(v.scope, "all"); assert.equal(find(v.render(), "rv-scope-all").isSelected, true);
  assert.equal(diffs().at(-1), "abc123");
  assert.equal(fake.execs.some((s) => s.startsWith("hc send ")), false);
  assert.equal(v.seenMark(), null);
});

test("a run's range shows its two revisions only: no scope to pick, no checkpoint, the asked file first, nothing read again", async () => {
  const from = "b".repeat(40), to = "c".repeat(40);
  fake.exec = (cmd, args) => (cmd === "git" && args.includes("--numstat")
    ? { stdout: args.includes(from) && args.includes(to) ? "1\t0\tREADME.md\n6\t1\tslug.js\n" : "" } : null);
  const { v, cx } = await open({ range: { from, to, label: "Slugify · as reviewed", file: "slug.js" } });
  assert.deepEqual(v.files.map((f) => f.path), ["README.md", "slug.js"]);
  assert.equal(v.open.path, "slug.js");
  assert.equal(fake.execs.filter((l) => l.includes("ls-files --others")).length, 0, "two revisions have no untracked files");
  const view = v.render(cx);
  assert.equal(find(view, "rv-scope"), null);
  assert.equal(find(view, "rv-mark-seen"), null);
  assert.match(text(view), /Slugify · as reviewed/);
  const reads = fake.execs.length;
  for (const tick of cx.timers ?? []) tick.fn?.(cx);
  await settled();
  assert.equal(fake.execs.filter((l) => l.includes("--numstat")).length, fake.execs.slice(0, reads).filter((l) => l.includes("--numstat")).length);
});

test("a run's range has no agent to send comments to, so it shows no send bar", async () => {
  fake.exec = (cmd, args) => (cmd === "git" && args.includes("--numstat") ? { stdout: "1\t0\tREADME.md\n" } : null);
  const { v, cx } = await open({ range: { from: "b".repeat(40), to: "c".repeat(40), label: "Run · as accepted" } });
  assert.doesNotMatch(text(v.render(cx)), /No agent in this folder|Send to agent/);
  const plain = await open();
  assert.match(text(plain.v.render(plain.cx)), /No agent in this folder/);
});

test("opened with nothing uncommitted, it shows the branch's changes", async () => {
  fake.exec = (cmd, args) => {
    if (cmd !== "git") return null;
    if (args.includes("symbolic-ref")) return { stdout: "origin/main\n" };
    if (args.includes("merge-base")) return { stdout: "abc123\n" };
    if (args.includes("--numstat")) return { stdout: args.includes("abc123") ? "1\t0\tcommitted.txt\n" : "" };
    return null;
  };
  const { v, cx } = await open();
  assert.equal(v.scope, "all");
  assert.deepEqual(v.files.map((f) => f.path), ["committed.txt"]);
  // Uncommitted chosen by hand stays, even when empty.
  v.setScope("uncommitted", cx);
  await settled();
  assert.equal(v.scope, "uncommitted");
  assert.equal(v.empty(), "No uncommitted changes");
});

test("an agent's branch with an open PR starts on that PR: its commits only, untracked files left out", async () => {
  fake.stored["relevo.agentPRs"] = { t7: { number: 141, url: "https://github.com/me/app/pull/141", base: "main" } };
  const inner = fake.exec;
  fake.exec = (cmd, args, o) => (args?.includes("--others") ? { stdout: "notes.md\n" } : inner(cmd, args, o));
  const { v, cx } = await open({ terminal: "t7" });
  assert.equal(v.scope, "branch");
  assert.ok(fake.execs.some((l) => l.includes("merge-base origin/main HEAD")));
  assert.match(fake.execs.find((l) => l.includes("--numstat")), / diff abc123 HEAD /);
  assert.deepEqual(v.files.map((f) => f.path), ["committed.txt", "edited.txt"]);
  assert.match(v.subject(), /^PR #141 \(https:\/\/github\.com\/me\/app\/pull\/141\): the branch's commits against origin\/main$/);
  assert.equal(text(find(v.header(fake.theme ?? {}), "rv-scope-branch")), "PR #141");
  v.setScope("uncommitted", cx);
  await settled();
  assert.deepEqual(v.files.map((f) => f.path), ["edited.txt", "notes.md"]);
  const tagged = find(v.render(), "rv-tag-untracked-notes.md");
  assert.equal(tagged.tip, "Never committed: not in PR #141");
  assert.equal(find(v.render(), "rv-tag-new-notes.md"), null);
});

test("an agent without a PR, or a PR's own review, keeps its usual scopes", async () => {
  const { v } = await open({ terminal: "t8" });
  assert.equal(v.scope, "uncommitted");
  assert.equal(find(v.header(fake.theme ?? {}), "rv-scope-branch"), null);
  fake.stored["relevo.agentPRs"] = { t7: { number: 141, url: "u", base: "main" } };
  const { v: pr } = await open({ terminal: "t7", pr: { repo: "me/app", number: 3, url: "u", base: "main" } });
  assert.equal(pr.scope, "pr");
});

test("ReviewDiff.since prefers fetched PR base ref, derives it when absent, and falls back to origin/<base> on first read", async () => {
  let hasFetchedBase = true;
  fake.exec = (cmd, args) => {
    if (cmd !== "git") return null;
    if (args.includes("rev-parse")) {
      const ref = args.at(-1);
      if (ref === "refs/relevo/pr-base/9") return hasFetchedBase ? { code: 0, stdout: "base-sha\n" } : { code: 1, stdout: "" };
      if (ref === "origin/main") return { code: 0, stdout: "origin-sha\n" };
      return { code: 1, stdout: "" };
    }
    if (args.includes("merge-base")) {
      const base = args[args.indexOf("merge-base") + 1];
      return { code: 0, stdout: base === "refs/relevo/pr-base/9" ? "mb-fetched\n" : "mb-origin\n" };
    }
    if (args.includes("--numstat")) return { code: 0, stdout: "1\t0\ta.txt\n" };
    return null;
  };
  const { v } = await open({
    pr: { repo: "me/app", number: 9, url: "u", base: "main", ref: "refs/relevo/pr/9", baseRef: "refs/relevo/pr-base/9" },
  });
  assert.equal(v.mergeBase, "mb-fetched");
  assert.equal(v.baseName, "main");
  assert.equal(v.from, "mb-fetched");
  v.close();

  // Existing pane props without baseRef still derive refs/relevo/pr-base/<N>.
  const { v: derived } = await open({
    pr: { repo: "me/app", number: 9, url: "u", base: "main", ref: "refs/relevo/pr/9" },
  });
  assert.equal(derived.mergeBase, "mb-fetched");
  assert.equal(derived.baseName, "main");
  derived.close();

  // Missing fetched base ref on first read falls back to origin/<base>.
  hasFetchedBase = false;
  const { v: fallback } = await open({
    pr: { repo: "me/app", number: 9, url: "u", base: "main", ref: "refs/relevo/pr/9", baseRef: "refs/relevo/pr-base/9" },
  });
  assert.equal(fallback.mergeBase, "mb-origin");
  assert.equal(fallback.baseName, "origin/main");
  fallback.close();
});

test("remote PR poll preserves mergeBase on transient errors and clears it on definitive no common ancestor", async () => {
  let mode = "ok";
  fake.exec = (cmd, args) => {
    if (cmd !== "git") return null;
    if (args.includes("rev-parse")) {
      const ref = args.at(-1);
      if (ref === "refs/relevo/pr-base/4") return mode === "rev-parse-err" ? { code: 128, stdout: "", stderr: "fatal: lock" } : { code: 0, stdout: "base-sha\n" };
      if (ref === "origin/main") return { code: 0, stdout: "stale-origin\n" };
      return { code: 1, stdout: "" };
    }
    if (args.includes("merge-base")) {
      if (mode === "mb-err") return { code: 128, stdout: "", stderr: "fatal: lock" };
      if (mode === "no-ancestor") return { code: 1, stdout: "", stderr: "" };
      return { code: 0, stdout: "mb-good\n" };
    }
    if (args.includes("--numstat")) return { code: 0, stdout: "1\t0\tchanged.txt\n" };
    return null;
  };
  const { v, cx } = await open({
    pr: { repo: "me/app", number: 4, url: "u", base: "main", ref: "refs/relevo/pr/4", baseRef: "refs/relevo/pr-base/4" },
  });
  assert.equal(v.mergeBase, "mb-good");
  assert.deepEqual(v.files.map((f) => f.path), ["changed.txt"]);

  mode = "rev-parse-err";
  await v.read(cx);
  assert.equal(v.mergeBase, "mb-good");
  assert.equal(v.from, "mb-good");

  mode = "mb-err";
  await v.read(cx);
  assert.equal(v.mergeBase, "mb-good");
  assert.equal(v.from, "mb-good");

  mode = "no-ancestor";
  await v.read(cx);
  assert.equal(v.mergeBase, "");
  assert.equal(v.from, null);
  assert.deepEqual(v.files, []);
  assert.equal(v.empty(), "No base branch to compare with");
  assert.match(text(v.fileList({})), /No base branch to compare with/);
  v.close();
});

test("sandbox refusal (exit 97) on a remote PR surfaces v.refused instead of missing base", async () => {
  fake.exec = (cmd, args) => {
    if (cmd !== "git") return null;
    if (args.includes("rev-parse") || args.includes("merge-base")) return { code: 97, stdout: "", stderr: "why\n" };
    return null;
  };
  const { v } = await open({
    pr: { repo: "me/app", number: 5, url: "u", base: "main", ref: "refs/relevo/pr/5", baseRef: "refs/relevo/pr-base/5" },
  });
  assert.equal(v.from, null);
  assert.equal(v.refused, "why");
  assert.match(text(v.fileList({})), /why/);
  assert.doesNotMatch(text(v.fileList({})), /No base branch to compare with/);
  v.close();
});

test("stale pick() racing with a !from poll cannot write rows into an empty/refused pane or diff against HEAD", async () => {
  let refused = false, resolveDeferred = null;
  fake.exec = (cmd, args) => {
    if (cmd !== "git") return null;
    if (args.includes("rev-parse")) return refused ? { code: 97, stdout: "", stderr: "sandbox refused\n" } : { code: 0, stdout: "base-sha\n" };
    if (args.includes("merge-base")) return refused ? { code: 97, stdout: "", stderr: "sandbox refused\n" } : { code: 0, stdout: "mb-good\n" };
    if (args.includes("--numstat")) return { code: 0, stdout: "1\t0\ta.txt\n1\t0\tb.txt\n" };
    if (args.includes("diff") && args.at(-1) === "b.txt") {
      return new Promise((resolve) => {
        resolveDeferred = () => resolve({ code: 0, stdout: "@@ -0,0 +1,1 @@\n+hello\n" });
      });
    }
    if (args.includes("diff")) return { code: 0, stdout: "@@ -0,0 +1,1 @@\n+a\n" };
    return null;
  };
  const { v, cx } = await open({
    pr: { repo: "me/app", number: 6, url: "u", base: "main", ref: "refs/relevo/pr/6", baseRef: "refs/relevo/pr-base/6" },
  });
  const second = v.files[1];
  assert.equal(second?.path, "b.txt");

  const pendingPick = v.showFile(second, cx);
  await flush();
  assert.ok(resolveDeferred, "expected deferred diff for b.txt");

  refused = true;
  await v.read(cx);
  resolveDeferred();
  await pendingPick;

  assert.equal(v.from, null);
  assert.equal(v.refused, "sandbox refused");
  assert.equal(v.open, null);
  assert.deepEqual(v.rows, []);

  // A subsequent pick() while !from on a remote PR must not fall back to diffing against HEAD.
  const before = fake.execs.length;
  await v.pick(second, cx);
  assert.equal(fake.execs.slice(before).length, 0);
  assert.equal(v.open, null);
  assert.deepEqual(v.rows, []);
  v.close();
});

function setupRealPRRepo(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-pr-base-")));
  const origin = path.join(dir, "origin"), clone = path.join(dir, "clone");
  const views = [];
  t.after(() => {
    for (const v of views) v.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const gitRun = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const commit = (cwd, file, body, msg) => {
    fs.writeFileSync(path.join(cwd, file), body);
    gitRun(cwd, "add", file);
    gitRun(cwd, "commit", "-qm", msg ?? file);
    return gitRun(cwd, "rev-parse", "HEAD");
  };
  fs.mkdirSync(origin);
  gitRun(origin, "init", "-q", "-b", "main");
  commit(origin, "base.txt", "base\n", "base");
  gitRun(dir, "clone", "-q", origin, clone);

  fake.whole = true;
  fake.exec = (cmd, args, options = {}) => {
    if (cmd === "gh") return { code: 1, stdout: "", stderr: "" };
    if (cmd === "hc") return { code: 0, stdout: "", stderr: "" };
    assert.ok(["git", "env", "sh", "/usr/bin/sandbox-exec"].includes(cmd), `Unexpected integration command: ${cmd}`);
    const r = spawnSync(cmd, args, { cwd: options.cwd, encoding: "utf8", timeout: 20000 });
    return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };

  const openFromSplit = async () => {
    const split = fake.runs.findLast(([name]) => name === "pane.split");
    assert.ok(split, "expected pane.split to open review");
    fake.props = split[1].props;
    const v = new ReviewDiff(), cx = fakeCx();
    views.push(v);
    v.init(split[1].props, cx);
    await settled();
    return { v, cx };
  };

  return { dir, origin, clone, gitRun, commit, openFromSplit };
}

test("reviewPR fetches the PR base ref so stale origin/main does not pollute the diff or move origin/main", async (t) => {
  const { origin, clone, gitRun, commit, openFromSplit } = setupRealPRRepo(t);
  const oldOriginMain = gitRun(clone, "rev-parse", "refs/remotes/origin/main");

  commit(origin, "main-only.txt", "newer main\n", "advance main");
  gitRun(origin, "checkout", "-qb", "pr-10");
  const prHead = commit(origin, "pr10.txt", "pr change\n", "pr 10");
  gitRun(origin, "update-ref", "refs/pull/10/head", prHead);
  gitRun(origin, "checkout", "-q", "main");

  const pr = { repo: "me/app", number: 10, url: "https://github.com/me/app/pull/10", baseRefName: "main", headRefName: "pr-10" };
  assert.equal(await reviewPR(pr, clone), true, fake.notices.at(-1)?.body);
  assert.equal(gitRun(clone, "rev-parse", "refs/remotes/origin/main"), oldOriginMain, "origin/main must not move");
  assert.equal(gitRun(clone, "rev-parse", "refs/relevo/pr-base/10"), gitRun(origin, "rev-parse", "refs/heads/main"));

  const { v, cx } = await openFromSplit();
  assert.deepEqual(v.files.map((f) => f.path), ["pr10.txt"]);

  // Rebase PR #10 onto an even newer main, re-fetch, and verify the already-open pane refreshes.
  const newerMain = commit(origin, "main-only-2.txt", "newer main 2\n", "advance main 2");
  gitRun(origin, "checkout", "-q", "pr-10");
  gitRun(origin, "reset", "--hard", "-q", newerMain);
  const rebasedHead = commit(origin, "pr10.txt", "pr change v2\n", "pr 10 rebased");
  gitRun(origin, "update-ref", "refs/pull/10/head", rebasedHead);
  gitRun(origin, "checkout", "-q", "main");

  assert.equal(await reviewPR(pr, clone), true, fake.notices.at(-1)?.body);
  await v.read(cx);
  assert.equal(v.mergeBase, newerMain);
  assert.deepEqual(v.files.map((f) => f.path), ["pr10.txt"]);
});

test("reviewPR fetches a remote base branch absent locally instead of diffing against local HEAD", async (t) => {
  const { origin, clone, gitRun, commit, openFromSplit } = setupRealPRRepo(t);
  commit(clone, "local-head-only.txt", "local\n", "local commit");

  gitRun(origin, "checkout", "-qb", "release/2.0");
  commit(origin, "rel.txt", "release base\n", "release commit");
  gitRun(origin, "checkout", "-qb", "pr-11");
  const prHead = commit(origin, "pr11.txt", "pr 11\n", "pr 11");
  gitRun(origin, "update-ref", "refs/pull/11/head", prHead);
  gitRun(origin, "checkout", "-q", "main");

  const pr = { repo: "me/app", number: 11, url: "https://github.com/me/app/pull/11", baseRefName: "release/2.0", headRefName: "pr-11" };
  assert.equal(await reviewPR(pr, clone), true, fake.notices.at(-1)?.body);
  const { v } = await openFromSplit();
  assert.deepEqual(v.files.map((f) => f.path), ["pr11.txt"]);
  assert.notEqual(v.from, "HEAD");
});

test("reviewPR on an orphan PR with no common ancestor shows empty base state instead of diffing against HEAD", async (t) => {
  const { origin, clone, gitRun, commit, openFromSplit } = setupRealPRRepo(t);
  commit(clone, "local-head-only.txt", "local\n", "local commit");

  gitRun(origin, "checkout", "--orphan", "orphan-12");
  gitRun(origin, "rm", "-rfq", ".");
  const orphanHead = commit(origin, "orphan.txt", "orphan\n", "orphan commit");
  gitRun(origin, "update-ref", "refs/pull/12/head", orphanHead);
  gitRun(origin, "checkout", "-q", "main");

  const pr = { repo: "me/app", number: 12, url: "https://github.com/me/app/pull/12", baseRefName: "main", headRefName: "orphan-12" };
  assert.equal(await reviewPR(pr, clone), true, fake.notices.at(-1)?.body);
  const { v } = await openFromSplit();
  assert.equal(v.from, null);
  assert.deepEqual(v.files, []);
  const rendered = text(v.fileList({}));
  assert.match(rendered, /No base branch to compare with/);
  assert.doesNotMatch(rendered, /^No changes$/);
});

test("reviewPR refuses invalid baseRefName without fetching, and fails atomically when the remote base branch is deleted", async (t) => {
  const { origin, clone, gitRun, commit } = setupRealPRRepo(t);
  const prHead = commit(origin, "pr13.txt", "pr 13\n", "pr 13");
  gitRun(origin, "update-ref", "refs/pull/13/head", prHead);

  for (const bad of ["--upload-pack=evil", "main:refs/heads/pwn", "../x", "HEAD"]) {
    const before = fake.execs.length;
    const pr = { repo: "me/app", number: 13, url: "u", baseRefName: bad, headRefName: "feat" };
    assert.equal(await reviewPR(pr, clone), false, bad);
    assert.equal(fake.notices.at(-1)?.level, "warning");
    assert.equal(fake.execs.slice(before).some((l) => l.includes(" fetch ")), false, bad);
  }

  const missingBase = { repo: "me/app", number: 13, url: "u", baseRefName: "deleted-base", headRefName: "feat" };
  assert.equal(await reviewPR(missingBase, clone), false);
  assert.equal(fake.notices.at(-1)?.level, "warning");
  assert.equal(spawnSync("git", ["-C", clone, "rev-parse", "-q", "--verify", "refs/relevo/pr/13"], { encoding: "utf8" }).status !== 0, true);
  assert.equal(spawnSync("git", ["-C", clone, "rev-parse", "-q", "--verify", "refs/relevo/pr-base/13"], { encoding: "utf8" }).status !== 0, true);
});
