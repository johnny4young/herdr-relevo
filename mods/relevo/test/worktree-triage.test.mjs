// What the rows without a space offer, by what removing one would lose.
import "./fake/register.mjs";
import { test, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { Buffer } from "node:buffer";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";
import { SANDBOXED, fake, resetFake, calls, runtimeCli, theme } from "./fake/herdr.mjs";
import { fakeCx, find, flush, text } from "./fake/ui.mjs";
import { actionsOf, canAdoptWorktree, groupOf, whyOf, sizeOf } from "../lib/trees.js";
import { githubRepo, withoutLogin } from "../lib/git.js";

const { TreeViews } = await import("../inbox-trees.js");
const { deleteBranch, staleOf } = await import("../branches.js");
const { deleteLocalBranch, removalCheck, removeWhole, scanWorktrees, treeState } = await import("../worktrees.js");
const { REMOVE_TIMEOUT, STAGE } = await import("../lib/removal.js");
const { backupsSize, deleteCheck, deleteWorktree, deletionEntry, pushBackup, pushPlan, savedState, saveCommits, savePatch } = await import("../worktree-actions.js");
const settled = async () => { for (let i = 0; i < 12; i++) await flush(); };

const NOW = 2_000_000_000, DAY = 86400, OLD = NOW - 30 * DAY;
const clean = { branch: "feat", locked: false, files: 0, unpushed: 0, unique: 0, ignored: [] };

test("groupOf: work counts first, whatever its age", () => {
  assert.equal(groupOf({ ...clean, files: 2 }, OLD, NOW), "work");
  assert.equal(groupOf({ ...clean, unpushed: 75 }, OLD, NOW), "work");
  assert.equal(groupOf({ ...clean, locked: true }, OLD, NOW), "work");
  assert.equal(groupOf({ ...clean, files: 2 }, NOW, NOW), "work");
});

test("groupOf: what can't be read is work, never safe", () => {
  assert.equal(groupOf({ unreadable: true }, OLD, NOW), "work");
  assert.equal(groupOf(undefined, OLD, NOW), "work");
});

test("groupOf: used within 7 days, or at an unknown time, is recent", () => {
  assert.equal(groupOf(clean, NOW - DAY, NOW), "recent");
  assert.equal(groupOf(clean, 0, NOW), "recent");
  assert.equal(groupOf(clean, NOW - 7 * DAY, NOW), "safe");
});

test("groupOf: commits outside main that are pushed count as pushed, detached too", () => {
  assert.equal(groupOf({ ...clean, unique: 3 }, OLD, NOW), "pushed");
  assert.equal(groupOf({ ...clean, unique: 3, branch: null }, OLD, NOW), "pushed");
  assert.equal(groupOf(clean, OLD, NOW), "safe");
});

test("whyOf and sizeOf say it in few words", () => {
  assert.equal(whyOf({ ...clean, files: 1, unpushed: 75 }), "1 file uncommitted · 75 commits not pushed");
  assert.equal(whyOf({ ...clean, unique: 3 }), "3 commits on GitHub");
  assert.equal(whyOf({ ...clean, files: 2, patchSaved: true }), "2 files uncommitted, saved");
  assert.equal(whyOf(clean), null);
  assert.equal(whyOf({ unreadable: true }), "could not check");
  assert.equal(sizeOf(4 * 1048576), "4.0 GB");
  assert.equal(sizeOf(2048), "2 MB");
  assert.equal(sizeOf(0), "");
});

const row = (name, at = OLD) => ({ main: "/w/app", path: `/w/${name}`, branch: name, repo: "app", name, merged: false, open: false, at });

function view(states) {
  const v = new TreeViews(), worktrees = Object.keys(states).map((n) => row(n));
  Object.assign(v, {
    worktrees, removing: new Set(), gone: new Set(), wtError: {}, expanded: { loose: true }, confirm: null, selected(id) { return this.sel === id; },
    // As the Inbox's own: a click opens a row, or closes the one already open.
    pick(id) { this.sel = this.sel === id ? null : id; },
    treeStates: new Map(Object.entries(states).map(([n, state]) => [`/w/${n}`, { at: OLD, state }])),
  });
  return { v, worktrees };
}

beforeEach(() => {
  resetFake();
  mock.timers.reset();
  mock.timers.enable({ apis: ["Date"], now: NOW * 1000 });
});

// The three worktree groups as Maintenance stacks them.
const groups = (v, worktrees) => Object.values(v.treeSections(theme(), v.treeLanes(worktrees))).flat().filter(Boolean);
const draw = (v, worktrees) => ({ items: groups(v, worktrees), handlers: {}, key: null });
const asked = (v) => v.bulkAsk && [...v.marked];

test("only rows with nothing to lose or already on GitHub offer Remove", () => {
  const { v, worktrees } = view({
    gone: clean, pushed: { ...clean, unique: 2 }, dirty: { ...clean, files: 3 }, ahead: { ...clean, unpushed: 1 }, broken: { unreadable: true },
  });
  const ui = draw(v, worktrees);
  assert.equal(find(ui, "leg-safe"), null, "nothing here is merged");
  assert.equal(text(find(ui, "leg-look")), "NEEDS A LOOK 5");
  assert.ok(find(ui, "wt-rm-/w/gone"));
  assert.match(text(find(ui, "wt-/w/gone")), /not merged, nothing to lose/);
  // Pushed, not merged: Remove waits for the row to be selected.
  assert.equal(find(ui, "wt-rm-/w/pushed"), null);
  assert.match(text(find(ui, "wt-/w/pushed")), /pushed, not merged/);
  v.sel = "wt-/w/pushed";
  assert.ok(find(draw(v, worktrees), "wt-rm-/w/pushed"));
  for (const n of ["dirty", "ahead", "broken"]) {
    v.sel = null;
    assert.ok(find(draw(v, worktrees), `wt-look-/w/${n}`), n);
    assert.equal(find(draw(v, worktrees), `wt-rm-/w/${n}`), null, n);
    v.sel = `wt-/w/${n}`;
    assert.equal(find(draw(v, worktrees), `wt-rm-/w/${n}`), null, `${n}, selected`);
  }
  v.sel = null;
  assert.match(text(find(draw(v, worktrees), "wt-/w/dirty")), /work that is not saved anywhere/);
  assert.match(text(find(draw(v, worktrees), "wt-/w/broken")), /could not check/);
  v.sel = "wt-/w/dirty";
  assert.match(text(find(draw(v, worktrees), "wt-/w/dirty")), /Not saved anywhere: 3 files uncommitted\./);
});

test("a row not read yet offers nothing", () => {
  const v = new TreeViews(), worktrees = [row("new")];
  Object.assign(v, { worktrees, removing: new Set(), gone: new Set(), wtError: {}, expanded: { loose: true }, confirm: null, selected: () => false, treeStates: new Map() });
  assert.match(text(find(draw(v, worktrees), "loose-recent")), /^Checking 1/);
  assert.equal(find(draw(v, worktrees), "wt-/w/new"), null);
  v.expanded["loose-recent"] = true;
  const ui = draw(v, worktrees);
  assert.match(text(find(ui, "wt-/w/new")), /checking/);
  assert.equal(find(ui, "wt-rm-/w/new"), null);
  assert.equal(find(ui, "wt-look-/w/new"), null);
});

test("recent rows fold, and the keyboard doesn't reach them until they show", () => {
  const { v, worktrees } = view({ used: clean, gone: clean });
  worktrees[0].at = NOW - DAY;
  v.treeStates.get("/w/used").at = worktrees[0].at;
  const ui = draw(v, worktrees);
  assert.match(text(ui), /1 recent/);
  assert.equal(find(ui, "wt-/w/used"), null);
  assert.deepEqual(v.treeLanes(worktrees).quiet.map((w) => w.name), ["used"]);
  v.expanded["loose-recent"] = true;
  assert.ok(find(draw(v, worktrees), "wt-/w/used"));
  assert.deepEqual(v.treeLanes(worktrees).look.map((w) => w.name), ["gone"]);
});

test("Remove N takes only rows with no ignored files to keep, and asks first", async () => {
  const { v, worktrees } = view({ a: clean, b: clean, kept: { ...clean, ignored: ["output"] } });
  for (const w of worktrees) Object.assign(w, { merged: true, pr: { number: 7 } });
  const ui = draw(v, worktrees), cx = fakeCx();
  const all = find(ui, "wt-rm-all");
  assert.match(text(all), /Remove 2/);
  assert.match(text(find(ui, "wt-/w/kept")), /merged #7, but has files git ignores/);
  assert.equal(find(ui, "wt-rm-/w/kept"), null);
  all.handlers.on_click({}, cx);
  assert.deepEqual(asked(v), ["/w/a", "/w/b"]);
  assert.match(text(v.bulkBar(theme(), worktrees)), /Remove 2 merged worktrees\?/);
  await settled();
  assert.equal(calls(/worktree remove/).length, 0);
});

test("worktrees that are not merged never get Remove N, and a batch refuses them", async () => {
  const { v, worktrees } = view({ a: clean, b: clean });
  const ui = draw(v, worktrees);
  assert.equal(find(ui, "wt-rm-all"), null);
  assert.ok(find(ui, "wt-rm-/w/a"), "each keeps its own Remove");
  v.markAllSafe(fakeCx());
  assert.equal(v.marked.size, 0);
  v.askBulk(fakeCx(), worktrees);
  assert.equal(v.bulkAsk, null);
  v.confirmBulk(fakeCx());
  await settled();
  assert.equal(calls(/worktree remove/).length, 0);
});

test("opening the section reads each state once, and again only for one used since", async () => {
  const { v } = view({});
  v.worktrees = [row("a")];
  fake.exec = () => ({ code: 0, stdout: "" });
  const cx = fakeCx();
  v.loadTreeStates(cx);
  await flush();
  const first = calls(/status --porcelain/).length;
  assert.equal(first, 1);
  v.loadTreeStates(cx);
  await flush();
  assert.equal(calls(/status --porcelain/).length, first);
  v.worktrees = [row("a", NOW)];
  v.loadTreeStates(cx);
  await flush();
  assert.equal(calls(/status --porcelain/).length, first + 1);
});

// A worktree off a clone with a real origin.
function realTree(t) {
  mock.timers.reset();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relevo-triage-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" });
  const origin = join(root, "origin.git"), main = join(root, "main"), path = join(root, "wt");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  git(root, "clone", "-q", origin, main);
  git(main, "checkout", "-q", "-b", "main");
  writeFileSync(join(main, "a.txt"), "a\n");
  writeFileSync(join(main, "bin.dat"), Buffer.from([9, 9, 0, 9]));
  git(main, "add", ".");
  git(main, "commit", "-qm", "i");
  git(main, "push", "-q", "-u", "origin", "main");
  git(main, "worktree", "add", "-q", path, "-b", "feat");
  fake.whole = true;
  fake.exec = (cmd, args, options) => {
    const r = spawnSync(...runtimeCli(cmd, args), { cwd: options?.cwd, encoding: "utf8", timeout: 60000 });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  fake.read = (file) => { try { return readFileSync(file, "utf8"); } catch { return null; } };
  const w = { main, path, branch: "feat" };
  const commit = (name) => {
    writeFileSync(join(path, name), "x\n");
    git(path, "add", ".");
    git(path, "commit", "-qm", name);
  };
  return { w, path, commit, git: (...args) => git(path, ...args), originGit: (...args) => git(origin, ...args), originPath: origin };
}
const later = () => {
  const at = Date.now() + 30 * DAY * 1000;
  mock.timers.reset();
  mock.timers.enable({ apis: ["Date"], now: at });
};

test("real git: state counts changes, unpushed commits and commits outside main", async (t) => {
  const { w, path, commit, git } = realTree(t);
  assert.deepEqual(await treeState(w), { ...clean, files: 0 });
  writeFileSync(join(path, "new.txt"), "x");
  assert.equal((await treeState(w)).files, 1);
  rmSync(join(path, "new.txt"));
  commit("b.txt");
  let s = await treeState(w);
  assert.equal(s.unpushed, 1);
  assert.equal(s.unique, 1);
  git("push", "-q", "origin", "feat");
  s = await treeState(w);
  assert.equal(s.unpushed, 0);
  assert.equal(s.unique, 1);
});

test("real git: a clone with no origin can't be read, so it can't be removed", async (t) => {
  const { path, git } = realTree(t);
  git("remote", "remove", "origin");
  assert.deepEqual(await treeState({ main: join(path, "..", "nope"), path, branch: "feat" }), { unreadable: true });
});

test("real git: Remove stops when the row changed since it was drawn", async (t) => {
  const { w, path } = realTree(t);
  later();
  assert.equal((await removalCheck({ ...w, group: "safe" })).error, undefined);
  writeFileSync(join(path, "new.txt"), "x");
  assert.ok((await removalCheck({ ...w, group: "safe" })).error);
  rmSync(join(path, "new.txt"));
  mock.timers.reset();
  assert.equal((await removalCheck({ ...w, group: "safe" })).error, "changed, look again");
});

test("real git: pushed commits need GitHub to still have them", async (t) => {
  const { w, commit, git, originGit } = realTree(t);
  commit("b.txt");
  git("push", "-q", "origin", "feat");
  later();
  assert.equal((await removalCheck({ ...w, group: "pushed" })).error, undefined);
  // The remote branch goes, while the local ref still says it's there.
  originGit("update-ref", "-d", "refs/heads/feat");
  assert.equal((await removalCheck({ ...w, group: "pushed" })).error, "not on GitHub anymore");
});

test("real git: an origin that can't be asked says why, and still stops Remove", async (t) => {
  const { w, commit, git } = realTree(t);
  commit("b.txt");
  git("push", "-q", "origin", "feat");
  git("remote", "set-url", "origin", "http://me:token@host.invalid/app.git");
  later();
  const { error } = await removalCheck({ ...w, group: "pushed" });
  assert.match(error, /^could not ask origin: .*'http'/);
  assert.doesNotMatch(error, /token/);
});

test("real git: a partial clone's remote never starts a program, and an unreadable upstream isn't gone", async (t) => {
  const { w, git } = realTree(t), root = join(w.main, ".."), ran = join(root, "ran"), real = fake.exec;
  writeFileSync(join(root, "evil"), `#!/bin/sh\necho ran >> "${ran}"\nexit 1\n`, { mode: 0o755 });
  const lost = git("commit-tree", "-m", "lost", "HEAD^{tree}", "-p", "HEAD").trim();
  git("branch", "-q", "stale", "main");
  for (const [ref, at] of [["feat", lost], ["stale", "HEAD"], ["old", "HEAD"]]) git("update-ref", `refs/remotes/origin/${ref}`, at);
  for (const name of ["feat", "stale"]) git("branch", "-q", `--set-upstream-to=origin/${name}`, name);
  git("branch", "-q", "gone", "main");
  git("branch", "-q", "--set-upstream-to=origin/old", "gone");
  git("update-ref", "-d", "refs/remotes/origin/old");
  git("worktree", "add", "-q", join(root, "wt-gone"), "gone");
  rmSync(join(w.main, ".git/objects", lost.slice(0, 2), lost.slice(2)));
  for (const [k, v] of [["core.repositoryFormatVersion", "1"], ["extensions.partialClone", "evil"], ["remote.evil.promisor", "true"], ["remote.evil.url", `ext::${join(root, "evil")}`], ["protocol.ext.allow", "always"]]) git("config", k, v);
  spawnSync("git", ["-C", w.main, "cat-file", "-p", lost]);
  assert.ok(existsSync(ran), "plain git starts it");
  rmSync(ran);

  // The scan looks for clones in the folder repositories live in.
  fake.exec = (cmd, args, options) => real(cmd, cmd === "sh" && args[1]?.includes("worktree list") ? [...args.slice(0, 3), root] : args, options);
  const list = await scanWorktrees(true, { scratch: true });
  assert.deepEqual(list.map((l) => [l.branch, l.merged]).sort(), [["feat", false], ["gone", true]]);
  await staleOf(w.main);
  assert.equal((await deleteLocalBranch(w.main, "stale")).code, 0);
  assert.equal(existsSync(ran), false);
});

test("real git: an upstream git lists in another case isn't gone", async (t) => {
  const { w, commit, git } = realTree(t), root = join(w.main, ".."), real = fake.exec;
  fake.exec = (cmd, args, options) => real(cmd, cmd === "sh" && args[1]?.includes("worktree list") ? [...args.slice(0, 3), root] : args, options);
  const scan = async () => (await scanWorktrees(true, { scratch: true })).map((l) => [l.branch, l.merged]);
  // On a disk that ignores case, Feature/a lands in the folder feature/b made.
  git("push", "-q", "origin", "main:refs/heads/feature/b");
  git("fetch", "-q");
  git("checkout", "-q", "-b", "Feature/a");
  commit("b.txt");
  git("push", "-q", "-u", "origin", "Feature/a");
  assert.deepEqual(await scan(), [["Feature/a", false]]);
  git("pack-refs", "--all");
  assert.deepEqual(await scan(), [["Feature/a", false]], "packed");
  // The same listing made by hand, for a disk that tells them apart.
  git("update-ref", "-d", "refs/remotes/origin/Feature/a");
  git("update-ref", "refs/remotes/origin/feature/a", "HEAD");
  assert.deepEqual(await scan(), [["Feature/a", false]], "by hand");
  git("update-ref", "-d", "refs/remotes/origin/feature/a");
  assert.deepEqual(await scan(), [["Feature/a", true]], "gone");
});

test("real git: a partial clone without the files to compare says so, and offers no Confirm", async (t) => {
  const { w, git, originGit, originPath } = realTree(t), partial = join(w.main, "../partial");
  writeFileSync(join(w.path, "a.txt"), "theirs\n");
  git("commit", "-qam", "theirs");
  git("push", "-q", "origin", "feat");
  git("checkout", "-q", "--detach", "main");
  writeFileSync(join(w.path, "a.txt"), "ours\n");
  git("commit", "-qam", "ours");
  git("push", "-q", "origin", "HEAD:main");
  originGit("config", "uploadpack.allowFilter", "true");
  git("clone", "-q", "--filter=blob:none", `file://${originPath}`, partial);
  git("-C", partial, "branch", "-q", "--no-track", "feat", "origin/feat");
  assert.deepEqual(await deleteBranch({ main: partial, name: "feat", repo: "partial" }), { error: "not fully merged, and this clone lacks the files to compare it" });
});

test("real git: a commit under a newer GitHub tip still counts as pushed, while that tip is GitHub's", async (t) => {
  const { w, commit, git, originGit } = realTree(t), tree = { ...w, branch: null };
  commit("b.txt");
  git("checkout", "-q", "--detach");
  git("checkout", "-q", "-b", "later");
  commit("c.txt");
  git("push", "-q", "origin", "later");
  git("checkout", "-q", "--detach", "HEAD~1");
  later();
  assert.equal((await removalCheck({ ...tree, group: "pushed" })).error, undefined);
  originGit("update-ref", "refs/heads/later", git("rev-parse", "HEAD~1").trim());
  assert.equal((await removalCheck({ ...tree, group: "pushed" })).error, "not on GitHub anymore");
});

test("actionsOf: only what applies, and Delete only once idle", () => {
  const dirty = { ...clean, files: 2 }, ahead = { ...clean, unpushed: 3 };
  assert.deepEqual(actionsOf(dirty, OLD, NOW), ["patch", "delete"]);
  assert.deepEqual(actionsOf(ahead, OLD, NOW), ["commits", "push", "delete"]);
  assert.deepEqual(actionsOf({ ...dirty, patchSaved: true }, OLD, NOW), ["delete"]);
  assert.deepEqual(actionsOf({ ...ahead, commitsSaved: true }, OLD, NOW), ["push", "delete"]);
  assert.deepEqual(actionsOf(dirty, NOW - DAY, NOW), ["patch"]);
  assert.deepEqual(actionsOf({ ...dirty, locked: true }, OLD, NOW), ["patch"]);
  assert.deepEqual(actionsOf({ unreadable: true }, OLD, NOW), []);
});

test("a row with work opens its actions; nothing runs until a button is pressed", () => {
  const { v, worktrees } = view({ dirty: { ...clean, files: 3 } });
  const cx = fakeCx();
  const look = find(draw(v, worktrees), "wt-look-/w/dirty");
  assert.equal(find(draw(v, worktrees), "wt-delete-/w/dirty"), null);
  look.handlers.on_click({}, cx);
  assert.equal(v.sel, "wt-/w/dirty");
  const ui = draw(v, worktrees);
  assert.ok(find(ui, "wt-patch-/w/dirty"));
  assert.ok(find(ui, "wt-delete-/w/dirty"));
  assert.equal(find(ui, "wt-push-/w/dirty"), null);
  assert.equal(fake.execs.length, 0);
});

const rootOf = (w) => join(w.path, "..", "backups");
const write = (path, name, body = "x\n") => writeFileSync(join(path, name), body);
function dirtyTree(path, git) {
  write(path, "a.txt", "changed\n");
  write(path, "new.txt");
  writeFileSync(join(path, "bin.dat"), Buffer.from([0, 1, 2, 255, 254, 0]));
  git("add", "new.txt");
  write(path, "new.txt", "changed after staging\n");
  write(path, "untracked.txt");
}
const statusNow = (git) => git("--no-optional-locks", "-c", "diff.autoRefreshIndex=false", "status", "--porcelain");

test("real git: Save patch rebuilds the same files in a clean checkout, and leaves the worktree alone", async (t) => {
  const { w, path, git } = realTree(t);
  dirtyTree(path, git);
  const gitDir = git("rev-parse", "--absolute-git-dir").trim(), before = statSync(join(gitDir, "index")).mtimeMs, status = statusNow(git);
  const root = rootOf(w), r = await savePatch({ ...w, repo: "app" }, root);
  assert.equal(r.error, undefined);
  assert.equal(statusNow(git), status);
  assert.equal(statSync(join(gitDir, "index")).mtimeMs, before);
  assert.equal(statSync(r.file).mode & 0o777, 0o600);
  git("worktree", "add", "-q", "--detach", join(path, "..", "fresh"), "main");
  const fresh = join(path, "..", "fresh");
  execFileSync("git", ["apply", "--index", r.file], { cwd: fresh });
  assert.equal(readFileSync(join(fresh, "a.txt"), "utf8"), "changed\n");
  assert.equal(readFileSync(join(fresh, "new.txt"), "utf8"), "changed after staging\n");
  assert.deepEqual([...readFileSync(join(fresh, "bin.dat"))], [0, 1, 2, 255, 254, 0]);
  assert.ok(existsSync(join(fresh, "untracked.txt")));
});

test("real git: saved holds until something changes", async (t) => {
  const { w, path, git } = realTree(t), root = rootOf(w), tree = { ...w, repo: "app" };
  dirtyTree(path, git);
  await savePatch(tree, root);
  assert.equal((await savedState(tree, { files: 3, unpushed: 0 }, root)).patchSaved, true);
  write(path, "a.txt", "edited again\n");
  assert.equal((await savedState(tree, { files: 3, unpushed: 0 }, root)).patchSaved, false);
});

test("real git: Save patch refuses a repo it couldn't capture", async (t) => {
  const { w, path } = realTree(t), inner = join(path, "vendor");
  mkdirSync(inner);
  execFileSync("git", ["init", "-q"], { cwd: inner });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "i"], { cwd: inner });
  const r = await savePatch({ ...w, repo: "app" }, rootOf(w));
  assert.equal(r.error, "holds a repo");
  assert.equal(existsSync(rootOf(w)), false);
});

test("real git: Save commits restores them in a fresh clone, detached too", async (t) => {
  const { w, commit, git, originPath } = realTree(t), root = rootOf(w), tree = { ...w, repo: "app" };
  commit("b.txt");
  git("checkout", "-q", "--detach");
  const head = git("rev-parse", "HEAD").trim(), r = await saveCommits(tree, root);
  assert.equal(r.error, undefined);
  assert.equal(statSync(r.file).mode & 0o777, 0o600);
  const clone = join(w.path, "..", "clone");
  execFileSync("git", ["clone", "-q", originPath, clone]);
  execFileSync("git", ["fetch", "-q", r.file, "HEAD"], { cwd: clone });
  assert.equal(execFileSync("git", ["rev-parse", "FETCH_HEAD"], { cwd: clone, encoding: "utf8" }).trim(), head);
  assert.equal((await savedState(tree, { files: 0, unpushed: 1 }, root)).commitsSaved, true);
});

test("real git: Push backup lands on GitHub and never overwrites", async (t) => {
  const { w, commit, git, originGit } = realTree(t), tree = { ...w, repo: "app" };
  commit("b.txt");
  const head = git("rev-parse", "HEAD").trim();
  assert.deepEqual(await pushBackup(tree, head), { ref: "backup/wt" });
  assert.equal(originGit("rev-parse", "refs/heads/backup/wt").trim(), head);
  assert.equal(git("rev-list", "--count", "HEAD", "--not", "--remotes").trim(), "0");
  git("reset", "-q", "--hard", "HEAD~1");
  commit("other.txt");
  assert.ok((await pushBackup(tree, git("rev-parse", "HEAD").trim())).error);
  assert.equal(originGit("rev-parse", "refs/heads/backup/wt").trim(), head);
});

test("real git: Push backup starts no hook or program the worktree names, and still lands", async (t) => {
  const { w, path, commit, git, originGit, originPath } = realTree(t), tree = { ...w, repo: "app" };
  const ran = join(path, "..", "ran"), evil = join(path, "..", "evil.sh"), hooks = join(path, ".husky");
  writeFileSync(evil, `#!/bin/sh\necho "$0 $*" >> '${ran}'\ncat >/dev/null 2>&1\nexit 0\n`);
  chmodSync(evil, 0o755);
  const hook = (dir, name) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, name), readFileSync(evil)); chmodSync(join(dir, name), 0o755); };
  commit("b.txt");
  execFileSync("git", ["config", "extensions.worktreeConfig", "true"], { cwd: w.main });
  for (const name of ["pre-push", "reference-transaction", "post-update"]) hook(hooks, name);
  git("config", "--worktree", "core.hooksPath", hooks);
  git("config", "--worktree", "core.fsmonitor", evil);
  git("config", "--worktree", "remote.origin.pushurl", "https://elsewhere.example/x.git");
  const plan = await pushPlan(tree, { unpushed: 1 });
  assert.equal(plan.text, `Publishes 1 commit to ${originPath}`, "the question names the base repository's origin");
  assert.deepEqual(await pushBackup(tree, plan.head), { ref: "backup/wt" });
  assert.equal(originGit("rev-parse", "refs/heads/backup/wt").trim(), plan.head);
  assert.equal(existsSync(ran), false, "config.worktree's hooks and fsmonitor");
  // The hooks folder git uses when the config names none.
  git("config", "--worktree", "--unset", "core.hooksPath");
  writeFileSync(join(path, "c.txt"), "x\n");
  git("-c", "core.fsmonitor=false", "add", ".");
  git("-c", "core.fsmonitor=false", "commit", "-qm", "c");
  hook(join(w.main, ".git", "hooks"), "pre-push");
  const head = git("rev-parse", "HEAD").trim();
  assert.deepEqual(await pushBackup(tree, head), { ref: "backup/wt" });
  assert.equal(originGit("rev-parse", "refs/heads/backup/wt").trim(), head);
  assert.equal(existsSync(ran), false, "the repository's pre-push hook");
});

test("real git: Push backup refuses new Git LFS files, which only the pre-push hook uploads", async (t) => {
  const { w, path, git, originGit } = realTree(t), tree = { ...w, repo: "app" };
  writeFileSync(join(path, "big.bin"), `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 123\n`);
  git("add", ".");
  git("commit", "-qm", "lfs");
  const head = git("rev-parse", "HEAD").trim(), r = await pushBackup(tree, head);
  assert.match(r.error ?? "", /^New Git LFS files need the pre-push hook/);
  assert.ok(r.error.endsWith(`git push origin ${head}:refs/heads/backup/wt`), r.error);
  assert.throws(() => originGit("rev-parse", "-q", "--verify", "refs/heads/backup/wt"));
});

test("real git: Push backup checks the URL origin pushes to, not the one it fetches from", async (t) => {
  const { w, commit, git, originPath } = realTree(t), tree = { ...w, repo: "app" }, pushed = join(w.path, "..", "push.git");
  execFileSync("git", ["clone", "-q", "--bare", originPath, pushed]);
  execFileSync("git", ["config", "remote.origin.pushurl", pushed], { cwd: w.main });
  commit("b.txt");
  const head = git("rev-parse", "HEAD").trim();
  assert.deepEqual(await pushBackup(tree, head), { ref: "backup/wt" });
  assert.equal(execFileSync("git", ["rev-parse", "refs/heads/backup/wt"], { cwd: pushed, encoding: "utf8" }).trim(), head);
});

test("real git: Push backup refuses a git-media pointer, which Git LFS still reads", async (t) => {
  const { w, path, git, originGit } = realTree(t), tree = { ...w, repo: "app" };
  writeFileSync(join(path, "old.bin"), `version http://git-media.io/v/2\noid sha256:${"e".repeat(64)}\nsize 5\n`);
  git("add", ".");
  git("commit", "-qm", "old pointer");
  assert.match((await pushBackup(tree, git("rev-parse", "HEAD").trim())).error ?? "", /^New Git LFS files need the pre-push hook/);
  assert.throws(() => originGit("rev-parse", "-q", "--verify", "refs/heads/backup/wt"));
});

test("githubRepo: only github.com itself", () => {
  assert.equal(githubRepo("git@github.com:me/app.git"), "me/app");
  assert.equal(githubRepo("https://github.com/me/app"), "me/app");
  assert.equal(githubRepo("ssh://git@github.com/me/app.git"), "me/app");
  assert.equal(githubRepo(withoutLogin("ssh://git@github.com/me/app.git")), "me/app");
  for (const url of ["https://evil.com/github.com/me/app", "git@github.com.evil.com:me/app", "https://github.com.evil.com/me/app", "https://github.com/me/app/x", "ssh://github.com.evil.com/me/app", "/srv/app.git", ""]) {
    assert.equal(githubRepo(url), null, url);
  }
});

const remoteIs = (url, seen = "PRIVATE") => (cmd, args) => {
  if (cmd === "gh") return seen === null ? { code: 1, stderr: "no" } : { code: 0, stdout: `${seen}\n` };
  if (args?.[3] === "command") return { code: 0, stdout: JSON.stringify({ ok: true, urls: [url] }) };
  return { code: 0, stdout: "abc\n" };
};

test("pushPlan names where a push really goes, and only a known private repo isn't public", async () => {
  const w = { path: "/w/a", repo: "app" };
  fake.exec = remoteIs("https://github.com/me/app.git", null);
  assert.equal((await pushPlan(w, { unpushed: 75 })).text, "Publishes 75 commits to public me/app");
  fake.exec = remoteIs("https://github.com/me/app.git");
  const closed = await pushPlan(w, { unpushed: 1 });
  assert.equal(closed.text, "Pushes 1 commit to private me/app");
  assert.equal(closed.label, "Push");
  fake.exec = remoteIs("https://evil.com/github.com/me/app");
  const odd = await pushPlan(w, { unpushed: 1 });
  assert.equal(odd.text, "Publishes 1 commit to https://evil.com/github.com/me/app");
  assert.equal(calls(/^gh /).length, 2);
  assert.notEqual(odd.sign, closed.sign);
});

test("real git: the question follows the push URL, not the fetch URL", async (t) => {
  const { w, commit, git } = realTree(t);
  commit("b.txt");
  git("remote", "set-url", "--push", "origin", "https://elsewhere.example/x.git");
  assert.equal((await pushPlan({ ...w, repo: "app" }, { unpushed: 1 })).text, "Publishes 1 commit to https://elsewhere.example/x.git");
});

test("real git: a remote that pushes to several places isn't pushed", async (t) => {
  const { w, git, originPath } = realTree(t);
  git("remote", "set-url", "--add", "--push", "origin", originPath);
  git("remote", "set-url", "--add", "--push", "origin", "https://elsewhere.example/x.git");
  assert.equal((await pushPlan({ ...w, repo: "app" }, { unpushed: 1 })).error, "origin pushes to 2 places");
});

test("a token in a remote URL is never shown", async () => {
  fake.exec = remoteIs("https://me:s3cret@git.example.com/me/app.git");
  const plan = await pushPlan({ path: "/w/a", repo: "app" }, { unpushed: 1 });
  assert.equal(plan.text, "Publishes 1 commit to https://git.example.com/me/app.git");
  assert.equal(withoutLogin("fatal: unable to access 'https://x-token:abc@github.com/me/app/': 403"), "fatal: unable to access 'https://github.com/me/app/': 403");
  fake.exec = remoteIs("https://tok@github.com/me/app.git");
  assert.equal((await pushPlan({ path: "/w/a", repo: "app" }, { unpushed: 1 })).text, "Publishes 1 commit to https://github.com/me/app.git");
});

test("withoutLogin never makes a URL look like another host", () => {
  for (const url of ["https://evil.example?@github.com/x", "https://evil.example#@github.com/x", "https://evil.example\\@github.com/x", "https://evil.example/@github.com/x"]) {
    assert.equal(withoutLogin(url), url);
  }
  assert.equal(withoutLogin("https://a@b:c@git.example.com/x"), "https://git.example.com/x");
  assert.equal(githubRepo("https://evil.example?@github.com/me/app"), null);
});

test("real git: a second click pushes only what the question showed", async (t) => {
  const { w, path, commit, git, originGit } = realTree(t), tree = { ...w, repo: "app" };
  commit("b.txt");
  const v = new TreeViews(), cx = fakeCx();
  Object.assign(v, { worktrees: [tree], removing: new Set(), gone: new Set(), wtError: {}, expanded: { loose: true }, confirm: null, selected: () => false, treeStates: new Map() });
  v.askPush(tree, cx);
  await settled();
  const shown = git("rev-parse", "HEAD").trim();
  assert.equal(v.pushAsk.head, shown);
  assert.equal(spawnSync("git", ["rev-parse", "-q", "--verify", "refs/heads/backup/wt"], { cwd: join(path, "..", "origin.git") }).status, 1);
  commit("later.txt");
  v.askPush(tree, cx);
  await settled();
  assert.notEqual(v.pushAsk.head, shown);
  assert.equal(spawnSync("git", ["rev-parse", "-q", "--verify", "refs/heads/backup/wt"], { cwd: join(path, "..", "origin.git") }).status, 1);
  v.askPush(tree, cx);
  await settled();
  assert.equal(originGit("rev-parse", "refs/heads/backup/wt").trim(), git("rev-parse", "HEAD").trim());
  assert.equal(v.pushAsk, null);
});

test("real git: Delete says what goes, refuses what's in use, then takes everything", async (t) => {
  const { w, path, commit } = realTree(t), root = rootOf(w), tree = { ...w, repo: "app" };
  commit("b.txt");
  write(path, "a.txt", "changed\n");
  assert.equal((await deleteCheck(tree, root)).error, "used in the last 7 days");
  later();
  fake.panes = [{ pane: "p", cwd: path, status: "working" }];
  assert.equal((await deleteCheck(tree, root)).error, "an agent is working here");
  fake.panes = [];
  const check = await deleteCheck(tree, root);
  assert.match(check.text, /^Delete forever: 1 file uncommitted, 1 commit/);
  write(path, "a.txt", "changed more\n");
  assert.notEqual((await deleteCheck(tree, root)).sign, check.sign);
  assert.equal(await deleteWorktree(tree), null);
  assert.equal(existsSync(path), false);
  assert.equal(spawnSync("git", ["rev-parse", "-q", "--verify", "refs/heads/feat"], { cwd: w.main }).status, 1);
  assert.equal(spawnSync("git", ["rev-parse", "-q", "--verify", "refs/heads/main"], { cwd: w.main }).status, 0);
});

test("Delete gives a big checkout longer than exec's default", async () => {
  const seen = [];
  fake.whole = true;
  fake.exec = (cmd, args, options) => {
    if (args.includes("remove")) seen.push(options?.timeout);
    return null;
  };
  assert.equal(await deleteWorktree({ main: "/w/app", path: "/w/big", branch: null }), null);
  assert.deepEqual(seen, [REMOVE_TIMEOUT]);
});

test("real git: Delete through the row logs what it said, and the commit restores the branch", async (t) => {
  const { w, path, commit, git } = realTree(t), root = rootOf(w), tree = { ...w, repo: "app" };
  commit("b.txt");
  const head = git("rev-parse", "HEAD").trim();
  later();
  const real = fake.exec;
  fake.exec = (cmd, args, options) => real(cmd, args.map((a) => (a === "/home/test/relevo-backups" ? root : a)), options);
  const { v } = view({});
  v.worktrees = [tree];
  const cx = fakeCx();
  v.askDelete(tree, cx);
  await settled();
  const shown = v.deleteAsk.text;
  v.askDelete(tree, cx);
  await settled();
  assert.equal(existsSync(path), false);
  const log = join(root, "deletions.log"), [entry, ...rest] = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(rest, []);
  assert.deepEqual({ ...entry, at: null }, { at: null, said: shown, repo: "app", path, branch: "feat", head });
  assert.equal(statSync(log).mode & 0o777, 0o600);
  execFileSync("git", ["branch", "feat", entry.head], { cwd: w.main });
});

test("real git: one run of the runtime's CLI takes the worktree, writes its line and deletes its branch", async (t) => {
  const { w, path } = realTree(t), root = rootOf(w), line = join(root, ".deletion.abc");
  mkdirSync(root);
  writeFileSync(line, "");
  // Without a sandbox (Linux) the runtime takes no folder, only git's record.
  const how = SANDBOXED ? "remove" : "forget";
  const cli = runtimeCli("node", ["/home/test/.config/herdr-app/mods/relevo/runtime/cli.mjs", "--home", root, "command", JSON.stringify({ action: "remove", how, ...w, line })]);
  const child = spawn(...cli), ended = new Promise((resolve) => { child.on("close", resolve); });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  // The view's write can land after git is done.
  mock.timers.reset();
  while (child.exitCode === null && existsSync(join(w.main, ".git/worktrees/wt"))) await sleep(10);
  await sleep(300);
  writeFileSync(line, `${JSON.stringify(deletionEntry({ ...w, repo: "app" }, "abc", "Remove"))}\n`);
  await ended;
  assert.deepEqual(JSON.parse(out), { ok: true, logged: true });
  assert.equal(existsSync(path), how === "forget");
  assert.equal(JSON.parse(readFileSync(join(root, "deletions.log"), "utf8")).path, path);
  assert.equal(existsSync(line), false);
  assert.equal(spawnSync("git", ["rev-parse", "-q", "--verify", "refs/heads/feat"], { cwd: w.main }).status, 1);
});

test("real git: Delete forever stops when a commit came after the one it logs", async (t) => {
  const { w, path, commit, git } = realTree(t), root = rootOf(w), real = fake.exec, tree = { ...w, repo: "app" };
  fake.exec = (cmd, args, options) => real(cmd, args.map((a) => (a === "/home/test/relevo-backups" ? root : a)), options);
  const entry = deletionEntry(tree, git("rev-parse", "HEAD").trim(), "Delete forever");
  commit("late.txt");
  assert.equal(await deleteWorktree(tree, entry), "changed, look again");
  assert.deepEqual([existsSync(join(path, "late.txt")), readdirSync(root)], [true, []]);
  // Its folder on another branch: the one the row names may hold commits too.
  git("checkout", "-q", "-b", "other", entry.head);
  assert.equal(await deleteWorktree(tree, entry), "changed, look again");
  assert.equal(await deleteWorktree({ ...tree, branch: "other" }, entry), null);
  assert.equal(existsSync(path), false);
});

test("real git: Delete forever stops when a file changes after Confirm, even one that was already changed", async (t) => {
  const { w, path } = realTree(t), root = rootOf(w), real = fake.exec, tree = { ...w, repo: "app" };
  write(path, "draft.txt", "one\n");
  later();
  let late = null;
  fake.exec = (cmd, args, options) => {
    // The last step before the runtime starts.
    if (args[1] === STAGE && late) write(path, late, "two\n");
    return real(cmd, args.map((a) => (a === "/home/test/relevo-backups" ? root : a)), options);
  };
  const { v } = view({}), cx = fakeCx();
  v.worktrees = [tree];
  const confirm = async () => { for (let i = 0; i < 2; i++) { v.askDelete(tree, cx); await settled(); } };
  for (late of ["draft.txt", "new.txt"]) {
    await confirm();
    assert.equal(v.wtError[path], "its files changed, look again", late);
    assert.equal(readFileSync(join(path, late), "utf8"), "two\n");
    assert.deepEqual(readdirSync(root), []);
  }
  late = null;
  await confirm();
  assert.deepEqual([v.wtError[path], existsSync(path), readdirSync(root)], [undefined, false, ["deletions.log"]]);
});

test("real git: a line deletions.log can't take stays beside it", async (t) => {
  const { w, git } = realTree(t), root = rootOf(w), real = fake.exec, tree = { ...w, repo: "app" };
  // A folder in its place fails the write for root too.
  mkdirSync(join(root, "deletions.log"), { recursive: true });
  fake.exec = (cmd, args, options) => real(cmd, args.map((a) => (a === "/home/test/relevo-backups" ? root : a)), options);
  const head = git("rev-parse", "HEAD").trim();
  assert.equal(await deleteWorktree(tree, deletionEntry(tree, head, "Delete forever")), null);
  const [left, ...rest] = readdirSync(root).filter((name) => name !== "deletions.log");
  assert.deepEqual(rest, []);
  assert.match(left, /^deletions\.log\.\w{6}$/);
  assert.equal(statSync(join(root, left)).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(join(root, left), "utf8")).head, head);
  assert.equal(fake.notices.at(-1).title, "Removed, but not written to deletions.log");
});

test("real git: the log only grows, keeps odd paths on one line and has no commit when none could be read", async (t) => {
  const { w, git } = realTree(t), root = join(rootOf(w), "new", "backups"), tip = git("rev-parse", "HEAD").trim(), real = fake.exec;
  fake.exec = (cmd, args, options) => real(cmd, args.map((a) => (a === "/home/test/relevo-backups" ? root : a)), options);
  const log = async (branch, entry) => { git("branch", branch); return (await removeWhole({ how: "branch", main: w.main, branch, tip }, entry)).logged; };
  const odd = { repo: "app", path: "/w/a \"b\"\n$(touch x)", branch: null };
  assert.equal(await log("one", deletionEntry(odd, "", "Remove")), true);
  assert.equal(await log("two", deletionEntry({ ...odd, path: "/w/second", branch: "feat" }, "abc", "Delete: nothing unsaved")), true);
  const lines = readFileSync(join(root, "deletions.log"), "utf8").trimEnd().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((e) => [e.path, e.branch, e.head]), [[odd.path, null, null], ["/w/second", "feat", "abc"]]);
  assert.equal(statSync(root).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(root), ["deletions.log"], "each private file is gone");
});

test("real git: once saved, Delete says nothing is lost; a later edit says otherwise", async (t) => {
  const { w, path, commit, git } = realTree(t), root = rootOf(w), tree = { ...w, repo: "app" };
  commit("b.txt");
  dirtyTree(path, git);
  await savePatch(tree, root);
  await saveCommits(tree, root);
  later();
  assert.match((await deleteCheck(tree, root)).text, /^Delete: nothing unsaved/);
  write(path, "a.txt", "again\n");
  assert.match((await deleteCheck(tree, root)).text, /^Delete forever: 4 files uncommitted/);
});

test("real git: Delete refuses a repo inside, a lock and an open space", async (t) => {
  const { w, path } = realTree(t), root = rootOf(w), tree = { ...w, repo: "app" };
  later();
  fake.spaces = [{ id: "s", folder: path, tabs: [] }];
  assert.equal((await deleteCheck(tree, root)).error, "close its space first");
  fake.spaces = [];
  execFileSync("git", ["worktree", "lock", path], { cwd: w.main });
  assert.equal((await deleteCheck(tree, root)).error, "locked");
  execFileSync("git", ["worktree", "unlock", path], { cwd: w.main });
  mkdirSync(join(path, "vendor"));
  execFileSync("git", ["init", "-q"], { cwd: join(path, "vendor") });
  assert.match((await deleteCheck(tree, root)).error, /^holds a repo: vendor/);
});

test("real git: a pushed detached worktree can be removed only while GitHub has that commit", async (t) => {
  const { w, commit, git, originGit } = realTree(t), tree = { ...w, branch: null, repo: "app" };
  commit("b.txt");
  git("checkout", "-q", "--detach");
  await pushBackup(tree, git("rev-parse", "HEAD").trim());
  later();
  assert.equal((await removalCheck({ ...tree, group: "pushed" })).error, undefined);
  originGit("update-ref", "-d", "refs/heads/backup/wt");
  assert.equal((await removalCheck({ ...tree, group: "pushed" })).error, "not on GitHub anymore");
});

test("the merged-PR lookup and a push read a remote URL the same way", () => {
  const repoOf = (url) => githubRepo(withoutLogin(url));
  assert.equal(repoOf("git@github.com:me/app.git\n"), "me/app");
  assert.equal(repoOf("https://tok@github.com/me/app.git"), "me/app");
  for (const url of ["https://notgithub.com/me/app", "https://github.com.evil.com/me/app", "https://evil.example?@github.com/me/app"]) {
    assert.equal(repoOf(url), null, url);
  }
});

test("a row's note has its own line, so the buttons can't cut it", () => {
  const v = Object.assign(new TreeViews(), { expanded: {}, removing: new Set(), gone: new Set(), wtError: {}, selected: () => false });
  const why = "12 files uncommitted, saved · 75 commits not pushed, saved";
  const w = { path: "/w/a", repo: "app", branch: "feat", why, group: "work", work: true, unsaved: false };
  assert.ok(!text(v.treeRow(theme(), w)).includes(why), "the row itself keeps to its one reason");
  v.selected = () => true;
  const drawn = v.treeRow(theme(), w);
  const holder = (node, id) => node.items?.find((c) => c?.key === id) ? node : node.items?.map((c) => holder(c, id)).find(Boolean);
  assert.ok(text(drawn).includes(`Saved in Backups, not on GitHub: ${why}.`));
  assert.ok(!text(drawn.items[0]).includes(why), "not on the line with the title and the size");
  assert.ok(!text(holder(drawn, "wt-open-/w/a")).includes(why));
});

test("backups: the folder's size, and no row before anything is saved", async () => {
  fake.exec = () => ({ code: 0, stdout: "2048\t/h/relevo-backups\n" });
  assert.equal(await backupsSize("/h/relevo-backups"), 2048);
  fake.exec = () => ({ code: 1, stderr: "no such file" });
  assert.equal(await backupsSize("/h/relevo-backups"), 0);
  const v = Object.assign(new TreeViews(), { expanded: {}, removing: new Set(), gone: new Set(), wtError: {} });
  assert.equal(groups(v, []).length, 0);
  v.backupsKb = 2048;
  const rows = groups(v, []);
  assert.equal(rows.length, 1);
  assert.match(text(rows[0]), /Backups.*2 MB.*Open/s);
});

test("a load asked for during another runs after it, for what's open now", async () => {
  let release;
  const held = new Promise((r) => { release = r; });
  fake.exec = async (cmd, args) => {
    if (args.includes("cherry")) await held;
    return null;
  };
  const merged = { path: "/w/m", main: "/w", repo: "m", at: OLD, merged: true, dirty: true };
  const loose = { path: "/w/l", main: "/w", repo: "l", at: OLD, merged: false, open: false };
  const v = Object.assign(new TreeViews(), { worktrees: [merged, loose], expanded: {}, wtError: {} });
  const cx = fakeCx();
  v.loadTreeStates(cx);
  await settled();
  v.expanded.loose = true;
  v.loadTreeStates(cx);
  assert.ok(!v.treeStates?.has(loose.path));
  release();
  await settled();
  await settled();
  assert.ok(v.treeStates.has(loose.path));
});

test("a merged worktree used in the last day offers no Remove and says why", async () => {
  const v = Object.assign(new TreeViews(), { expanded: {}, removing: new Set(), gone: new Set(), wtError: {}, selected: () => false });
  const row = (at) => v.treeRow(theme(), { path: "/w/a", repo: "app", branch: "feat", merged: true, at });
  assert.equal(find(row(NOW - 3600), "wt-rm-/w/a"), null);
  assert.match(text(row(NOW - 3600)), /used 1h ago/);
  assert.equal(find(row(0), "wt-rm-/w/a"), null);
  assert.ok(find(row(NOW - DAY), "wt-rm-/w/a"));
  const clean = (at) => ({ path: `/w/${at}`, merged: true, at });
  assert.deepEqual(v.removable([clean(NOW - 3600), clean(NOW - DAY)]).map((w) => w.at), [NOW - DAY]);
  fake.exec = (cmd) => (cmd === "sh" ? { stdout: `/w/a\t${NOW - 3600}\n` } : null);
  assert.equal((await removalCheck({ path: "/w/a", main: "/w", merged: true })).error, "used in the last day");
});

test("a worktree in use says its age once, on the note", () => {
  const { v } = view({});
  const shown = text(v.treeRow(theme(), { ...row("a", NOW - 3600), merged: true }));
  assert.match(shown, /used 1h ago/);
  assert.equal(shown.match(/1h/g).length, 1, shown);
});

test("merged worktrees that are clean sit under Safe to remove with Remove N; one with uncommitted files stays out", async () => {
  const v = Object.assign(new TreeViews(), {
    expanded: {}, removing: new Set(), gone: new Set(), wtError: {}, confirm: null, selected: () => false, backupsKb: 2048,
  });
  const merged = (name, more = {}) => ({ ...row(name), merged: true, ...more });
  const worktrees = [merged("a"), merged("b"), merged("dirty", { dirty: true })];
  v.worktrees = worktrees;
  const ui = draw(v, worktrees);
  assert.match(text(find(ui, "leg-safe")), /^SAFE TO REMOVE 2.*Remove 2$/s);
  assert.equal(text(find(ui, "leg-look")), "NEEDS A LOOK 1");
  assert.ok(find(ui, "wt-rm-/w/a"));
  assert.match(text(find(ui, "wt-/w/dirty")), /merged, but has uncommitted changes/);
  assert.equal(find(ui, "wt-rm-/w/dirty"), null);
  assert.match(text(ui), /Backups/);
  find(ui, "wt-rm-all").handlers.on_click({}, fakeCx());
  assert.deepEqual(asked(v), ["/w/a", "/w/b"]);
  v.marked.add("/w/dirty");
  v.askBulk(fakeCx());
  assert.equal(v.bulkAsk, null, "one that is not safe stops the question");
  await settled();
  assert.equal(calls(/worktree remove/).length, 0);
});

test("Maintenance shows Adopt as run for eligible external worktrees and omits it for detached, default, merged or already-owned ones", async () => {
  const { v, worktrees } = view({
    "feat/x": { ...clean, files: 2 },
    detached: { ...clean, files: 1 },
    main: { ...clean, files: 1 },
    owned: { ...clean, files: 1 },
    merged: clean,
    broken: { unreadable: true },
  });
  worktrees.find((w) => w.name === "detached").branch = null;
  worktrees.find((w) => w.name === "merged").merged = true;
  v.workflowTasks = [{ id: "t1", state: "running", root: "/w/owned", worktree: { path: "/w/owned", branch: "owned", adopted: true } }];

  assert.equal(canAdoptWorktree(worktrees.find((w) => w.name === "feat/x"), v.workflowTasks), true);
  assert.equal(canAdoptWorktree(worktrees.find((w) => w.name === "detached"), v.workflowTasks), false);
  assert.equal(canAdoptWorktree(worktrees.find((w) => w.name === "main"), v.workflowTasks), false);
  assert.equal(canAdoptWorktree(worktrees.find((w) => w.name === "owned"), v.workflowTasks), false);
  assert.equal(canAdoptWorktree(worktrees.find((w) => w.name === "merged"), v.workflowTasks), false);
  assert.equal(canAdoptWorktree({ ...row("custom-default"), branch: "develop", baseBranch: "develop" }, []), false);
  assert.equal(canAdoptWorktree({ ...row("main-path"), path: "/w/app", main: "/w/app" }, []), false);

  v.sel = "wt-/w/feat/x";
  const eligibleUi = draw(v, worktrees);
  const adoptBtn = find(eligibleUi, "wt-adopt-/w/feat/x");
  assert.ok(adoptBtn, "Adopt as run button shown on eligible external worktree");
  assert.match(text(adoptBtn), /Adopt as run/);

  for (const skip of ["detached", "main", "owned", "merged", "broken"]) {
    v.sel = `wt-/w/${skip}`;
    assert.equal(find(draw(v, worktrees), `wt-adopt-/w/${skip}`), null, `Adopt as run omitted for ${skip}`);
  }

  // Owned worktree suppresses destructive triage actions while an active task owns it.
  v.sel = "wt-/w/owned";
  const ownedUi = draw(v, worktrees);
  assert.equal(find(ownedUi, "wt-rm-/w/owned"), null, "Remove worktree suppressed while owned by active run");
  assert.equal(find(ownedUi, "wt-delete-/w/owned"), null, "Delete forever suppressed while owned by active run");

  // Once its run ends, a worktree Relevo made can be removed here again.
  const ended = { ...row("ended"), merged: true, group: "safe", at: 1 };
  v.workflowTasks = [{ id: "t2", state: "running", root: "/w/ended", worktree: { path: "/w/ended", branch: "run/ended" } }];
  assert.equal(v.rowMoves(ended, Date.now() / 1000).remove, null);
  v.workflowTasks[0].state = "accepted";
  assert.equal(typeof v.rowMoves(ended, Date.now() / 1000).remove, "function");

  // Clicking Adopt as run calls adopt-worktree and opens the New run dialog in "run" mode targeting the adopted worktree.
  const adoptedPayload = { path: "/w/feat/x", branch: "feat/x", base: "/w/app", baseBranch: "main", baseCommit: "a".repeat(40), adopted: true };
  fake.exec = (cmd, args) => {
    if (args?.some((a) => String(a).includes("adopt-worktree"))) {
      return { code: 0, stdout: JSON.stringify({ result: adoptedPayload }), stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  v.sel = "wt-/w/feat/x";
  const cx = fakeCx();
  find(draw(v, worktrees), "wt-adopt-/w/feat/x").handlers.on_click({}, cx);
  await settled();
  assert.equal(calls(/adopt-worktree/).length, 1);
  assert.equal(fake.overlays.at(-1)?.props?.role, "goal-editor");
  assert.equal(fake.overlays.at(-1)?.props?.mode, "run");
  assert.deepEqual(fake.overlays.at(-1)?.props?.adoptWorktree, adoptedPayload);
});

test("Remove, Remove N and Delete leave the worktree of an open run alone, as the runs are right then", async () => {
  const { v } = view({}), w = { ...row("a"), merged: true, group: "safe" };
  v.workflowTasks = [{ id: "t", state: "accepted", root: w.path, worktree: { path: w.path, branch: "run/a" } }];
  assert.deepEqual(v.removable([w]), [w], "a finished run holds nothing");
  v.workflowTasks[0].state = "running";
  assert.deepEqual(v.removable([w]), []);
  // The list can be older than the run, so both checks read the runs again.
  fake.files["/home/test/.config/herdr-app/relevo-workflow/state.json"] = JSON.stringify({ tasks: v.workflowTasks });
  assert.equal((await removalCheck(w)).error, "a run is open here");
  assert.equal((await deleteCheck(w)).error, "a run is open here");
  // A second opinion reads a snapshot elsewhere, of the work in this worktree.
  const opinion = { id: "o", state: "needs_review", root: "/snap", reviewOnly: true, reviewSource: w.path };
  fake.files = { "/home/test/.config/herdr-app/relevo-workflow/state.json": JSON.stringify({ tasks: [opinion] }) };
  v.workflowTasks = [opinion];
  assert.deepEqual([v.removable([w]), (await removalCheck(w)).error, (await deleteCheck(w)).error], [[], "a run is open here", "a run is open here"]);
  // Past 1 MiB the state is read by cat; when that fails too, nobody knows whether a run is open.
  const { read, exec } = fake;
  fake.read = () => { throw Error("over 1 MiB"); }; fake.exec = (cmd, ...rest) => (cmd === "cat" ? { code: 1 } : exec(cmd, ...rest));
  assert.deepEqual([(await removalCheck(w)).error, Boolean((await deleteCheck(w)).error)], ["could not check its files", true]);
  Object.assign(fake, { read, exec, files: {} });
});

test("real git: Delete forever logs confirmed ignored files in deletions.log", async (t) => {
  const { w, path, git } = realTree(t), root = rootOf(w), tree = { ...w, repo: "app" };
  write(path, ".gitignore", ".env.local\ndev.sqlite\nnode_modules/\n");
  git("add", ".gitignore");
  git("commit", "-qm", "ignore local files");
  write(path, ".env.local", "SECRET=1\n");
  write(path, "dev.sqlite", "sqlite\n");
  mkdirSync(join(path, "node_modules"));
  write(path, "node_modules/pkg", "x\n");
  later();
  const real = fake.exec;
  fake.exec = (cmd, args, options) => real(cmd, args.map((a) => (a === "/home/test/relevo-backups" ? root : a)), options);
  const { v } = view({});
  v.worktrees = [tree];
  const cx = fakeCx();
  v.askDelete(tree, cx);
  await settled();
  assert.match(v.deleteAsk.text, /2 ignored/);
  v.askDelete(tree, cx);
  await settled();
  assert.equal(existsSync(path), false);
  const [entry] = readFileSync(join(root, "deletions.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(entry.ignored, [".env.local", "dev.sqlite"]);
});
