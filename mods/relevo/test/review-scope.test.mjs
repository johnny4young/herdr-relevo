// The review pane on a branch with no PR: uncommitted work, or everything since its base.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { calls, fake, resetFake } from "./fake/herdr.mjs";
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

test("a file's diff still being read does not fill a pane that lost its base", async () => {
  let lost = false, finish;
  const slow = new Promise((resolve) => { finish = () => resolve({ code: 0, stdout: "@@ -0,0 +1,1 @@\n+b\n" }); });
  fake.exec = (_cmd, args) => {
    if (args.includes("merge-base")) return lost ? { code: 1, stdout: "" } : { code: 0, stdout: "fork\n" };
    if (args.includes("--numstat")) return { code: 0, stdout: "1\t0\ta.txt\n1\t0\tb.txt\n" };
    if (args.at(-1) === "b.txt" && args.includes("diff")) return slow;
    return null;
  };
  const { v, cx } = await open({ pr: { repo: "me/app", number: 6, url: "u", base: "main", ref: "refs/relevo/pr/6", baseRef: "refs/relevo/pr-base/6" } });
  const picking = v.showFile(v.files[1], cx);
  await flush();
  lost = true;
  const reading = v.read(cx);
  await settled();
  finish();
  await Promise.all([picking, reading]);
  assert.deepEqual([v.files, v.open, v.rows], [[], null, []]);
  assert.match(text(v.fileList({})), /No base branch to compare with/);
  v.close();
});

function setupRealPRRepo(t, ...cloneArgs) {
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
  for (let i = 0; i < 3; i++) gitRun(origin, "commit", "-q", "--allow-empty", "-m", "more");
  gitRun(dir, "clone", "-q", ...cloneArgs, `file://${origin}`, clone);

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

  return { origin, clone, gitRun, commit, openFromSplit };
}

test("reviewPR fetches the PR base ref so stale origin/main does not pollute the diff or move origin/main", async (t) => {
  const { origin, clone, gitRun, commit, openFromSplit } = setupRealPRRepo(t);
  const oldOriginMain = gitRun(clone, "rev-parse", "refs/remotes/origin/main");
  const fetchHead = path.join(clone, ".git/FETCH_HEAD");
  fs.writeFileSync(fetchHead, "another fetch's\n");

  commit(origin, "main-only.txt", "newer main\n", "advance main");
  gitRun(origin, "checkout", "-qb", "pr-10");
  const prHead = commit(origin, "pr10.txt", "pr change\n", "pr 10");
  gitRun(origin, "update-ref", "refs/pull/10/head", prHead);
  gitRun(origin, "checkout", "-q", "main");

  const pr = { repo: "me/app", number: 10, url: "https://github.com/me/app/pull/10", baseRefName: "main", headRefName: "pr-10" };
  assert.equal(await reviewPR(pr, clone), true, fake.notices.at(-1)?.body);
  assert.equal(gitRun(clone, "rev-parse", "refs/remotes/origin/main"), oldOriginMain, "origin/main must not move");
  assert.equal(fs.readFileSync(fetchHead, "utf8"), "another fetch's\n");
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
  assert.deepEqual(v.files, []);
  assert.match(text(v.fileList({})), /No base branch to compare with/);
});

test("a base git can't fetch, deleted or not a branch name, opens nothing and leaves the refs alone", async (t) => {
  const { origin, clone, gitRun, commit } = setupRealPRRepo(t);
  gitRun(origin, "update-ref", "refs/pull/13/head", commit(origin, "pr13.txt", "pr 13\n", "pr 13"));
  const refs = () => gitRun(clone, "for-each-ref"), before = refs();
  for (const baseRefName of ["deleted-base", "main:refs/heads/pwn", "--upload-pack=evil"]) {
    assert.equal(await reviewPR({ repo: "me/app", number: 13, url: "u", baseRefName, headRefName: "feat" }, clone), false, baseRefName);
    assert.equal(fake.notices.at(-1)?.title, "Could not fetch PR #13");
    assert.equal(refs(), before, baseRefName);
  }
  assert.equal(fake.runs.some(([name]) => name === "pane.split"), false);
});

test("a PR merged with a merge commit still shows its change", async (t) => {
  const { origin, clone, gitRun, commit, openFromSplit } = setupRealPRRepo(t);
  gitRun(origin, "checkout", "-qb", "pr-14");
  const head = commit(origin, "pr14.txt", "pr 14\n");
  gitRun(origin, "update-ref", "refs/pull/14/head", head);
  gitRun(origin, "checkout", "-q", "main");
  commit(origin, "main-only.txt", "newer main\n");
  gitRun(origin, "merge", "-q", "--no-ff", "-m", "merge", "pr-14");
  commit(origin, "later.txt", "after the merge\n");
  const pr = { repo: "me/app", number: 14, url: "u", baseRefName: "main", headRefName: "pr-14" };
  assert.equal(await reviewPR(pr, clone), true, fake.notices.at(-1)?.body);
  const { v, cx } = await openFromSplit();
  assert.deepEqual(v.files.map((f) => f.path), ["pr14.txt"]);

  // Pushed straight to its base, no commit says where that was: nothing to compare is not "No changes".
  gitRun(origin, "branch", "-f", "main-ff", head);
  assert.equal(await reviewPR({ ...pr, baseRefName: "main-ff" }, clone), true, fake.notices.at(-1)?.body);
  await v.read(cx);
  assert.equal(v.refused, "No base branch to compare with");
});

test("a merged PR starts from its base's own merge, else from the branch that carried it there", async (t) => {
  const { origin, clone, gitRun, commit, openFromSplit } = setupRealPRRepo(t);
  const merge = (into, from) => { gitRun(origin, "checkout", "-q", into); gitRun(origin, "merge", "-q", "--no-ff", "-m", `${from} into ${into}`, from); };
  const shown = async (number, headRefName) => {
    gitRun(origin, "update-ref", `refs/pull/${number}/head`, headRefName);
    assert.equal(await reviewPR({ repo: "me/app", number, url: "u", baseRefName: "main", headRefName }, clone), true, fake.notices.at(-1)?.body);
    return (await openFromSplit()).v.files.map((f) => f.path);
  };
  gitRun(origin, "branch", "develop");
  commit(origin, "main-release.txt", "release\n");
  gitRun(origin, "checkout", "-qb", "hot");
  commit(origin, "hot.txt", "hot\n");
  merge("main", "hot");
  commit(origin, "later.txt", "later\n");
  merge("develop", "hot");
  merge("main", "develop");
  assert.deepEqual(await shown(17, "hot"), ["hot.txt"]);

  gitRun(origin, "checkout", "-qb", "parent");
  commit(origin, "parent.txt", "parent\n");
  gitRun(origin, "checkout", "-qb", "child");
  commit(origin, "child.txt", "child\n");
  merge("parent", "child");
  merge("main", "parent");
  assert.deepEqual(await shown(18, "child"), ["child.txt"]);
});

test("a shallow clone is deepened to the commit the PR shares with its base", async (t) => {
  const { origin, clone, gitRun, commit, openFromSplit } = setupRealPRRepo(t, "--depth", "1");
  gitRun(origin, "checkout", "-qb", "pr-15", "main~2");
  gitRun(origin, "update-ref", "refs/pull/15/head", commit(origin, "pr15.txt", "pr 15\n"));
  gitRun(origin, "checkout", "-q", "main");
  assert.equal(await reviewPR({ repo: "me/app", number: 15, url: "u", baseRefName: "main", headRefName: "pr-15" }, clone), true, fake.notices.at(-1)?.body);
  assert.deepEqual((await openFromSplit()).v.files.map((f) => f.path), ["pr15.txt"]);

  const merged = path.join(path.dirname(clone), "merged");
  gitRun(origin, "clone", "-q", "--depth", "1", `file://${origin}`, merged);
  gitRun(origin, "merge", "-q", "--no-ff", "-m", "merge", "pr-15");
  assert.equal(await reviewPR({ repo: "me/app", number: 15, url: "u", baseRefName: "main", headRefName: "pr-15" }, merged), true, fake.notices.at(-1)?.body);
  assert.deepEqual((await openFromSplit()).v.files.map((f) => f.path), ["pr15.txt"], "merged since the clone");
});

test("in a clone without its blobs, Review brings the ones the PR's diff reads and no others", async (t) => {
  const { origin, clone, gitRun, commit, openFromSplit } = setupRealPRRepo(t, "--no-checkout");
  commit(origin, "deleted.txt", "deleted\n");
  commit(origin, "other.txt", "other\n");
  gitRun(origin, "checkout", "-qb", "pr-19");
  gitRun(origin, "rm", "-q", "deleted.txt");
  commit(origin, "base.txt", "draft\n");
  gitRun(origin, "update-ref", "refs/pull/19/head", commit(origin, "base.txt", "edited\n"));
  gitRun(origin, "checkout", "-q", "main");
  commit(origin, "base.txt", "newer main\n");
  commit(origin, "new.txt", "new on main\n");
  gitRun(origin, "config", "uploadpack.allowFilter", "true");
  const partial = path.join(path.dirname(clone), "partial");
  gitRun(origin, "clone", "-q", "--no-checkout", "--filter=blob:none", `file://${origin}`, partial);
  const pr = { repo: "me/app", number: 19, url: "u", baseRefName: "main", headRefName: "pr-19" };
  const missing = () => gitRun(partial, "rev-list", "--objects", "--missing=print", "refs/relevo/pr/19", "refs/relevo/pr-base/19").split("\n").filter((l) => l.startsWith("?")).map((l) => l.slice(1)).sort();

  assert.equal(await reviewPR(pr, partial), true, fake.notices.at(-1)?.body);
  const { v, cx } = await openFromSplit();
  assert.equal(v.refused, null);
  assert.deepEqual(v.files.map((f) => [f.path, f.add, f.del]), [["base.txt", 1, 1], ["deleted.txt", 0, 1]]);
  assert.deepEqual(v.rows.filter((r) => r.number !== undefined).map((r) => r.text), ["base", "edited"]);
  assert.deepEqual(missing(), ["main:other.txt", "main:new.txt", "pr-19~1:base.txt", "main:base.txt"].map((name) => gitRun(origin, "rev-parse", name)).sort());

  // The PR merges its base after the person looked: what came with it is only in that scope's diff.
  await v.markSeen(cx);
  gitRun(origin, "checkout", "-q", "pr-19");
  gitRun(origin, "merge", "-q", "-s", "ours", "--no-commit", "main");
  gitRun(origin, "checkout", "main", "--", "other.txt", "new.txt");
  gitRun(origin, "commit", "-qm", "merge main");
  gitRun(origin, "update-ref", "refs/pull/19/head", "HEAD");
  gitRun(origin, "checkout", "-q", "main");
  assert.equal(await reviewPR(pr, partial), true);
  v.setScope("seen", cx);
  await settled();
  assert.deepEqual([v.refused, v.files.map((f) => f.path)], [null, ["new.txt"]]);

  const fetches = () => calls(/ fetch /).length, before = fetches();
  assert.equal(await reviewPR(pr, partial), true);
  assert.equal(await reviewPR(pr, clone), true);
  assert.equal(fetches() - before, 2, "one each, with nothing missing or in a full clone");
});

test("a fetch that runs out of time says so, and Review still opens once it has the PR's commits", async (t) => {
  const { origin, clone, gitRun, commit, openFromSplit } = setupRealPRRepo(t, "--no-checkout");
  gitRun(origin, "checkout", "-qb", "pr-21");
  gitRun(origin, "update-ref", "refs/pull/21/head", commit(origin, "base.txt", "edited\n"));
  gitRun(origin, "checkout", "-q", "main");
  gitRun(origin, "config", "uploadpack.allowFilter", "true");
  const partial = path.join(path.dirname(clone), "partial");
  gitRun(origin, "clone", "-q", "--no-checkout", "--filter=blob:none", `file://${origin}`, partial);
  const pr = { repo: "me/app", number: 21, url: "u", baseRefName: "main", headRefName: "pr-21" }, real = fake.exec, limits = [];
  let late = /^[0-9a-f]{40}$/;
  // The host rejects a call past its limit, 30 s unless the call sets one.
  fake.exec = (cmd, args, options) => {
    if (!args.includes("fetch")) return real(cmd, args, options);
    limits.push(options?.timeout);
    if (args.some((a) => late.test(a))) throw Error("git took too long");
    return real(cmd, args, options);
  };
  assert.equal(await reviewPR(pr, partial), true);
  gitRun(partial, "remote", "set-url", "origin", `file://${origin}-gone`);
  const { v } = await openFromSplit();
  assert.match(v.refused, /^fatal: /);
  assert.deepEqual([fake.notices.at(-1)?.title, fake.notices.at(-1)?.body], ["Could not fetch PR #21", "git took too long"]);
  assert.ok(limits.length === 2 && limits.every((ms) => ms > 30000));

  late = /refs\/pull/;
  fake.runs.length = fake.notices.length = 0;
  assert.equal(await reviewPR(pr, partial), false);
  assert.deepEqual([fake.runs.length, fake.notices[0]?.body], [0, "git took too long"]);
});

test("a diff git can't read says why, never \"No changes\"", async (t) => {
  const { origin, clone, gitRun, commit } = setupRealPRRepo(t, "--no-checkout");
  gitRun(origin, "checkout", "-qb", "pr-20");
  gitRun(origin, "update-ref", "refs/pull/20/head", commit(origin, "base.txt", "edited\n"));
  gitRun(origin, "config", "uploadpack.allowFilter", "true");
  const partial = path.join(path.dirname(clone), "partial");
  gitRun(origin, "clone", "-q", "--no-checkout", "--filter=blob:none", `file://${origin}`, partial);
  gitRun(partial, "remote", "set-url", "origin", `file://${origin}-gone`);
  const info = { repo: "me/app", number: 20, url: "u", base: "main" };
  const shown = async (pr) => { const { v } = await open({ root: partial, pr }); v.close(); return text(v.fileList({})); };
  assert.match(await shown({ ...info, ref: "origin/pr-20", baseRef: "origin/main" }), /^fatal: could not fetch [0-9a-f]{40} from promisor remote$/);
  // Checked out, with a base this clone never fetched.
  assert.equal(await shown({ ...info, base: "gone" }), "No base branch to compare with");
});

test("a repository with no commit yet lists its new files", async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-unborn-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", dir]);
  fs.writeFileSync(path.join(dir, "staged.txt"), "a\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  fs.writeFileSync(path.join(dir, "loose.txt"), "b\n");
  fake.whole = true;
  fake.exec = (cmd, args, options = {}) => {
    const r = spawnSync(cmd, args, { cwd: options.cwd, encoding: "utf8", timeout: 20000 });
    return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  const { v } = await open({ root: dir });
  assert.equal(v.refused, null);
  assert.deepEqual(v.files.map((f) => f.path), ["staged.txt", "loose.txt"]);
});

test("Review again on a PR whose base changed updates its open pane, past another Review's lock", async (t) => {
  const { origin, clone, gitRun, commit, openFromSplit } = setupRealPRRepo(t);
  gitRun(origin, "checkout", "-qb", "next");
  commit(origin, "next.txt", "next\n");
  gitRun(origin, "checkout", "-qb", "pr-16");
  gitRun(origin, "update-ref", "refs/pull/16/head", commit(origin, "pr16.txt", "pr 16\n"));
  gitRun(origin, "checkout", "-q", "main");
  const pr = { repo: "me/app", number: 16, url: "u", baseRefName: "main", headRefName: "pr-16" };
  assert.equal(await reviewPR(pr, clone), true, fake.notices.at(-1)?.body);
  const { v, cx } = await openFromSplit();
  assert.deepEqual(v.files.map((f) => f.path), ["next.txt", "pr16.txt"]);

  const real = fake.exec;
  let locked = 0;
  fake.exec = (cmd, args, options) => (args.includes("fetch") && !locked++
    ? { code: 1, stdout: "", stderr: "error: cannot lock ref 'refs/relevo/pr-base/16': is at a but expected b\n" } : real(cmd, args, options));
  assert.equal(await reviewPR({ ...pr, baseRefName: "next" }, clone), true, fake.notices.at(-1)?.body);
  await v.read(cx);
  assert.deepEqual(v.files.map((f) => f.path), ["pr16.txt"]);
  assert.match(text(v.render(cx)), /against next/);
});
