// Removing a merged worktree on a fake app: what's checked again, and what the confirmation says.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GIT_READ } from "../lib/git.js";
import { fake, resetFake, calls, logged } from "./fake/herdr.mjs";
import { fakeCx, flush, text } from "./fake/ui.mjs";

const { TreeViews } = await import("../inbox-trees.js");
const { removalCheck, removeWorktree, forgetWorktree, scanWorktrees, touchedAt } = await import("../worktrees.js");
const { REMOVE_TIMEOUT } = await import("../lib/removal.js");
const { ignoredSummary, laneOf, reasonOf } = await import("../lib/trees.js");
const { deleteWorktree, deletionEntry } = await import("../worktree-actions.js");
const PATH = "/work/wt", REMOVE = /worktree remove/;
const tree = (over = {}) => ({ main: "/work/app", path: PATH, branch: "feat", repo: "app", name: "wt", merged: true, at: 1, ...over });

function view(...worktrees) {
  const v = new TreeViews();
  Object.assign(v, { worktrees, removing: new Set(), gone: new Set(), wtError: {}, expanded: {}, confirm: null, selected: () => false });
  return v;
}

function files({ status = "", ignored = "", tracked = "", nested = "", locked = false } = {}) {
  fake.exec = (cmd, args) => {
    if (cmd === "sh") return { stdout: `${PATH}\t1\n` };
    if (cmd === "find") return { stdout: nested };
    if (args.includes("worktree") && args.includes("list")) return { stdout: `worktree ${PATH}\nHEAD abc\n${locked ? "locked\n" : ""}\n` };
    if (args.includes("--porcelain")) return { stdout: status };
    if (args.includes("--ignored")) return { stdout: ignored.includes("\0") ? ignored : ignored.replaceAll("\n", "\0") };
    if (args.includes("--stage")) return { stdout: tracked };
    return null;
  };
}

async function clickRemove(v, w, cx) {
  v.removeTree(w, cx);
  await flush();
}

beforeEach(() => {
  resetFake();
  files();
});

test("Remove asks, then removes a clean worktree", async () => {
  const v = view(), w = tree(), cx = fakeCx();
  await clickRemove(v, w, cx);
  assert.equal(v.confirm, PATH);
  assert.equal(calls(REMOVE).length, 0);
  await clickRemove(v, w, cx);
  assert.equal(calls(REMOVE).length, 1);
});

test("ignored work is named before it goes, while rebuilt folders aren't", async () => {
  files({ ignored: ".env\nnode_modules/\npackages/a/__pycache__/\n" });
  const v = view(), w = tree(), cx = fakeCx();
  await clickRemove(v, w, cx);
  assert.deepEqual(w.ignored, [".env"]);
  assert.match(text(v.treeRow({}, w)), /deletes \.env/);
  await clickRemove(v, w, cx);
  assert.equal(calls(REMOVE).length, 1);
});

test("an ignored name with a newline is one file", async () => {
  files({ ignored: "a\nb.env\0" });
  const v = view(), w = tree(), cx = fakeCx();
  await clickRemove(v, w, cx);
  assert.deepEqual(w.ignored, ["a\nb.env"]);
});

test("folders that only hold rebuilt or listed entries aren't named", async () => {
  files({ ignored: "emptyish/\0emptyish/node_modules/\0mixed/\0mixed/.env\0mixed/node_modules/\0" });
  const v = view(), w = tree(), cx = fakeCx();
  await clickRemove(v, w, cx);
  assert.deepEqual(w.ignored, ["mixed/.env"]);
});

test("a second Confirm while the check runs removes once", async () => {
  const v = view(), w = tree(), cx = fakeCx();
  await clickRemove(v, w, cx);
  v.removeTree(w, cx);
  v.removeTree(w, cx);
  await flush();
  assert.equal(calls(REMOVE).length, 1);
});

test("a space on another machine with the same folder isn't closed", async () => {
  fake.spaces = [{ id: "sp9", folder: PATH, machine: "devbox", tabs: [] }];
  const v = view(), w = tree(), cx = fakeCx();
  await clickRemove(v, w, cx);
  await clickRemove(v, w, cx);
  assert.deepEqual(fake.runs, []);
  assert.equal(calls(REMOVE).length, 1);
});

test("files that appear after the question ask again", async () => {
  const v = view(), w = tree(), cx = fakeCx();
  await clickRemove(v, w, cx);
  files({ ignored: ".env\0" });
  await clickRemove(v, w, cx);
  assert.equal(calls(REMOVE).length, 0);
  assert.equal(v.confirm, PATH);
});

test("changes made since the scan stop it before its space closes", async () => {
  fake.spaces = [{ id: "sp1", folder: PATH }];
  const v = view(), w = tree({ space: "sp1" }), cx = fakeCx();
  await clickRemove(v, w, cx);
  files({ status: " M a.js\n" });
  await clickRemove(v, w, cx);
  assert.equal(v.wtError[PATH], "uncommitted changes");
  assert.deepEqual(fake.runs, []);
  assert.equal(calls(REMOVE).length, 0);
});

test("a terminal opened here since the scan stops it", async () => {
  const v = view(), w = tree(), cx = fakeCx();
  fake.panes = [{ pane: "p1", cwd: `${PATH}/src` }];
  await clickRemove(v, w, cx);
  assert.equal(v.wtError[PATH], "open in a terminal");
  assert.equal(calls(REMOVE).length, 0);
});

test("a space's own terminals close with it; another's, or a working agent, stop it", async () => {
  fake.spaces = [{ id: "sp1", folder: PATH, tabs: [{ id: "tb1" }] }];
  fake.panes = [{ pane: "p1", cwd: PATH, tab: "tb1" }];
  const v = view(), w = tree({ space: "sp1" }), cx = fakeCx();
  await clickRemove(v, w, cx);
  assert.equal(v.wtError[PATH], undefined);
  fake.panes = [{ pane: "p1", cwd: PATH, tab: "tb9" }];
  await clickRemove(v, w, cx);
  assert.equal(v.wtError[PATH], "open in a terminal");
  fake.panes = [{ pane: "p1", cwd: PATH, tab: "tb1", status: "working" }];
  await clickRemove(v, w, cx);
  assert.equal(v.wtError[PATH], "an agent is working here");
});

test("a space opened after the question asks again before closing it", async () => {
  const v = view(), w = tree(), cx = fakeCx();
  await clickRemove(v, w, cx);
  fake.spaces = [{ id: "sp1", folder: PATH, tabs: [] }];
  await clickRemove(v, w, cx);
  assert.deepEqual(fake.runs, []);
  assert.equal(calls(REMOVE).length, 0);
  assert.match(text(v.treeRow({}, w)), /closes its space/);
});

// Several rows through the one question, as Remove N then its confirmation do.
async function removeMarked(v, rows, cx) {
  v.askBulk(cx, rows);
  assert.deepEqual([[...v.marked], Object.keys(v.bulkAsk)], [rows.map((w) => w.path), rows.map((w) => w.path)]);
  v.confirmBulk(cx);
  for (let i = 0; i < 12; i++) await flush();
}

test("Remove N leaves out worktrees with ignored work, even found after the scan", async () => {
  const a = tree(), b = tree({ path: "/work/wt2", ignored: [".env"] });
  const v = view(a, b), cx = fakeCx();
  assert.deepEqual(v.removable([a, b]), [a]);
  files({ ignored: "notes.md\0" });
  await removeMarked(v, [a], cx);
  assert.equal(calls(REMOVE).length, 0);
  assert.equal(v.wtError[PATH], "deletes notes.md");
  assert.deepEqual([...v.marked], [PATH], "the row that stayed is still selected");
  assert.equal(fake.notices.at(-1).title, "Removed 0 of 1");
});

test("Remove N leaves out a worktree that gained a space or a terminal after the scan", async () => {
  const a = tree(), b = tree({ path: "/work/wt2" });
  fake.spaces = [{ id: "sp1", folder: PATH, tabs: [] }];
  fake.panes = [{ pane: "p1", cwd: "/work/wt2", tab: "tb9" }];
  const v = view(a, b), cx = fakeCx();
  await removeMarked(v, [a, b], cx);
  assert.equal(calls(REMOVE).length, 0);
  assert.deepEqual(fake.runs, []);
  assert.equal(v.wtError[PATH], "has a space");
  assert.equal(v.wtError["/work/wt2"], "open in a terminal");
});

function removable({ remove = null, log = null } = {}) {
  fake.exec = (cmd, args) => {
    if (cmd === "sh" && args[1].includes("deletions.log")) return log;
    if (cmd === "sh") return { stdout: `${args.at(-1)}\t1\n` };
    if (args.includes("rev-parse")) return { stdout: "abc123\n" };
    if (args.includes("remove")) return remove;
    return null;
  };
}

test("Remove logs what went, with its commit, and the ignored files it took", async () => {
  removable();
  const v = view(), w = tree(), cx = fakeCx();
  await v.removeOne(w, cx);
  await v.removeOne(tree({ ignored: [".env"] }), cx);
  const [plain, ignored] = logged();
  assert.deepEqual({ ...plain, at: null }, { at: null, said: "Remove", repo: "app", path: PATH, branch: "feat", head: "abc123" });
  assert.ok(!Number.isNaN(Date.parse(plain.at)));
  assert.equal(ignored.said, "Remove, deletes .env");
  assert.deepEqual(fake.notices, []);
});

test("Remove N logs each one", async () => {
  removable();
  const a = tree(), b = tree({ path: "/work/wt2" }), v = view(a, b), cx = fakeCx();
  await removeMarked(v, [a, b], cx);
  assert.deepEqual(logged().map((e) => e.path), [PATH, "/work/wt2"]);
  assert.deepEqual(logged().map((e) => e.said), ["Remove", "Remove"]);
  assert.equal(v.marked.size, 0);
  assert.equal(fake.notices.at(-1).title, "Removed 2 worktrees");
});

test("a removal git refuses isn't logged", async () => {
  removable({ remove: { code: 1, stderr: "fatal: contains modified files\n" } });
  const v = view(), cx = fakeCx();
  await v.removeOne(tree(), cx);
  assert.deepEqual([logged(), calls(/branch -/)], [[], []]);
  assert.equal(v.wtError[PATH], "fatal: contains modified files");
});

test("a log that can't be written is said, and the row still leaves", async () => {
  removable({ log: { code: 1, stderr: "read-only\n" } });
  const w = tree(), v = view(w), cx = fakeCx();
  await v.removeOne(w, cx);
  assert.match(fake.notices[0].title, /not written to deletions\.log/);
  assert.equal(fake.notices[0].body, PATH);
  assert.deepEqual(v.worktrees, []);
});

for (const [said, remove, step, flag] of [["Remove", removeWorktree, REMOVE, "-d"], ["Delete forever", deleteWorktree, REMOVE, "-D"], ["Forget", forgetWorktree, /rm -rf/, "-d"]]) {
  test(`closing the view while ${said} runs still logs it and deletes the branch`, async () => {
    removable();
    const w = tree(), v = view(w), cx = fakeCx(), base = fake.exec;
    fake.exec = (cmd, args) => { if (step.test(args.join(" "))) cx.dispose(); return base(cmd, args); };
    cx.spawn(() => v.removeOne(w, cx, remove, said, [".env"]));
    await flush();
    assert.deepEqual(logged().map((e) => [e.said, e.head, e.ignored]), [[said, "abc123", [".env"]]]);
    assert.doesNotMatch(calls(/"action":"remove"/)[0], /\.env/, "any program can read a process's arguments");
    assert.deepEqual(calls(/ branch -/), [`git ${GIT_READ.join(" ")} -C /work/app branch ${flag} feat`]);
  });
}

test("a view that closes at any point of Remove leaves the space open, or the worktree gone and logged", async () => {
  const seen = new Set();
  for (let steps = 0; steps < 60; steps++) {
    resetFake();
    removable();
    const w = tree({ space: "sp1" }), v = view(w), cx = fakeCx();
    cx.spawn(() => v.removeOne(w, cx));
    for (let i = 0; i < steps; i++) await Promise.resolve();
    cx.dispose();
    await flush();
    const closed = fake.runs.filter(([name]) => name === "space.close").length;
    assert.deepEqual([calls(REMOVE).length, logged().map((e) => e.path), calls(/branch -d feat/).length], closed ? [1, [PATH], 1] : [0, [], 0], `after ${steps} steps`);
    seen.add(closed);
  }
  assert.deepEqual([...seen], [0, 1], "it closed both before and after the removal started");
});

test("a branch git keeps is reported", async () => {
  fake.exec = (cmd, args) => (cmd === "sh" ? { stdout: `${PATH}\t1\n` } : args.includes("branch") ? { code: 1, stderr: "error: not fully merged\n" } : null);
  const v = view(), w = tree(), cx = fakeCx();
  await clickRemove(v, w, cx);
  await clickRemove(v, w, cx);
  assert.equal(fake.notices[0].title, "Kept branch feat");
});

for (const [name, state, error] of [
  ["a repo inside an ignored folder", { ignored: "build/\n", nested: "./build/lib/.git\n" }, "holds a repo: build/lib"],
  ["a submodule", { tracked: "H 160000 abc 0\tsub\n" }, "has submodules"],
  ["a file git skips", { tracked: "S 100644 abc 0\ta.txt\n" }, "has files git skips"],
  ["a lock taken after the scan", { locked: true }, "locked"],
]) {
  test(`${name} stops it before its space closes`, async () => {
    files(state);
    fake.spaces = [{ id: "sp1", folder: PATH, tabs: [] }];
    const v = view(), w = tree({ space: "sp1" }), cx = fakeCx();
    await clickRemove(v, w, cx);
    assert.equal(v.wtError[PATH], error);
    assert.deepEqual(fake.runs, []);
  });
}

test("a folder that only might be rebuilt gets named", async () => {
  files({ ignored: "out/\n" });
  const v = view(), w = tree(), cx = fakeCx();
  await clickRemove(v, w, cx);
  assert.deepEqual(w.ignored, ["out"]);
});

test("a space on another machine isn't this worktree's", async () => {
  fake.spaces = [{ id: "far", machine: "box", folder: PATH, tabs: [] }];
  const v = view(), w = tree(), cx = fakeCx();
  await clickRemove(v, w, cx);
  await clickRemove(v, w, cx);
  assert.deepEqual(fake.runs, []);
  assert.equal(calls(REMOVE).length, 1);
});

test("a space that appeared after the question asks again", async () => {
  const v = view(), w = tree(), cx = fakeCx();
  await clickRemove(v, w, cx);
  fake.spaces = [{ id: "sp1", folder: PATH, tabs: [] }];
  await clickRemove(v, w, cx);
  assert.deepEqual(fake.runs, []);
  assert.equal(v.confirm, PATH);
  assert.match(text(v.treeRow({}, w)), /closes its space/);
});

test("a double click on Confirm removes once", async () => {
  const v = view(), w = tree(), cx = fakeCx();
  await clickRemove(v, w, cx);
  v.removeTree(w, cx);
  v.removeTree(w, cx);
  await flush();
  assert.equal(calls(REMOVE).length, 1);
});

test("a check that throws reports instead of removing", async () => {
  fake.exec = () => { throw new Error("gone"); };
  const v = view(), w = tree(), cx = fakeCx();
  await clickRemove(v, w, cx);
  assert.equal(v.wtError[PATH], "could not check its files");
});

// The same check on real git, whose output and refusals the fake only imitates.
function realTree(t, ignore = ".env\nbuild/\nnode_modules/\n") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relevo-trees-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const main = join(root, "main"), path = join(root, "wt");
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "maintenance.auto=false", ...args], { cwd, encoding: "utf8" });
  mkdirSync(main);
  git(main, "init", "-q");
  writeFileSync(join(main, ".gitignore"), ignore);
  writeFileSync(join(main, "a.txt"), "a\n");
  git(main, "add", ".");
  git(main, "commit", "-qm", "i");
  git(main, "worktree", "add", "-q", path, "-b", "feat");
  fake.whole = true;
  fake.exec = (cmd, args, options) => {
    const r = spawnSync(cmd, args, { cwd: options?.cwd, encoding: "utf8", timeout: 60000 });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  return { w: { main, path, branch: "feat" }, path, git: (...args) => git(path, ...args) };
}

test("real git: a clean worktree passes, and rebuilt folders aren't named", async (t) => {
  const { w, path } = realTree(t);
  mkdirSync(join(path, "node_modules"));
  writeFileSync(join(path, "node_modules", "x"), "x");
  const check = await removalCheck(w);
  assert.equal(check.error, undefined);
  assert.deepEqual(check.ignored, []);
});

test("real git: ignored work is named, odd names unquoted", async (t) => {
  const { w, path } = realTree(t, ".env\n*.local\n");
  writeFileSync(join(path, ".env"), "x");
  writeFileSync(join(path, "café notes.local"), "x");
  assert.deepEqual((await removalCheck(w)).ignored.sort(), [".env", "café notes.local"]);
});

test("real git: untracked files count even when status hides them", async (t) => {
  const { w, path, git } = realTree(t);
  git("config", "status.showUntrackedFiles", "no");
  writeFileSync(join(path, "notes.md"), "mine");
  assert.equal((await removalCheck(w)).error, "uncommitted changes");
});

test("real git: edits git is told to skip stop it", async (t) => {
  const { w, path, git } = realTree(t);
  git("update-index", "--skip-worktree", "a.txt");
  writeFileSync(join(path, "a.txt"), "edited");
  assert.equal((await removalCheck(w)).error, "has files git skips");
});

test("real git: a repo inside an ignored folder stops it", async (t) => {
  const { w, path } = realTree(t);
  mkdirSync(join(path, "build", "lib"), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: join(path, "build", "lib") });
  assert.equal((await removalCheck(w)).error, "holds a repo: build/lib");
});

test("real git: a submodule entry stops it, as git itself would", async (t) => {
  const { w, path, git } = realTree(t);
  const sha = git("rev-parse", "HEAD").trim();
  git("update-index", "--add", "--cacheinfo", `160000,${sha},sub`);
  git("commit", "-qm", "sub");
  assert.equal((await removalCheck(w)).error, "has submodules");
  assert.ok(existsSync(path));
});

test("real git: a lock stops it", async (t) => {
  const { w, git } = realTree(t);
  git("worktree", "lock", w.path);
  assert.equal((await removalCheck(w)).error, "locked");
});

test("real git: a tool's clones don't stop it, wherever its folder sits, and aren't named", async (t) => {
  const { w, path } = realTree(t, ".build/\nvendor/\n");
  for (const clone of [join(".build", "checkouts", "x"), join("vendor", "pkg", ".build", "checkouts", "y")]) {
    mkdirSync(join(path, clone), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: join(path, clone) });
  }
  const check = await removalCheck(w);
  assert.equal(check.error, undefined);
  assert.deepEqual(check.ignored, ["vendor"]);
});

test("real git: Xcode's package clones don't stop it", async (t) => {
  const { w, path } = realTree(t, "build/\n");
  const clone = join(path, "build", "mac-ui", "SourcePackages", "checkouts", "GRDB.swift");
  mkdirSync(clone, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: clone });
  assert.equal((await removalCheck(w)).error, undefined);
});

test("a big checkout gets longer than exec's default to be removed", async () => {
  const seen = [];
  const base = fake.exec;
  fake.exec = (cmd, args, options) => {
    if (args.includes("remove")) seen.push(options?.timeout);
    return base(cmd, args, options);
  };
  const v = view(), w = tree(), cx = fakeCx();
  await clickRemove(v, w, cx);
  await clickRemove(v, w, cx);
  assert.deepEqual(seen, [REMOVE_TIMEOUT]);
});

test("real git: a repo beside a tool's folder still stops it", async (t) => {
  const { w, path } = realTree(t, ".build/\nvendor/\n");
  mkdirSync(join(path, ".build"));
  mkdirSync(join(path, "vendor", "mylib"), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: join(path, "vendor", "mylib") });
  assert.equal((await removalCheck(w)).error, "holds a repo: vendor/mylib");
});

test("real git: a search that can't finish stops it", async (t) => {
  const { w, path } = realTree(t, "vendor/\n");
  const closed = join(path, "vendor", "closed");
  mkdirSync(closed, { recursive: true });
  writeFileSync(join(path, "vendor", "kept.txt"), "x");
  chmodSync(closed, 0o000);
  try {
    assert.equal((await removalCheck(w)).error, "could not check its files");
  } finally {
    chmodSync(closed, 0o755);
  }
});

test("real git: Forget drops git's record of a worktree whose folder is gone, and its merged branch", async (t) => {
  const { w, path } = realTree(t);
  rmSync(path, { recursive: true, force: true });
  assert.equal(await forgetWorktree(w), null);
  assert.doesNotMatch(execFileSync("git", ["worktree", "list"], { cwd: w.main, encoding: "utf8" }), /\/wt\s/);
  assert.equal(spawnSync("git", ["rev-parse", "-q", "--verify", "refs/heads/feat"], { cwd: w.main }).status, 1);
});

test("real git: Forget never touches files, and names a worktree git has no record of", async (t) => {
  const { w, path } = realTree(t);
  assert.equal(await forgetWorktree({ ...w, path: `${path}-other` }), "git has no record of it");
  assert.equal(await forgetWorktree(w), null);
  assert.ok(existsSync(join(path, "a.txt")), "the folder stays; only git's record goes");
});

test("a worktree in the Trash or with its folder gone is listed to forget, and never read", async () => {
  const main = "/home/test/work/app";
  fake.exec = (cmd, args) => {
    if (cmd === "sh" && args[1].includes("worktree list")) {
      return { stdout: [`worktree ${main}`, "", "worktree /home/test/.Trash/x", "branch refs/heads/x", "", "worktree /tmp/y", "branch refs/heads/y", "prunable gitdir file points to non-existent location", ""].map((l) => `${main}\t${l}`).join("\n") };
    }
    return null;
  };
  const list = await scanWorktrees(true), now = Date.now() / 1000;
  assert.deepEqual(list.map((w) => [w.path, w.gone, laneOf(w, now), reasonOf(w, now)]), [
    ["/home/test/.Trash/x", "in the Trash", "safe", "in the Trash"],
    ["/tmp/y", "folder is gone", "safe", "folder is gone"],
  ]);
  assert.equal(calls(/status|ls-files/).length, 0);
  const v = view(), cx = fakeCx(), w = { ...list[0], repo: "app" };
  v.worktrees = [w];
  assert.match(text(v.treeRow({}, w)), /app Forget in the Trash · x$/);
  fake.exec = (cmd, args) => (args.includes("--git-common-dir") ? { stdout: `${main}/.git\n` } : null);
  v.removeTree(w, cx);
  for (let i = 0; i < 12; i++) await flush();
  assert.equal(calls(REMOVE).length, 0);
  assert.equal(calls(/exec rm -rf/).length, 1);
  assert.deepEqual(v.worktrees, []);
});

test("ignoredSummary formats 1, 2, and 3+ files", () => {
  assert.equal(ignoredSummary([".env.local"]), ".env.local");
  assert.equal(ignoredSummary([".env.local", "dev.sqlite"]), ".env.local, dev.sqlite");
  assert.equal(ignoredSummary([".env.local", "dev.sqlite", "notes.txt"]), ".env.local, dev.sqlite +1");
  assert.equal(ignoredSummary(["a", "b", "c", "d"]), "a, b +2");
});

test("removalCheck allows idle foreign agents only when allowIdleAgents is set", async () => {
  const w = tree();
  fake.panes = [{ pane: "p1", tab: "other", cwd: PATH, status: "idle", program: { agent: "claude" } }];
  assert.equal((await removalCheck(w)).error, "open in a terminal");
  assert.equal((await removalCheck({ ...w, allowIdleAgents: true })).error, undefined);

  fake.panes = [{ pane: "p1", tab: "other", cwd: PATH, status: "idle", program: { agent: false } }];
  assert.equal((await removalCheck({ ...w, allowIdleAgents: true })).error, "open in a terminal");

  fake.panes = [{ pane: "p1", tab: "other", cwd: PATH, status: "working", program: { agent: "claude" } }];
  assert.equal((await removalCheck({ ...w, allowIdleAgents: true })).error, "an agent is working here");

  fake.spaces = [{ id: "sp1", folder: PATH, tabs: [{ id: "tab1" }] }];
  fake.panes = [{ pane: "p1", tab: "tab1", cwd: PATH, status: "blocked", program: { agent: "claude" } }];
  assert.equal((await removalCheck(w)).error, "an agent is waiting for you here");

  fake.panes = [{ pane: "p1", tab: "tab1", cwd: PATH, status: "done", program: { agent: "claude" } }];
  assert.equal((await removalCheck(w)).error, undefined);
});

test("confirmed Remove logs the full ignored file list, while plain Remove omits ignored", async () => {
  removable();
  const v = view(), cx = fakeCx();
  await v.removeOne(tree(), cx);
  await v.removeOne(tree({ ignored: [".env.local", "dev.sqlite", "notes.txt"] }), cx);
  const [plain, withIgnored] = logged();
  assert.equal("ignored" in plain, false);
  assert.equal(withIgnored.said, "Remove, deletes .env.local, dev.sqlite +1");
  assert.deepEqual(withIgnored.ignored, [".env.local", "dev.sqlite", "notes.txt"]);
});

test("deletionEntry caps oversized ignored lists at 64 KB with ignoredMore, and a log that can't be written is told", async () => {
  const big = Array.from({ length: 1200 }, (_, i) => `nested/café-secret-folder-${String(i).padStart(4, "0")}/local-config-data-file.json`);
  const entry = deletionEntry(tree(), "abc123", "Remove", big);
  assert.ok(Array.isArray(entry.ignored) && entry.ignored.length > 0 && entry.ignored.length < big.length);
  assert.equal(entry.ignoredMore, big.length - entry.ignored.length);
  assert.ok(Buffer.byteLength(JSON.stringify(entry.ignored), "utf8") <= 64 * 1024);

  const w = tree(), v = view(w), cx = fakeCx();
  let notified = 0;
  cx.notify = () => { notified += 1; };
  fake.exec = (cmd, args) => {
    if (cmd === "sh" && args[1]?.includes("deletions.log")) throw new Error("E2BIG");
    if (cmd === "sh") return { stdout: `${args.at(-1)}\t1\n` };
    if (args.includes("rev-parse")) return { stdout: "abc123\n" };
    return null;
  };
  await v.removeOne(w, cx);
  assert.match(fake.notices.at(-1).title, /not written to deletions\.log/);
  assert.equal(v.removing.has(w.path), false);
  assert.ok(notified >= 2);
});

test("removeChecked syncs w.ignored so stale ignored files do not leak into deletions.log", async () => {
  removable();
  const w = tree({ ignored: [".env.stale"] });
  const v = view(w), cx = fakeCx();
  assert.equal(await v.removeChecked(w, null, cx), null);
  const [entry] = logged();
  assert.equal(entry.said, "Remove");
  assert.equal("ignored" in entry, false);
  assert.deepEqual(w.ignored, []);
});

test("a checkout's last use is read with GNU or BSD stat", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relevo-touched-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ["index", "HEAD"]) writeFileSync(join(dir, name), "");
  const tool = (name, body) => writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  // The last commit is at 100, the index and HEAD were used at 900.
  tool("git", `case "$*" in *absolute-git-dir*) echo "${dir}" ;; *) echo 100 ;; esac`);
  fake.exec = (cmd, args) => (cmd === "sh" ? { stdout: spawnSync(cmd, args, { encoding: "utf8", env: { PATH: `${dir}:/usr/bin:/bin` } }).stdout } : null);
  for (const flag of ["-c", "-f"]) {
    // GNU reads -f as the file system and prints that instead of a time.
    tool("stat", `[ "$1" = "${flag}" ] || { echo "File: $3"; exit 1; }; echo 900`);
    assert.equal((await touchedAt([dir])).get(dir), 900, `stat ${flag}`);
  }
});
