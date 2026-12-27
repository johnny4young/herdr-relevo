// What the rows without a space offer, by what removing one would lose.
import "./fake/register.mjs";
import { test, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { Buffer } from "node:buffer";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fake, resetFake, calls, runtimeCli, theme } from "./fake/herdr.mjs";
import { fakeCx, find, flush, text } from "./fake/ui.mjs";
import { actionsOf, canAdoptWorktree, groupOf, whyOf, sizeOf } from "../lib/trees.js";
import { STAGE_ENTRY_SCRIPT } from "../lib/deletion-log.js";
import { githubRepo, withoutLogin } from "../lib/git.js";
import { forgetWorktreeAction, removeWorktreeAction } from "../runtime/remove.mjs";

const { TreeViews } = await import("../inbox-trees.js");
const { REMOVE_CLI_TIMEOUT, removalCheck, removeWorktree, treeState } = await import("../worktrees.js");
const { backupsSize, deleteCheck, deleteWorktree, logRemoval, pushBackup, pushPlan, savedState, saveCommits, savePatch } = await import("../worktree-actions.js");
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
    const r = spawnSync(...runtimeCli(cmd, args), { cwd: options?.cwd, encoding: "utf8" });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  fake.read = (file) => { try { return readFileSync(file, "utf8"); } catch { return null; } };
  fake.write = (file, body, expected) => {
    let cur = null;
    try { cur = readFileSync(file, "utf8"); } catch { cur = null; }
    if (cur !== expected) throw Error(`${file} changed`);
    writeFileSync(file, body);
  };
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
  for (const url of ["https://evil.com/github.com/me/app", "git@github.com.evil.com:me/app", "https://github.com.evil.com/me/app", "https://github.com/me/app/x", "/srv/app.git", ""]) {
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
  fake.exec = (_cmd, args, options) => {
    if (args.some((a) => a.includes('"remove-worktree"'))) {
      seen.push(options?.timeout);
      return { code: 0, stdout: '{"ok":true}\n', stderr: "" };
    }
    return null;
  };
  assert.equal(await deleteWorktree({ main: "/w/app", path: "/w/big", branch: null }), null);
  assert.deepEqual(seen, [REMOVE_CLI_TIMEOUT]);
});

test("real git: Delete through the row logs what it said, and the commit restores the branch", async (t) => {
  const { w, path, commit, git } = realTree(t), root = rootOf(w), tree = { ...w, repo: "app" };
  commit("b.txt");
  const head = git("rev-parse", "HEAD").trim();
  later();
  const real = fake.exec;
  fake.exec = (cmd, args, options) => real(cmd, args.map((a) => a.replaceAll("/home/test/relevo-backups", root)), options);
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

test("real git: the log only grows, keeps odd paths on one line and has no commit when none could be read", async (t) => {
  const { w } = realTree(t), root = join(rootOf(w), "new", "backups");
  const odd = { repo: "app", path: "/w/a \"b\"\n$(touch x)", branch: null };
  assert.equal(await logRemoval(odd, "", "Remove", root), true);
  assert.equal(await logRemoval({ ...odd, path: "/w/second", branch: "feat" }, "abc", "Delete: nothing unsaved", root), true);
  const lines = readFileSync(join(root, "deletions.log"), "utf8").trimEnd().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((e) => [e.path, e.branch, e.head]), [[odd.path, null, null], ["/w/second", "feat", "abc"]]);
  assert.equal(statSync(root).mode & 0o777, 0o700);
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
  fake.exec = (cmd, args, options) => real(cmd, args.map((a) => a.replaceAll("/home/test/relevo-backups", root)), options);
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

test("real git: closing the view while Remove runs finishes removal, deletions.log (0600), branch delete, and temp cleanup without leaking ignored files in argv", async (t) => {
  const { w, path } = realTree(t), root = rootOf(w);
  const bigIgnored = Array.from({ length: 850 }, (_, i) => `secrets/secret-item-${String(i).padStart(4, "0")}-with-long-name-for-budget.env`);
  const tree = { ...w, repo: "app", ignored: bigIgnored };
  const realTmp = realpathSync(tmpdir());
  const beforeTmp = new Set(readdirSync(realTmp).filter((n) => n.startsWith("relevo-del.")));
  const real = fake.exec;
  const cx = fakeCx();
  const seenArgv = [];
  let childExit = null;
  fake.exec = (cmd, args, options) => {
    const mapped = args.map((a) => a.replaceAll("/home/test/relevo-backups", root));
    const [bin, runArgs] = runtimeCli(cmd, mapped);
    const isRemovalCli = runArgs[0]?.endsWith("/runtime/cli.mjs") && runArgs.some((a) => a.includes('"remove-worktree"'));
    const isLegacyRemove = mapped.includes("remove") && mapped.includes("worktree");
    if (isRemovalCli || isLegacyRemove) {
      seenArgv.push([bin, ...runArgs].join(" "));
      let resolveExit;
      childExit = new Promise((resolve) => { resolveExit = resolve; });
      const p = new Promise((resolve) => {
        const child = spawn(bin, runArgs, { cwd: options?.cwd });
        let stdout = "", stderr = "";
        child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
        child.stdout.on("data", (d) => { stdout += d; });
        child.stderr.on("data", (d) => { stderr += d; });
        child.on("close", (code) => {
          resolveExit();
          resolve({ code: code ?? 1, stdout, stderr });
        });
      });
      cx.dispose();
      return p;
    }
    return real(cmd, mapped, options);
  };
  const { v } = view({});
  v.worktrees = [tree];
  cx.spawn((taskCx) => v.removeOne(tree, taskCx));
  for (let i = 0; i < 40 && !childExit; i++) await flush();
  assert.ok(childExit, "removal process spawned");
  await childExit;
  assert.equal(existsSync(path), false, "worktree removed on disk");
  assert.equal(spawnSync("git", ["rev-parse", "-q", "--verify", "refs/heads/feat"], { cwd: w.main }).status, 1, "branch deleted");
  const log = join(root, "deletions.log");
  assert.ok(existsSync(log), "deletions.log written");
  assert.equal(statSync(log).mode & 0o777, 0o600);
  const [entry] = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(entry.path, path);
  assert.ok(Array.isArray(entry.ignored) && entry.ignored.length > 100);
  assert.ok(seenArgv.every((a) => !a.includes("secret-item-0000")), "ignored filenames never appear in CLI argv");
  const afterTmp = readdirSync(realTmp).filter((n) => n.startsWith("relevo-del.") && !beforeTmp.has(n));
  assert.deepEqual(afterTmp, [], "staged temp dir cleaned up");
});

test("real git: refused dirty worktree writes no deletions.log, keeps branch, and cleans temp dir", async (t) => {
  const { w, path } = realTree(t), root = rootOf(w), tree = { ...w, repo: "app" };
  write(path, "dirty.txt", "untracked\n");
  const realTmp = realpathSync(tmpdir());
  const beforeTmp = new Set(readdirSync(realTmp).filter((n) => n.startsWith("relevo-del.")));
  const real = fake.exec;
  fake.exec = (cmd, args, options) => real(cmd, args.map((a) => a.replaceAll("/home/test/relevo-backups", root)), options);
  const { v } = view({});
  v.worktrees = [tree];
  await v.removeOne(tree, fakeCx());
  assert.ok(v.wtError[path], "reports refusal");
  assert.equal(existsSync(path), true);
  assert.equal(existsSync(join(root, "deletions.log")), false);
  assert.equal(spawnSync("git", ["rev-parse", "-q", "--verify", "refs/heads/feat"], { cwd: w.main }).status, 0);
  const afterTmp = readdirSync(realTmp).filter((n) => n.startsWith("relevo-del.") && !beforeTmp.has(n));
  assert.deepEqual(afterTmp, []);
});

test("real git: unwritable logRoot still removes worktree and branch, warns once, and cleans temp dir", async (t) => {
  const { w, path } = realTree(t), root = join(rootOf(w), "ro-backups"), tree = { ...w, repo: "app" };
  mkdirSync(root, { recursive: true });
  chmodSync(root, 0o500);
  t.after(() => { try { chmodSync(root, 0o700); } catch {} });
  const realTmp = realpathSync(tmpdir());
  const beforeTmp = new Set(readdirSync(realTmp).filter((n) => n.startsWith("relevo-del.")));
  const real = fake.exec;
  fake.exec = (cmd, args, options) => real(cmd, args.map((a) => a.replaceAll("/home/test/relevo-backups", root)), options);
  const { v } = view({});
  v.worktrees = [tree];
  await v.removeOne(tree, fakeCx());
  assert.equal(existsSync(path), false);
  assert.equal(spawnSync("git", ["rev-parse", "-q", "--verify", "refs/heads/feat"], { cwd: w.main }).status, 1);
  const logNotices = fake.notices.filter((n) => n.title === "Removed, but not written to deletions.log");
  assert.equal(logNotices.length, 1);
  assert.equal(logNotices[0].body, path);
  const afterTmp = readdirSync(realTmp).filter((n) => n.startsWith("relevo-del.") && !beforeTmp.has(n));
  assert.deepEqual(afterTmp, []);
});

test("real git: Remove on unmerged branch removes worktree, logs, and warns that branch was kept", async (t) => {
  const { w, path, commit } = realTree(t), root = rootOf(w), tree = { ...w, repo: "app" };
  commit("only-on-feat.txt");
  const real = fake.exec;
  fake.exec = (cmd, args, options) => real(cmd, args.map((a) => a.replaceAll("/home/test/relevo-backups", root)), options);
  const { v } = view({});
  v.worktrees = [tree];
  await v.removeOne(tree, fakeCx());
  assert.equal(existsSync(path), false);
  assert.ok(existsSync(join(root, "deletions.log")));
  assert.equal(spawnSync("git", ["rev-parse", "-q", "--verify", "refs/heads/feat"], { cwd: w.main }).status, 0);
  assert.ok(fake.notices.some((n) => n.title === "Kept branch feat" && n.level === "warning"));
});

test("real git: Delete forever preserves master on origin/master repo without origin/HEAD", async (t) => {
  mock.timers.reset();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relevo-master-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" });
  const origin = join(root, "origin.git"), main = join(root, "main"), wt = join(root, "wt");
  execFileSync("git", ["init", "-q", "--bare", "-b", "master", origin]);
  git(root, "clone", "-q", origin, main);
  git(main, "checkout", "-q", "-b", "master");
  writeFileSync(join(main, "a.txt"), "a\n");
  git(main, "add", "."); git(main, "commit", "-qm", "init");
  git(main, "push", "-q", "-u", "origin", "master");
  // Drop origin/HEAD so base resolution relies on origin/master fallback.
  spawnSync("git", ["remote", "set-head", "origin", "-d"], { cwd: main });
  git(main, "checkout", "-q", "-b", "side");
  git(main, "worktree", "add", "-q", wt, "master");
  fake.whole = true;
  fake.exec = (cmd, args, options) => {
    const r = spawnSync(...runtimeCli(cmd, args), { cwd: options?.cwd, encoding: "utf8" });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  assert.equal(await deleteWorktree({ main, path: wt, branch: "master" }), null);
  assert.equal(existsSync(wt), false);
  assert.equal(spawnSync("git", ["rev-parse", "-q", "--verify", "refs/heads/master"], { cwd: main }).status, 0, "master preserved");
});

test("real git: stale sibling record does not block removal, missing target removes cleanly, and unregistered path changes nothing", async (t) => {
  const { w, path } = realTree(t), root = rootOf(w);
  const staleDir = join(w.main, ".git", "worktrees", "stale-sibling");
  mkdirSync(staleDir, { recursive: true });
  writeFileSync(join(staleDir, "gitdir"), "/nonexistent/stale/.git\n");
  const wt2 = join(rootOf(w), "wt-missing");
  execFileSync("git", ["worktree", "add", "-q", wt2, "-b", "gone-branch"], { cwd: w.main });
  rmSync(wt2, { recursive: true, force: true });
  const real = fake.exec;
  fake.exec = (cmd, args, options) => real(cmd, args.map((a) => a.replaceAll("/home/test/relevo-backups", root)), options);
  const { v } = view({});
  // Healthy worktree removes despite stale sibling.
  await v.removeOne({ ...w, repo: "app" }, fakeCx());
  assert.equal(existsSync(path), false);
  // Registered worktree whose folder is already missing removes record, logs, and deletes branch.
  await v.removeOne({ main: w.main, path: wt2, branch: "gone-branch", repo: "app" }, fakeCx());
  assert.equal(spawnSync("git", ["rev-parse", "-q", "--verify", "refs/heads/gone-branch"], { cwd: w.main }).status, 1);
  const lines = readFileSync(join(root, "deletions.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  // Unregistered path changes nothing and writes no log.
  const bogus = join(rootOf(w), "unregistered");
  mkdirSync(bogus);
  execFileSync("git", ["branch", "keep-me"], { cwd: w.main });
  const err = await removeWorktree({ main: w.main, path: bogus, branch: "keep-me" });
  assert.match(err ?? "", /can't find .* so it changed nothing/);
  assert.equal(existsSync(bogus), true);
  assert.equal(spawnSync("git", ["rev-parse", "-q", "--verify", "refs/heads/keep-me"], { cwd: w.main }).status, 0);
  assert.equal(readFileSync(join(root, "deletions.log"), "utf8").trim().split("\n").length, 2);
});

test("real git: removal sweeps stale relevo-del.* temp dirs older than 1 hour and leaves fresh ones", async (t) => {
  const { w } = realTree(t);
  const realTmp = realpathSync(tmpdir());
  const oldDir = mkdtempSync(join(realTmp, "relevo-del.stale-"));
  const freshDir = mkdtempSync(join(realTmp, "relevo-del.fresh-"));
  writeFileSync(join(oldDir, "entry.json"), "{}");
  writeFileSync(join(freshDir, "entry.json"), "{}");
  const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
  utimesSync(oldDir, twoHoursAgo, twoHoursAgo);
  t.after(() => {
    rmSync(oldDir, { recursive: true, force: true });
    rmSync(freshDir, { recursive: true, force: true });
  });
  assert.equal(await removeWorktree(w), null);
  assert.equal(existsSync(oldDir), false, "stale temp dir swept");
  assert.equal(existsSync(freshDir), true, "fresh temp dir untouched");
});

test("real git: symlinked worktree admin record is refused by both removeWorktreeAction and forgetWorktreeAction", async (t) => {
  const { w, path } = realTree(t), root = rootOf(w);
  mkdirSync(root, { recursive: true });
  const worktreesDir = join(w.main, ".git", "worktrees");
  const [entry] = readdirSync(worktreesDir);
  const realRecord = join(worktreesDir, entry);
  const external = join(root, "external-admin");
  mkdirSync(external);
  writeFileSync(join(external, "keep.txt"), "keep\n");
  writeFileSync(join(external, "gitdir"), readFileSync(join(realRecord, "gitdir"), "utf8"));
  rmSync(realRecord, { recursive: true, force: true });
  symlinkSync(external, realRecord);
  const rmRes = await removeWorktreeAction({ main: w.main, path, branch: "feat" });
  assert.equal(rmRes.ok, false);
  assert.match(rmRes.error, /can't find .* so it changed nothing/);
  assert.equal(existsSync(join(external, "keep.txt")), true, "external dir untouched");
  assert.equal(existsSync(path), true, "worktree untouched");
  assert.equal(spawnSync("git", ["rev-parse", "-q", "--verify", "refs/heads/feat"], { cwd: w.main }).status, 0);
  const fgRes = await forgetWorktreeAction({ main: w.main, path, branch: "feat" });
  assert.equal(fgRes.ok, false);
  assert.equal(fgRes.error, "git has no record of it");
  assert.equal(existsSync(join(external, "keep.txt")), true, "external dir still untouched");
  // Intermediate symlink at <common>/worktrees -> <outside> must also be refused before reading or rmSync.
  const extWorktrees = join(root, "external-worktrees");
  const extWtRecord = join(extWorktrees, "wt1");
  mkdirSync(extWtRecord, { recursive: true });
  writeFileSync(join(extWtRecord, "keep.txt"), "keep-outer\n");
  writeFileSync(join(extWtRecord, "gitdir"), `${path}/.git\n`);
  rmSync(worktreesDir, { recursive: true, force: true });
  symlinkSync(extWorktrees, worktreesDir);
  const fgOuter = await forgetWorktreeAction({ main: w.main, path, branch: "feat" });
  assert.equal(fgOuter.ok, false);
  assert.equal(fgOuter.error, "git has no record of it");
  assert.equal(existsSync(join(extWtRecord, "keep.txt")), true, "external worktrees target untouched by forget");
  const rmOuter = await removeWorktreeAction({ main: w.main, path, branch: "feat" });
  assert.equal(rmOuter.ok, false);
  assert.match(rmOuter.error, /can't find .* so it changed nothing/);
  assert.equal(existsSync(join(extWtRecord, "keep.txt")), true, "external worktrees target untouched by remove");
});

test("real git: codexParent only rmdirs a direct non-symlink 2-segment parent inside /.codex/worktrees/", async (t) => {
  const { w } = realTree(t), root = rootOf(w);
  const codexRoot = join(root, ".codex", "worktrees");
  mkdirSync(codexRoot, { recursive: true });
  // (a) Symlinked parent under /.codex/worktrees/<link>/wt pointing outside must not delete external target.
  const extParent = join(root, "external-empty");
  mkdirSync(extParent);
  const linkParent = join(codexRoot, "link-task");
  symlinkSync(extParent, linkParent);
  const wtLinkReal = join(extParent, "app");
  execFileSync("git", ["worktree", "add", "-q", wtLinkReal, "-b", "b-link"], { cwd: w.main });
  const rLink = await removeWorktreeAction({ main: w.main, path: join(linkParent, "app"), branch: "b-link", force: true, codexParent: true });
  assert.equal(rLink.ok, true);
  assert.equal(existsSync(extParent), true, "external symlink target parent must not be removed");
  // (b) 1-segment path /.codex/worktrees/<wt> must not remove /.codex/worktrees itself.
  const wtOneSeg = join(codexRoot, "one-seg");
  execFileSync("git", ["worktree", "add", "-q", wtOneSeg, "-b", "b-one"], { cwd: w.main });
  const rOne = await removeWorktreeAction({ main: w.main, path: wtOneSeg, branch: "b-one", force: true, codexParent: true });
  assert.equal(rOne.ok, true);
  assert.equal(existsSync(codexRoot), true, "codex container dir must not be removed");
  // (c) Legitimate 2-segment /.codex/worktrees/<task>/<wt> removes <task> and keeps /.codex/worktrees.
  const taskDir = join(codexRoot, "task-ok");
  mkdirSync(taskDir);
  const wtTwoSeg = join(taskDir, "app");
  execFileSync("git", ["worktree", "add", "-q", wtTwoSeg, "-b", "b-two"], { cwd: w.main });
  const rTwo = await removeWorktreeAction({ main: w.main, path: wtTwoSeg, branch: "b-two", force: true, codexParent: true });
  assert.equal(rTwo.ok, true);
  assert.equal(existsSync(taskDir), false, "empty 2-segment codex task parent removed");
  assert.equal(existsSync(codexRoot), true);
});

test("real git: readEntry enforces tmp staging boundary, non-symlink parent, and non-blocking FIFO safety (and sibling gitdir FIFO does not hang)", async (t) => {
  const { w, path } = realTree(t), root = rootOf(w);
  mkdirSync(root, { recursive: true });
  const logRoot = join(root, "logs");
  // (a) Outside-tmpdir JSON file is rejected and untouched.
  const outsideJson = join(root, "secret.json");
  writeFileSync(outsideJson, JSON.stringify({ secret: "do-not-log" }));
  const wtA = join(root, "wt-a");
  execFileSync("git", ["worktree", "add", "-q", wtA, "-b", "b-a"], { cwd: w.main });
  const resA = await removeWorktreeAction({ main: w.main, path: wtA, branch: "b-a", logRoot, entryFile: outsideJson });
  assert.equal(resA.ok, true);
  assert.equal(resA.logFailed, true);
  assert.equal(existsSync(join(logRoot, "deletions.log")), false, "outside JSON not logged");
  assert.equal(existsSync(outsideJson), true, "outside JSON not deleted");
  // (b) Symlinked relevo-del.* dir in tmpdir is rejected and target untouched.
  const realTmp = realpathSync(tmpdir());
  const targetDir = join(root, "target-del");
  mkdirSync(targetDir);
  writeFileSync(join(targetDir, "entry.json"), JSON.stringify({ secret: "via-link" }));
  const symDel = join(realTmp, `relevo-del.sym-${process.pid}-${Date.now()}`);
  symlinkSync(targetDir, symDel);
  t.after(() => rmSync(symDel, { force: true }));
  const wtB = join(root, "wt-b");
  execFileSync("git", ["worktree", "add", "-q", wtB, "-b", "b-b"], { cwd: w.main });
  const resB = await removeWorktreeAction({ main: w.main, path: wtB, branch: "b-b", logRoot, entryFile: join(symDel, "entry.json") });
  assert.equal(resB.ok, true);
  assert.equal(resB.logFailed, true);
  assert.equal(existsSync(join(logRoot, "deletions.log")), false);
  assert.equal(existsSync(join(targetDir, "entry.json")), true);
  // (c) FIFO at entry.json never hangs, skips log, still deletes branch, and cleans staging dir.
  const fifoDelDir = mkdtempSync(join(realTmp, "relevo-del.fifo-"));
  t.after(() => rmSync(fifoDelDir, { recursive: true, force: true }));
  const fifoEntry = join(fifoDelDir, "entry.json");
  execFileSync("mkfifo", [fifoEntry]);
  const resC = await removeWorktreeAction({ main: w.main, path, branch: "feat", logRoot, entryFile: fifoEntry });
  assert.equal(resC.ok, true);
  assert.equal(resC.logFailed, true);
  assert.equal(existsSync(path), false);
  assert.equal(spawnSync("git", ["rev-parse", "-q", "--verify", "refs/heads/feat"], { cwd: w.main }).status, 1);
  assert.equal(existsSync(fifoDelDir), false, "FIFO staging dir cleaned up");
  // (d) FIFO at sibling worktree record's gitdir never hangs readGitdirTarget or forgetRecord (including without sandbox-exec).
  const wtD = join(root, "wt-d");
  execFileSync("git", ["worktree", "add", "-q", wtD, "-b", "b-d"], { cwd: w.main });
  const fifoSibling = join(w.main, ".git", "worktrees", "aaa-fifo-sibling");
  mkdirSync(fifoSibling, { recursive: true });
  execFileSync("mkfifo", [join(fifoSibling, "gitdir")]);
  const resD = await forgetWorktreeAction({ main: w.main, path: wtD, branch: null });
  assert.equal(resD.ok, true);
  assert.equal(existsSync(join(w.main, ".git", "worktrees", "wt-d")), false);
});

test("real git: STAGE_ENTRY_SCRIPT and runtime remove agree on tmp base when TMPDIR is empty and TMP is set", async (t) => {
  const { w, path } = realTree(t), root = rootOf(w);
  const altTmp = join(root, "alt-tmp");
  const logRoot = join(root, "logs");
  mkdirSync(altTmp, { recursive: true });
  const realAltTmp = realpathSync(altTmp);
  const staleDir = mkdtempSync(join(realAltTmp, "relevo-del.stale-"));
  const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
  utimesSync(staleDir, twoHoursAgo, twoHoursAgo);
  const env = { ...process.env, TMPDIR: "", TMP: altTmp, TEMP: "" };
  const staged = spawnSync("sh", ["-c", STAGE_ENTRY_SCRIPT], { env, encoding: "utf8" });
  assert.equal(staged.status, 0);
  const entryFile = staged.stdout.trim();
  t.after(() => rmSync(join(entryFile, ".."), { recursive: true, force: true }));
  assert.ok(entryFile.startsWith(`${realAltTmp}/relevo-del.`), `staged inside TMP (${entryFile})`);
  writeFileSync(entryFile, JSON.stringify({ at: "2026-01-01T00:00:00.000Z", said: "Remove", repo: "app", path, branch: "feat", head: "abc" }));
  const [node, cliArgs] = runtimeCli("node", ["/home/test/.config/herdr-app/mods/relevo/runtime/cli.mjs", "--home", root, "command",
    JSON.stringify({ action: "remove-worktree", main: w.main, path, branch: "feat", logRoot, entryFile })]);
  const ran = spawnSync(node, cliArgs, { env, encoding: "utf8" });
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(JSON.parse(ran.stdout).ok, true);
  assert.equal(existsSync(join(entryFile, "..")), false, "staged dir dropped");
  assert.equal(existsSync(staleDir), false, "stale dir in TMP swept");
  assert.equal(existsSync(join(logRoot, "deletions.log")), true, "deletions.log written");
});

test("real git: deletions.log append refuses symlinks and does not hang on FIFOs while still deleting the branch", async (t) => {
  const { w, path } = realTree(t), root = rootOf(w);
  mkdirSync(root, { recursive: true });
  const realTmp = realpathSync(tmpdir());
  // (a) Symlink at deletions.log does not write to canary and still deletes branch.
  const logRootA = join(root, "logs-sym");
  mkdirSync(logRootA);
  const canary = join(root, "canary.txt");
  writeFileSync(canary, "untouched\n");
  symlinkSync(canary, join(logRootA, "deletions.log"));
  const delDirA = mkdtempSync(join(realTmp, "relevo-del.sym-log-"));
  t.after(() => rmSync(delDirA, { recursive: true, force: true }));
  const entryA = join(delDirA, "entry.json");
  writeFileSync(entryA, JSON.stringify({ at: "2026-01-01T00:00:00.000Z", said: "Remove", repo: "app", path, branch: "feat", head: "abc" }));
  const resA = await removeWorktreeAction({ main: w.main, path, branch: "feat", logRoot: logRootA, entryFile: entryA });
  assert.equal(resA.ok, true);
  assert.equal(resA.logFailed, true);
  assert.equal(readFileSync(canary, "utf8"), "untouched\n", "symlink target untouched");
  assert.equal(spawnSync("git", ["rev-parse", "-q", "--verify", "refs/heads/feat"], { cwd: w.main }).status, 1, "branch still deleted");
  // (b) FIFO at deletions.log never blocks and still deletes branch.
  const logRootB = join(root, "logs-fifo");
  mkdirSync(logRootB);
  execFileSync("mkfifo", [join(logRootB, "deletions.log")]);
  const wtB = join(root, "wt-fifo-log");
  execFileSync("git", ["worktree", "add", "-q", wtB, "-b", "feat-fifo"], { cwd: w.main });
  const delDirB = mkdtempSync(join(realTmp, "relevo-del.fifo-log-"));
  t.after(() => rmSync(delDirB, { recursive: true, force: true }));
  const entryB = join(delDirB, "entry.json");
  writeFileSync(entryB, JSON.stringify({ at: "2026-01-01T00:00:00.000Z", said: "Remove", repo: "app", path: wtB, branch: "feat-fifo", head: "abc" }));
  const resB = await removeWorktreeAction({ main: w.main, path: wtB, branch: "feat-fifo", logRoot: logRootB, entryFile: entryB });
  assert.equal(resB.ok, true);
  assert.equal(resB.logFailed, true);
  assert.equal(existsSync(wtB), false);
  assert.equal(spawnSync("git", ["rev-parse", "-q", "--verify", "refs/heads/feat-fifo"], { cwd: w.main }).status, 1, "branch still deleted despite FIFO log");
});
