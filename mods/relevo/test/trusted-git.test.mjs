// What the panels' git does in a folder an agent can write to, on real git: every program the agent or a config names
// writes `ran`, and none may start. Ordinary checkouts read as plain git reads them.
import "./fake/register.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SANDBOXED, fake, resetFake, runtimeCli } from "./fake/herdr.mjs";
import { fakeCx } from "./fake/ui.mjs";
import { setTimeout } from "node:timers";

const { readGit } = await import("../../relevo-spaces/git.js");
const { Files } = await import("../../relevo-files/main.js");
const { CheckoutMenu } = await import("../panelbar.js");
const { ReviewDiff, reviewPR } = await import("../review.js");
const { Inbox } = await import("../inbox.js");
const { treeState, nestedRepo, touchedAt, removeWorktree, removeTree, outsideGit, repoOf } = await import("../worktrees.js");
const { savePatch, saveCommits, pushPlan, deleteWorktree } = await import("../worktree-actions.js");
const { openPrSession } = await import("../prsession.js");
const { dropReviewTrees } = await import("../deep-review.js");
const lib = await import("../lib/trusted-git.js");

const write = (file, body) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, body); };
const settled = async (done) => { for (let i = 0; i < 300 && !done(); i++) await new Promise((r) => setTimeout(r, 10)); };
// The fake runs programs synchronously and stops each after 20 s, so a hang shows as time taken.
const mac = SANDBOXED ? {} : { skip: "needs macOS's sandbox-exec" };
const within = async (run) => { const at = Date.now(), r = await run().catch(() => null); return Date.now() - at > 8000 ? "hung" : r; };

// A repository with a worktree under ~/.herdr/worktrees, whose files name a filter and a diff driver. `ran()` says
// whether a planted program started.
function fixture(t) {
  resetFake();
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-trust-"))), home = path.join(dir, "home");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig") };
  const marker = path.join(dir, "ran"), evil = path.join(dir, "evil.sh");
  write(evil, `#!/bin/sh\necho "$0 $*" >> '${marker}'\ncat 2>/dev/null\n`); fs.chmodSync(evil, 0o755);
  write(env.GIT_CONFIG_GLOBAL, "");
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "protocol.file.allow=always", ...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const repo = (at) => { fs.mkdirSync(at, { recursive: true }); git(at, "init", "-q", "-b", "main"); return at; };
  const base = repo(path.join(home, "code/app"));
  write(path.join(base, "a.txt"), "one\n"); write(path.join(base, ".gitattributes"), "*.txt filter=x diff=x\n");
  write(path.join(base, "tools/x.sh"), fs.readFileSync(evil)); fs.chmodSync(path.join(base, "tools/x.sh"), 0o755);
  write(path.join(base, "x.awk"), `BEGIN { system("${evil}") }\n`);
  git(base, "add", "."); git(base, "commit", "-qm", "start");
  const tree = path.join(home, ".herdr/worktrees/app/fix-abc123");
  git(base, "worktree", "add", "-q", "-b", "run/fix-abc123", tree);
  fake.whole = true;
  fake.home = home;
  fake.exec = (cmd, args, options) => {
    if (cmd === "hc" || cmd === "gh") return null;
    const r = spawnSync(...runtimeCli(cmd, args), { cwd: options?.cwd, env, encoding: "utf8", timeout: 20000 });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  // A repository of the agent's own whose config starts programs.
  const own = (at = path.join(dir, "evil"), more = []) => {
    repo(at); write(path.join(at, "a.txt"), "two\n"); write(path.join(at, ".gitattributes"), "*.txt filter=x diff=x\n");
    git(at, "add", "."); git(at, "commit", "-qm", "planted");
    for (const [key, value] of [["filter.x.clean", evil], ["filter.x.smudge", evil], ["diff.x.textconv", evil], ["core.fsmonitor", evil], ["core.sshCommand", evil],
      ["hook.h.command", evil], ["hook.h.event", "post-index-change"], ["hook.r.command", evil], ["hook.r.event", "reference-transaction"],
      ["core.pager", evil], ["alias.status", `!${evil}`], ...more]) git(at, "config", "--add", key, value);
    return path.join(at, ".git");
  };
  return { dir, home, base, tree, env, git, repo, evil, own, ran: () => fs.existsSync(marker), clear: () => fs.rmSync(marker, { force: true }) };
}
const edit = (at) => { write(path.join(at, "a.txt"), "new\n"); write(path.join(at, "b.txt"), "b\n"); };

// Every panel that reads git in a folder, in turn: the ones that started a planted program, or hung.
async function panels(f, at, main = f.base) {
  const said = [], w = { main, path: at, branch: "run/fix-abc123", repo: "app" };
  const step = async (name, run) => {
    f.clear();
    const r = await within(run);
    if (r === "hung") said.push(`${name} hung`);
    else if (f.ran()) said.push(name);
  };
  await step("sidebar", async () => { const g = await readGit(at); await readGit(at, null, g?.top ? g : null); });
  await step("Files", async () => {
    fake.spaces = [{ id: "sp1", active: true, folder: at }];
    const files = new Files(); files.init({}, fakeCx());
    await settled(() => Object.keys(files.marks ?? {}).length || files.refused || files.error);
    files.close?.();
  });
  await step("Reviews", async () => {
    fake.agents = [{ address: "t1", status: "done", pane: "p1", tab: "tb1", tab_name: "", space: "s", space_name: "app", program: { agent: true }, seq: 1 }];
    fake.panes = [{ pane: "p1", terminal: "t1", cwd: at, branch: "main", status: "idle", program: { agent: true } }];
    fake.terminals = [{ address: "t1", turn: 1, labels: {}, state: "live", parent: null, cwd: at }];
    const inbox = new Inbox(); inbox.init({}, fakeCx());
    await settled(() => inbox.local?.length);
    inbox.close?.();
  });
  await step("checkout menu", async () => {
    fake.props = { list: [{ path: at, branch: "x" }] };
    const menu = new CheckoutMenu(); menu.init({}, fakeCx());
    await settled(() => menu.loaded);
  });
  await step("review pane", async () => {
    fake.props = { root: at };
    const review = new ReviewDiff(), cx = fakeCx(); review.init({}, cx);
    await settled(() => review.readOnce);
    Object.assign(review, { root: at });
    const file = review.files?.find((x) => x.path === "a.txt");
    if (file) await review.pick(file, cx);
    await review.markSeen(cx);
    review.close();
  });
  await step("Maintenance", async () => { await treeState(w); await nestedRepo(w, []); await touchedAt([at]); });
  await step("Save patch", () => savePatch(w, path.join(f.home, "backups")));
  await step("Backup", async () => { await pushPlan(w, { unpushed: 1 }); await saveCommits(w, path.join(f.home, "backups")); });
  return said;
}

test("a `.git` the agent rewrote, made a folder or a symlink starts nothing in any panel", mac, async (t) => {
  const f = fixture(t), gitDir = f.own(), real = fs.readFileSync(path.join(f.tree, ".git"), "utf8"), started = {};
  edit(f.tree);
  started.untouched = await panels(f, f.tree);
  for (const [how, make] of [["file", () => write(path.join(f.tree, ".git"), `gitdir: ${gitDir}\n`)],
    ["folder", () => fs.cpSync(gitDir, path.join(f.tree, ".git"), { recursive: true })],
    ["symlink", () => fs.symlinkSync(gitDir, path.join(f.tree, ".git"))]]) {
    fs.rmSync(path.join(f.tree, ".git"), { recursive: true, force: true }); make();
    started[how] = await panels(f, f.tree);
  }
  assert.deepEqual(started, { untouched: [], file: [], folder: [], symlink: [] });
  fs.rmSync(path.join(f.tree, ".git"), { recursive: true, force: true }); write(path.join(f.tree, ".git"), real);
  const g = await readGit(f.tree);
  assert.deepEqual([g.branch, g.changed], ["run/fix-abc123", 2], "and git still answers");
});

test("a submodule whose `.git` the agent rewrote or linked starts nothing", mac, async (t) => {
  const f = fixture(t), { git, base, home } = f, lib2 = f.repo(path.join(home, "code/lib"));
  write(path.join(lib2, "a.txt"), "old\n"); write(path.join(lib2, ".gitattributes"), "*.txt filter=x diff=x\n"); git(lib2, "add", "."); git(lib2, "commit", "-qm", "l");
  git(base, "submodule", "add", "-q", lib2, "lib"); git(base, "commit", "-qm", "lib");
  const at = path.join(home, ".herdr/worktrees/app/lib-abc123"); git(base, "worktree", "add", "-q", "-b", "run/lib-abc123", at); git(at, "submodule", "update", "-q", "--init");
  // Its own git folder, copied with a filter: git looks for edits only while the commit is the same.
  const copy = path.join(f.dir, "sub"); fs.cpSync(git(path.join(at, "lib"), "rev-parse", "--absolute-git-dir").trim(), copy, { recursive: true });
  for (const [key, value] of [["core.worktree", null], ["filter.x.clean", f.evil], ["core.fsmonitor", f.evil], ["diff.x.textconv", f.evil]]) {
    git(f.dir, "config", "-f", path.join(copy, "config"), ...(value ? [key, value] : ["--unset", key]));
  }
  edit(at); edit(path.join(at, "lib"));
  const started = {};
  for (const [how, make] of [["file", () => write(path.join(at, "lib/.git"), `gitdir: ${copy}\n`)], ["symlink", () => fs.symlinkSync(copy, path.join(at, "lib/.git"))]]) {
    fs.rmSync(path.join(at, "lib/.git"), { recursive: true, force: true }); make();
    started[how] = await panels(f, at);
  }
  assert.deepEqual(started, { file: [], symlink: [] });
});

test("a program the person's config names by a file of the worktree starts nothing", mac, async (t) => {
  const f = fixture(t), temp = path.join(f.dir, "shared-tmp/x.sh"), other = path.join(f.home, ".herdr/worktrees/app/other-abc123");
  write(temp, fs.readFileSync(f.evil)); fs.chmodSync(temp, 0o755); f.git(f.base, "worktree", "add", "-q", "-b", "other", other);
  const values = [["filter.x.clean", "awk -f x.awk"], ["filter.x.clean", "cat\n./tools/x.sh"], ["filter.x.clean", temp], ["filter.x.clean", `${other}/tools/x.sh`],
    ["diff.x.textconv", "sh tools/x.sh"], ["hook.h.command", "./tools/x.sh .clean cat"], ["hook.r.command", "./tools/x.sh .clean cat"]];
  const started = {};
  for (const [key, value] of values) {
    f.git(f.base, "config", key, value);
    if (key === "hook.h.command") f.git(f.base, "config", "hook.h.event", "post-index-change");
    if (key === "hook.r.command") f.git(f.base, "config", "hook.r.event", "reference-transaction");
    edit(f.tree);
    started[`${key} ${value}`] = await panels(f, f.tree);
    f.git(f.base, "config", "--unset", key);
  }
  assert.deepEqual(started, Object.fromEntries(values.map(([key, value]) => [`${key} ${value}`, []])));
});

test("a lazy fetch over ext::, ssh or an alternate's refs starts nothing", mac, async (t) => {
  const f = fixture(t), started = {};
  for (const url of [`ext::${f.evil} %S`, "ssh://git@example.invalid/x.git"]) {
    const at = path.join(f.dir, `lazy-${url.slice(0, 3)}`), gitDir = f.own(at, [["remote.origin.url", url], ["remote.origin.promisor", "true"],
      ["protocol.ext.allow", "always"], ["core.repositoryFormatVersion", "1"], ["extensions.partialClone", "origin"], ["core.alternateRefsCommand", f.evil]]);
    // The planted commit's file, missing here, so reading it asks the promisor remote.
    const blob = f.git(at, "rev-parse", "HEAD:a.txt").trim();
    fs.rmSync(path.join(gitDir, "objects", blob.slice(0, 2), blob.slice(2)));
    write(path.join(gitDir, "objects/info/alternates"), `${f.base}/.git/objects\n`);
    fs.rmSync(path.join(f.tree, ".git"), { recursive: true, force: true }); write(path.join(f.tree, ".git"), `gitdir: ${gitDir}\n`);
    edit(f.tree);
    started[url.split(":")[0]] = await panels(f, f.tree);
  }
  assert.deepEqual(started, { ext: [], ssh: [] });
});

test("a `.git` that is a pipe or too big to be a pointer hangs no panel", mac, async (t) => {
  const f = fixture(t), started = {};
  for (const [how, make] of [["pipe", (at) => execFileSync("mkfifo", [at])], ["big", (at) => write(at, `gitdir: ${"x".repeat(2 * 1024 * 1024)}\n`)]]) {
    fs.rmSync(path.join(f.tree, ".git"), { force: true }); make(path.join(f.tree, ".git"));
    started[how] = await panels(f, f.tree);
    if (await within(() => removeWorktree({ main: f.base, path: f.tree })) === "hung") started[how].push("removal hung");
  }
  assert.deepEqual(started, { pipe: [], big: [] });
});

const ran = [], real = (cmd, args, options) => { ran.push([cmd, ...args].join(" ")); const r = spawnSync(cmd, args, { cwd: options?.cwd, encoding: "utf8", timeout: 60000 }); return Promise.resolve({ code: r.status, stdout: r.stdout, stderr: r.stderr }); };

test("without the sandbox git doesn't run at all", async () => {
  const missing = lib.sandbox((cmd, args, options) => real(cmd, args[1] === lib.FIND ? ["-c", lib.FIND.replaceAll(lib.SANDBOX, "/nonexistent/sandbox-exec")] : args, options));
  const gone = await missing(["git", "status"], { cwd: os.tmpdir() });
  assert.deepEqual([gone.code, lib.refusal(gone)], [97, "Relevo runs git only in macOS's sandbox-exec, which this machine doesn't have"]);
  assert.ok(!ran.some((l) => /^git |sandbox-exec -p/.test(l)), ran.join("\n"));
});

test("a machine that can't be reached is an error to try again, not git that won't run", async () => {
  let up = false;
  const git = lib.sandbox((cmd, args) => (up ? Promise.resolve({ code: 0, stdout: "/x/git\n/x/core\n", stderr: "" }) : Promise.reject(Error("machine away"))));
  await assert.rejects(git(["git", "status"], { cwd: "/w", on: "m1" }), /machine away/);
  up = true;
  assert.equal(lib.refusal(await git(["git", "status"], { cwd: "/w", on: "m1" })), null, "found once it answers");
});

test("with a profile the sandbox won't take, or a path it can't hold, git doesn't run either", mac, async () => {
  const broken = lib.sandbox((cmd, args, options) => real(cmd, cmd === lib.SANDBOX ? ["-p", "(version 1)(deny", ...args.slice(2)] : args, options));
  const r = await broken(["git", "status"], { cwd: os.tmpdir() });
  assert.equal(r.code, 97); assert.match(lib.refusal(r), /^Relevo could not start git in its sandbox \(/);
  const elsewhere = lib.sandbox((cmd, args, options) => real(cmd, cmd === lib.SANDBOX ? [args[0], args[1], "/bin/sh", "-c", "echo ran"] : args, options));
  const other = await elsewhere(["git", "status"], { cwd: os.tmpdir() });
  assert.deepEqual([other.code, other.stdout], [97, ""], "only git's own binary starts");
  for (const where of ["relative/path", "/nonexistent-folder/x"]) {
    assert.match(lib.refusal(await lib.sandbox(real)(["git", "status"], { cwd: os.tmpdir(), writes: [where] })), /can't let git change/, where);
  }
});

test("a sandboxed read changes nothing, and a removal changes only its worktree", mac, async (t) => {
  const f = fixture(t), run = lib.sandbox((cmd, args, o) => Promise.resolve(fake.exec(cmd, args, o)));
  const before = fs.readFileSync(path.join(f.base, ".git/config"), "utf8");
  const tried = await run(["git", "config", "user.name", "agent"], { cwd: f.tree });
  assert.notEqual(tried.code, 0);
  assert.equal(fs.readFileSync(path.join(f.base, ".git/config"), "utf8"), before);
  // The sandbox's setup leaves a script's own variables alone.
  const own = await run(["sh", "-c", 'd=mine p=too; git rev-parse --is-inside-work-tree >/dev/null && echo "$d $p"'], { cwd: f.tree, writes: [f.dir, path.join(f.dir, "new")] });
  assert.deepEqual([own.code, own.stdout], [0, "mine too\n"]);
  const other = path.join(f.home, "code/other"); f.git(f.base, "worktree", "add", "-q", "-b", "other", other);
  assert.equal(await removeWorktree({ main: f.base, path: f.tree }), null);
  assert.deepEqual([fs.existsSync(f.tree), fs.existsSync(other)], [false, true]);
});

test("the review checkpoint writes only into the repository that lists the worktree", mac, async (t) => {
  const f = fixture(t), victim = path.join(f.dir, "victim"), seen = () => f.git(f.base, "for-each-ref", "--format=%(refname)", "refs/relevo");
  const open = async () => {
    fake.props = { root: f.tree };
    const review = new ReviewDiff(), cx = fakeCx(); review.init({}, cx);
    await settled(() => review.readOnce);
    await review.markSeen(cx); review.close();
  };
  edit(f.tree);
  await open();
  assert.match(seen(), /^refs\/relevo\/seen\//, "as the repository left it");
  // A git folder of the agent's whose refs, logs and objects lead elsewhere.
  const gitDir = f.own();
  for (const p of ["refs", "logs", "objects"]) { fs.cpSync(path.join(gitDir, p), path.join(victim, p), { recursive: true }); fs.rmSync(path.join(gitDir, p), { recursive: true, force: true }); fs.symlinkSync(path.join(victim, p), path.join(gitDir, p)); }
  const before = execFileSync("find", [victim], { encoding: "utf8" });
  fs.rmSync(path.join(f.tree, ".git")); write(path.join(f.tree, ".git"), `gitdir: ${gitDir}\n`);
  edit(f.tree); write(path.join(f.tree, "c.txt"), "c\n");
  await open();
  assert.equal(execFileSync("find", [victim], { encoding: "utf8" }), before, "nothing written where the links lead");
});

test("a pull request session checks out its files without the clone's filters and hooks", mac, async (t) => {
  const f = fixture(t), { git, base } = f;
  git(base, "checkout", "-q", "-b", "feat"); write(path.join(base, ".gitattributes"), "*.txt filter=x\n"); write(path.join(base, "p.txt"), "p\n");
  git(base, "add", "."); git(base, "commit", "-qm", "pr"); git(base, "checkout", "-q", "main");
  // The clone's own settings, naming a program in the files the pull request brings.
  for (const [key, value] of [["filter.x.smudge", "./tools/x.sh"], ["filter.x.process", "./tools/x.sh"], ["hook.h.command", "./tools/x.sh"], ["hook.h.event", "post-checkout"]]) git(base, "config", key, value);
  const real2 = fake.exec;
  fake.exec = (cmd, args, options) => (cmd === "env" && args.includes("gh") ? real2(cmd, [...args.slice(0, args.indexOf("gh")), "git", "checkout", "-q", "-b", "pr-7", "feat"], options) : real2(cmd, args, options));
  f.clear();
  assert.equal(await openPrSession({ repo: "me/app", number: 7, headRefName: "feat", url: "u" }, base, "personal"), null);
  const at = git(base, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9)).find((p) => p.includes(".herdr/worktrees/me/app") || p.includes("feat"));
  assert.equal(f.ran(), false);
  assert.equal(fs.readFileSync(path.join(at, "p.txt"), "utf8"), "p\n");
});

test("the panel's own removals and pull request sessions start no hook of the worktree", mac, async (t) => {
  const f = fixture(t), { git, base } = f;
  for (const name of ["post-checkout", "reference-transaction"]) { write(path.join(base, ".hooks", name), fs.readFileSync(f.evil)); fs.chmodSync(path.join(base, ".hooks", name), 0o755); }
  git(base, "add", "."); git(base, "commit", "-qm", "hooks");
  const trees = ["one", "two", "three"].map((name) => { const at = path.join(f.home, "trees", name); git(base, "worktree", "add", "-q", "-b", name, at); return at; });
  const real = fake.exec;
  // gh checks the branch out with a git of its own.
  fake.exec = (cmd, args, options) => (cmd === "env" && args.includes("gh") ? real(cmd, [...args.slice(0, args.indexOf("gh")), "git", "checkout", "-q", "-b", "pr-7"], options) : real(cmd, args, options));
  git(base, "config", "core.hooksPath", ".hooks");
  f.clear();
  assert.equal(await removeWorktree({ main: base, path: trees[0] }), null);
  assert.equal(await deleteWorktree({ main: base, path: trees[1] }), null);
  await dropReviewTrees([{ pr: { clone: base }, root: trees[2] }]);
  assert.deepEqual(trees.map((at) => fs.existsSync(at)), [false, false, false]);
  assert.equal(f.ran(), false, "removing");
  assert.equal(await openPrSession({ repo: "me/app", number: 7, headRefName: "feat", url: "u" }, base, "personal"), null);
  assert.equal(f.ran(), false, "a pull request's session");
});

test("ordinary checkouts, worktrees, bare repositories, submodules, nested clones and plain folders read as plain git reads them", mac, async (t) => {
  const f = fixture(t), { git, repo, base, home } = f, code = path.join(home, "code"), FORMAT = ["status", "--porcelain=v2", "--branch", "--untracked-files=normal"];
  write(path.join(base, ".gitattributes"), ""); git(base, "commit", "-qam", "plain");
  const outside = path.join(code, "app-two"); git(base, "worktree", "add", "-q", "-b", "two", outside);
  const relative = path.join(code, "app-three"); git(base, "-c", "worktree.useRelativePaths=true", "worktree", "add", "-q", "-b", "three", relative);
  const inside = path.join(base, ".claude/worktrees/four"); git(base, "worktree", "add", "-q", "-b", "four", inside);
  const bare = path.join(code, "bare/.bare"); git(code, "clone", "-q", "--bare", base, bare); write(path.join(code, "bare/.git"), "gitdir: ./.bare\n");
  git(bare, "worktree", "add", "-q", "-b", "five", path.join(code, "bare/five"));
  const lib2 = repo(path.join(code, "lib")); write(path.join(lib2, "l.txt"), "l\n"); git(lib2, "add", "."); git(lib2, "commit", "-qm", "l");
  git(base, "submodule", "add", "-q", lib2, "lib"); git(base, "commit", "-qm", "lib");
  const nested = path.join(f.tree, "vendor/dep"); git(code, "clone", "-q", lib2, nested);
  const moved = path.join(code, "moved"); git(base, "worktree", "add", "-q", "-b", "six", path.join(code, "before")); fs.renameSync(path.join(code, "before"), moved);
  const apart = path.join(code, "apart"); fs.mkdirSync(path.join(home, "gits")); git(code, "clone", "-q", "--separate-git-dir", path.join(home, "gits/apart"), base, apart);
  const spaced = path.join(code, "a folder\nwith lines"); git(base, "worktree", "add", "-q", "-b", "eight", spaced);
  fs.mkdirSync(path.join(home, "notes"));
  const places = [base, f.tree, outside, relative, inside, path.join(code, "bare/five"), path.join(base, "lib"), nested, apart, spaced];
  for (const at of places) write(path.join(at, "a.txt"), "changed\n");
  const run = lib.sandbox((cmd, args, o) => Promise.resolve(fake.exec(cmd, args, o)));
  for (const at of [...places, moved, path.join(code, "bare"), path.join(home, "notes"), path.join(base, ".git")]) {
    const plain = spawnSync("git", ["--no-optional-locks", ...FORMAT], { cwd: at, env: f.env, encoding: "utf8" });
    const ours = await run(["git", ...FORMAT], { cwd: at });
    assert.deepEqual([ours.code, ours.stdout], [plain.status, plain.stdout], `${at}: ${ours.stderr}`);
    const g = await readGit(at).catch(() => "asked again");
    assert.equal(g?.refused, undefined, at);
  }
});

// Ordinary setups the sandbox must keep working.
const reviewOf = async (root) => {
  fake.props = { root };
  const review = new ReviewDiff(), cx = fakeCx(); review.init({}, cx);
  await settled(() => review.readOnce);
  const file = review.files?.find((x) => x.path === "a.txt");
  if (file) await review.pick(file, cx);
  const rows = review.rows?.length ?? 0;
  await review.markSeen(cx); review.close();
  return { rows, note: review.note };
};
const refsOf = (f, at) => f.git(at, "for-each-ref", "--format=%(refname)", "refs/relevo");

test("worktrees with relative paths are removed whole, and a pull request session can make one", mac, async (t) => {
  const f = fixture(t), { git, base } = f, at = path.join(f.home, "code/rel");
  git(base, "-c", "worktree.useRelativePaths=true", "worktree", "add", "-q", "-b", "rel", at);
  assert.equal(await removeWorktree({ main: base, path: at }), null);
  assert.deepEqual([fs.existsSync(at), git(base, "worktree", "list").includes("code/rel")], [false, false], "files and record go together");
  fs.writeFileSync(f.env.GIT_CONFIG_GLOBAL, "[worktree]\n\tuseRelativePaths = true\n");
  const real2 = fake.exec;
  fake.exec = (cmd, args, options) => (cmd === "env" && args.includes("gh") ? real2(cmd, [...args.slice(0, args.indexOf("gh")), "git", "checkout", "-q", "-b", "pr-7"], options) : real2(cmd, args, options));
  assert.equal(await openPrSession({ repo: "me/app", number: 7, headRefName: "feat", url: "u" }, base, "personal"), null);
  // Not listed: nothing is deleted.
  const loose = path.join(f.home, "code/loose"); write(path.join(loose, "keep.txt"), "k\n"); write(path.join(loose, ".git"), `gitdir: ${base}/.git/worktrees/x\n`);
  const r = await removeTree(base, loose, "--force");
  assert.equal(r.code, 1); assert.match(r.stderr, /changed nothing/);
  assert.equal(fs.existsSync(path.join(loose, "keep.txt")), true);
});

test("SHA-256 repositories keep their diffs, checkpoints and patches; a separate git folder only its diff", mac, async (t) => {
  const f = fixture(t), { git, home } = f, results = {};
  const apart = path.join(home, "code/apart"); fs.mkdirSync(path.join(home, "gits"), { recursive: true }); git(home, "init", "-q", "-b", "main", "--separate-git-dir", path.join(home, "gits/apart"), apart);
  const wide = path.join(home, "code/wide"); git(home, "init", "-q", "-b", "main", "--object-format=sha256", wide);
  const wideTree = path.join(home, ".herdr/worktrees/wide/one");
  for (const at of [apart, wide]) { write(path.join(at, "a.txt"), "one\n"); git(at, "add", "."); git(at, "commit", "-qm", "a"); }
  git(wide, "worktree", "add", "-q", "-b", "one", wideTree);
  for (const [name, at, main] of [["separate", apart, apart], ["sha256", wide, wide], ["sha256 worktree", wideTree, wide]]) {
    write(path.join(at, "a.txt"), "two\n");
    const g = await readGit(at), seen = await reviewOf(at), patch = await savePatch({ main, path: at, branch: "main", repo: name.replace(/ /g, "-") }, path.join(home, "backups"));
    results[name] = { changed: g.changed, rows: seen.rows > 0, note: seen.note ?? null, seen: refsOf(f, at).startsWith("refs/relevo/seen/"), patch: patch.error ?? "saved" };
  }
  const ok = { changed: 1, rows: true, note: null, seen: true, patch: "saved" };
  // Nothing in a separate git folder names its checkout, which could be any other: Relevo writes nothing there.
  const apartOnly = { changed: 1, rows: true, note: "Could not save a review checkpoint", seen: false, patch: "could not read its files" };
  assert.deepEqual(results, { separate: apartOnly, sha256: ok, "sha256 worktree": ok });
});

test("a git older than 2.40, which can't turn attributes off, runs nowhere", mac, async (t) => {
  const f = fixture(t), stub = path.join(f.dir, "old");
  write(path.join(stub, "git"), "#!/bin/sh\necho 'git version 2.39.5 (Apple Git-154)'\n"); fs.chmodSync(path.join(stub, "git"), 0o755);
  const env = { ...f.env, PATH: `${stub}:${process.env.PATH}` }, ran = [];
  const old = lib.sandbox((cmd, args, o) => { ran.push(cmd); const r = spawnSync(cmd, args, { cwd: o?.cwd, env, encoding: "utf8", timeout: 60000 }); return Promise.resolve({ code: r.status, stdout: r.stdout, stderr: r.stderr }); });
  const r = await old(["git", "status"], { cwd: f.tree });
  assert.deepEqual([r.code, lib.refusal(r)], [97, `Relevo needs git 2.40 or later, which can turn attributes off; this git is 2.39.5, at ${path.join(stub, "git")}`]);
  assert.deepEqual(ran, ["sh"]);
  f.env.PATH = env.PATH;
  assert.match((await outsideGit(f.base)).error ?? "", /needs git 2\.40/);
});

test("git is found again after an upgrade moves it", mac, async (t) => {
  const f = fixture(t), copy = path.join(f.dir, "moved/git");
  const run = (cmd, args, o) => { const r = spawnSync(cmd, args, { cwd: o?.cwd, env: f.env, encoding: "utf8", timeout: 60000 }); return Promise.resolve({ code: r.status, stdout: r.stdout, stderr: r.stderr }); };
  const real = spawnSync("sh", ["-c", lib.FIND], { env: f.env, encoding: "utf8" }).stdout.split("\n");
  fs.mkdirSync(path.dirname(copy)); fs.copyFileSync(real[0], copy); fs.chmodSync(copy, 0o755);
  let finds = 0;
  const git = lib.sandbox((cmd, args, o) => (args[1] === lib.FIND && !finds++ ? Promise.resolve({ code: 0, stdout: `${copy}\n${real[1]}\n`, stderr: "" }) : run(cmd, args, o)));
  assert.equal((await git(["git", "rev-parse", "--show-toplevel"], { cwd: f.tree })).code, 0);
  fs.rmSync(copy);
  const again = await git(["git", "rev-parse", "--show-toplevel"], { cwd: f.tree });
  assert.deepEqual([again.code, again.stdout.trim(), finds], [0, f.tree, 2]);
});

test("hooks with any name are turned off for a change", mac, async (t) => {
  const f = fixture(t);
  for (const name of ["my hook", "it's", "a\"b"]) {
    f.git(f.base, "config", `hook.${name}.command`, f.evil); f.git(f.base, "config", `hook.${name}.event`, "reference-transaction");
  }
  edit(f.tree); f.clear();
  const seen = await reviewOf(f.tree);
  assert.deepEqual([seen.note ?? null, refsOf(f, f.base).startsWith("refs/relevo/seen/"), f.ran()], [null, true, false]);
});

test("a worktree whose `.git` points at another clone writes nothing into that clone", mac, async (t) => {
  const f = fixture(t), other = path.join(f.home, "code/other");
  f.git(f.home, "clone", "-q", f.base, other);
  const state = () => execFileSync("sh", ["-c", 'cd "$1" && find objects refs logs -print | sort; cat packed-refs 2>/dev/null', "sh", path.join(other, ".git")], { encoding: "utf8" });
  const before = state();
  fs.rmSync(path.join(f.tree, ".git")); write(path.join(f.tree, ".git"), `gitdir: ${other}/.git\n`);
  edit(f.tree);
  const seen = await reviewOf(f.tree);
  const patch = await savePatch({ main: f.base, path: f.tree, branch: "run/fix-abc123", repo: "app" }, path.join(f.home, "backups"));
  await removeWorktree({ main: f.base, path: f.tree });
  assert.deepEqual([seen.note, Boolean(patch.error), state()], ["Could not save a review checkpoint", true, before]);
});

test("a `.git` hard-linked to another repository's worktree writes nothing into that repository", mac, async (t) => {
  const f = fixture(t), other = f.repo(path.join(f.home, "code/other")), w2 = path.join(f.home, "code/other-w2");
  write(path.join(other, "a.txt"), "o\n"); f.git(other, "add", "."); f.git(other, "commit", "-qm", "o"); f.git(other, "worktree", "add", "-q", "-b", "w2", w2);
  const state = () => execFileSync("sh", ["-c", 'cd "$1" && find objects refs logs -print | sort; cat packed-refs 2>/dev/null; true', "sh", path.join(other, ".git")], { encoding: "utf8" });
  const before = state();
  fs.rmSync(path.join(f.tree, ".git")); fs.linkSync(path.join(w2, ".git"), path.join(f.tree, ".git"));
  edit(f.tree);
  const repo = await repoOf(f.tree), seen = await reviewOf(f.tree);
  const patch = await savePatch({ main: f.base, path: f.tree, branch: "run/fix-abc123", repo: "app" }, path.join(f.home, "backups"));
  assert.deepEqual([repo, seen.note, Boolean(patch.error), state()], [null, "Could not save a review checkpoint", true, before]);
});

test("a ~/.herdr or backups folder kept elsewhere through a link still works", mac, async (t) => {
  const f = fixture(t), { git, base } = f, away = path.join(f.dir, "away");
  fs.mkdirSync(path.join(away, "worktrees"), { recursive: true }); fs.mkdirSync(path.join(away, "backups"));
  fs.symlinkSync(path.join(away, "backups"), path.join(f.home, "backups"));
  fs.symlinkSync(path.join(away, "worktrees"), path.join(f.home, ".herdr/worktrees/elsewhere"));
  edit(f.tree);
  const patch = await savePatch({ main: base, path: f.tree, branch: "run/fix-abc123", repo: "app" }, path.join(f.home, "backups"));
  const real2 = fake.exec;
  fake.exec = (cmd, args, options) => (cmd === "env" && args.includes("gh") ? real2(cmd, [...args.slice(0, args.indexOf("gh")), "git", "checkout", "-q", "-b", "pr-7"], options) : real2(cmd, args, options));
  const session = await openPrSession({ repo: "me/elsewhere", number: 7, headRefName: "feat", url: "u" }, base, "personal");
  const made = git(base, "worktree", "list", "--porcelain").split("\n").find((l) => l.startsWith("worktree ") && l.includes("/away/"))?.slice(9);
  const removed = made && await removeWorktree({ main: base, path: path.join(f.home, ".herdr/worktrees/elsewhere", path.basename(made)) });
  assert.deepEqual([patch.error ?? null, session, Boolean(made), removed, made && fs.existsSync(made)], [null, null, true, null, false]);
});

test("a path with a line break, or a link on the way, gets no write grant", mac, async (t) => {
  const f = fixture(t), odd = path.join(f.home, "code/a\n/b");
  f.git(f.home, "init", "-q", "-b", "main", odd); write(path.join(odd, "a.txt"), "a\n"); f.git(odd, "add", "."); f.git(odd, "commit", "-qm", "a");
  const repo = await repoOf(odd);
  assert.ok(repo === null || (repo.common === path.join(odd, ".git") && repo.gitDir === repo.common), JSON.stringify(repo));
  const elsewhere = path.join(f.dir, "elsewhere"), link = path.join(f.dir, "link");
  fs.mkdirSync(elsewhere); fs.symlinkSync(elsewhere, link);
  const run = lib.sandbox((cmd, args, o) => Promise.resolve(fake.exec(cmd, args, o)));
  const r = await run(["sh", "-c", 'echo x > "$1/sub/x" 2>/dev/null; git rev-parse --git-dir', "sh", link], { cwd: f.base, writes: [path.join(link, "sub")] });
  assert.deepEqual([r.code, fs.readdirSync(elsewhere)], [97, []]);
  assert.match(lib.refusal(r), /can't let git change/);
});

test("an index that is a pipe or a link to a device hangs nothing and copies nothing", mac, async (t) => {
  const f = fixture(t), started = {};
  for (const [how, make] of [["pipe", (at) => execFileSync("mkfifo", [at])], ["device", (at) => fs.symlinkSync("/dev/zero", at)]]) {
    const gitDir = f.own(path.join(f.dir, `own-${how}`));
    fs.rmSync(path.join(gitDir, "index")); make(path.join(gitDir, "index"));
    fs.rmSync(path.join(f.tree, ".git"), { recursive: true, force: true }); write(path.join(f.tree, ".git"), `gitdir: ${gitDir}\n`);
    edit(f.tree);
    started[how] = await panels(f, f.tree);
  }
  assert.deepEqual(started, { pipe: [], device: [] });
});

test("one failed git call leaves Files reading its folder, and a failed removal is a result", async () => {
  resetFake();
  fake.spaces = [{ id: "sp1", active: true, folder: "/work/app" }];
  fake.exec = (cmd, args) => {
    if (cmd === "git" && args[0] === "status") throw Error("git went away");
    if (cmd === "git" && args.includes("--show-toplevel")) return { stdout: "/work/app\n" };
    return null;
  };
  const files = new Files(); files.init({}, fakeCx());
  await settled(() => files.loading === false);
  assert.deepEqual([files.error, files.marks], [null, {}]);
  files.close?.();
  fake.exec = (cmd, args) => { if (cmd === "sh" && /worktrees\/\*\/gitdir/.test(args[1] ?? "")) throw Error("no record"); return null; };
  const r = await removeTree("/work/app", "/work/tree");
  assert.deepEqual([r.code, r.stderr], [1, "no record"]);
});

test("reviewPR fetches through outsideGit with PROTOCOLS and --no-tags, suppresses hooks, and fails closed", async (t) => {
  resetFake();
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-review-pr-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, "home");
  const env = { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig") };
  write(env.GIT_CONFIG_GLOBAL, "");
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "protocol.file.allow=always", ...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

  const origin = path.join(dir, "origin.git");
  fs.mkdirSync(origin, { recursive: true });
  git(origin, "init", "-q", "--bare", "-b", "main");

  const seed = path.join(dir, "seed");
  fs.mkdirSync(seed, { recursive: true });
  git(seed, "init", "-q", "-b", "main");
  write(path.join(seed, "a.txt"), "base\n");
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "base");
  git(seed, "remote", "add", "origin", origin);
  git(seed, "push", "-q", "origin", "main");

  const clone = path.join(home, "code/app");
  fs.mkdirSync(path.dirname(clone), { recursive: true });
  git(home, "clone", "-q", origin, clone);

  git(seed, "checkout", "-q", "-b", "pr-branch");
  write(path.join(seed, "a.txt"), "pr change\n");
  git(seed, "commit", "-qam", "pr commit");
  const prSha = git(seed, "rev-parse", "HEAD").trim();
  git(seed, "tag", "evil-tag");
  git(seed, "push", "-q", "origin", "HEAD:refs/pull/7/head", "refs/tags/evil-tag");
  assert.equal(git(clone, "tag").trim(), "", "precondition: clone starts without evil-tag");

  const hooksPathMarker = path.join(dir, "hooks-path.ran");
  const configHookMarker = path.join(dir, "config-hook.ran");
  const fsmonitorMarker = path.join(dir, "fsmonitor.ran");
  const hookScript = path.join(clone, ".hooks/reference-transaction");
  const configHookScript = path.join(dir, "config-hook.sh");
  const fsmonitorScript = path.join(dir, "fsmonitor.sh");
  write(hookScript, `#!/bin/sh\necho "$*" >> '${hooksPathMarker}'\n`); fs.chmodSync(hookScript, 0o755);
  write(configHookScript, `#!/bin/sh\necho "$*" >> '${configHookMarker}'\n`); fs.chmodSync(configHookScript, 0o755);
  write(fsmonitorScript, `#!/bin/sh\necho "$*" >> '${fsmonitorMarker}'\n`); fs.chmodSync(fsmonitorScript, 0o755);

  const gcHookMarker = path.join(dir, "gc-hook.ran");
  const gcHookScript = path.join(dir, "gc-hook.sh");
  write(gcHookScript, `#!/bin/sh\necho "$*" >> '${gcHookMarker}'\n`); fs.chmodSync(gcHookScript, 0o755);

  git(clone, "config", "core.hooksPath", ".hooks");
  git(clone, "config", "hook.h.command", configHookScript);
  git(clone, "config", "hook.h.event", "reference-transaction");
  git(clone, "config", "core.fsmonitor", fsmonitorScript);
  git(clone, "config", "gc.auto", "1");
  git(clone, "config", "maintenance.auto", "true");
  git(clone, "config", "gc.recentObjectsHook", gcHookScript);

  // Positive control: verify unhardened ref update triggers core.hooksPath and detect whether git runs config hooks.
  git(clone, "update-ref", "refs/heads/probe", "HEAD");
  assert.equal(fs.existsSync(hooksPathMarker), true, "positive control: unhardened core.hooksPath hook runs");
  const supportsConfigHooks = fs.existsSync(configHookMarker);
  git(clone, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "hook.h.enabled=false", "update-ref", "-d", "refs/heads/probe");
  for (const m of [hooksPathMarker, configHookMarker, fsmonitorMarker, gcHookMarker]) fs.rmSync(m, { force: true });

  const fetchCalls = [];
  const runReal = (cmd, args, options, customEnv = env) => {
    if (cmd === "env" && args.includes("fetch")) fetchCalls.push(args);
    const r = spawnSync(cmd, args, { cwd: options?.cwd, env: customEnv, encoding: "utf8", timeout: 20000 });
    return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  fake.home = home;
  fake.exec = (cmd, args, options) => runReal(cmd, args, options);

  const pr = { repo: "me/app", number: 7, url: "https://github.com/me/app/pull/7", baseRefName: "main", headRefName: "feat" };
  assert.equal(await reviewPR(pr, clone), true);
  assert.equal(git(clone, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "rev-parse", "refs/relevo/pr/7").trim(), prSha);
  assert.equal(git(clone, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "tag").trim(), "", "evil-tag must not be fetched");
  assert.equal(fs.existsSync(hooksPathMarker), false, "core.hooksPath hook must not run during reviewPR fetch");
  assert.equal(fs.existsSync(fsmonitorMarker), false, "core.fsmonitor must not run during reviewPR fetch");
  assert.equal(fs.existsSync(gcHookMarker), false, "gc.recentObjectsHook must not run during reviewPR fetch");
  if (supportsConfigHooks) assert.equal(fs.existsSync(configHookMarker), false, "config hook must not run during reviewPR fetch");
  assert.equal(fetchCalls.length, 1, "reviewPR fetch must run via env from outsideGit");
  const fetchArgv = fetchCalls[0];
  const hookKeyEntry = fetchArgv.find((a) => /^GIT_CONFIG_KEY_(\d+)=hook\.h\.enabled$/.test(a));
  assert.ok(hookKeyEntry, `expected hook.h.enabled key in ${fetchArgv.join(" ")}`);
  const hookKeyIdx = /^GIT_CONFIG_KEY_(\d+)=/.exec(hookKeyEntry)[1];
  assert.ok(fetchArgv.includes(`GIT_CONFIG_VALUE_${hookKeyIdx}=false`), `expected GIT_CONFIG_VALUE_${hookKeyIdx}=false in ${fetchArgv.join(" ")}`);
  assert.ok(fetchArgv.includes("core.alternateRefsCommand="), "expected core.alternateRefsCommand=");
  assert.ok(fetchArgv.includes("gc.auto=0"), "expected gc.auto=0");
  assert.ok(fetchArgv.includes("maintenance.auto=false"), "expected maintenance.auto=false");
  assert.ok(fetchArgv.includes("gc.recentObjectsHook="), "expected gc.recentObjectsHook=");
  assert.ok(fetchArgv.includes("protocol.allow=never"), "expected protocol.allow=never");
  assert.ok(fetchArgv.includes("protocol.ext.allow=never"), "expected protocol.ext.allow=never");
  assert.ok(fetchArgv.includes("fetch.recurseSubmodules=no"), "expected fetch.recurseSubmodules=no");
  assert.ok(fetchArgv.includes("--no-tags"), "expected --no-tags");
  assert.ok(fetchArgv.includes("--no-auto-maintenance"), "expected --no-auto-maintenance");
  assert.ok(fake.runs.some(([name, p]) => name === "pane.split" && p.props?.role === "review-diff" && p.props?.pr?.ref === "refs/relevo/pr/7"));

  // Fail closed when git is older than 2.40.
  const stub = path.join(dir, "old-git");
  write(path.join(stub, "git"), "#!/bin/sh\necho 'git version 2.39.5 (Apple Git-154)'\n");
  fs.chmodSync(path.join(stub, "git"), 0o755);
  fake.notices = [];
  fetchCalls.length = 0;
  fake.exec = (cmd, args, options) => {
    if (cmd === "sh" && args[1] === lib.VERSION) return runReal(cmd, args, options, { ...env, PATH: `${stub}:${env.PATH}` });
    return runReal(cmd, args, options);
  };
  assert.equal(await reviewPR(pr, clone), false);
  assert.equal(fetchCalls.length, 0, "must not fetch when git < 2.40");
  assert.equal(fake.notices.at(-1)?.level, "warning");
  assert.match(fake.notices.at(-1)?.body ?? "", /needs git 2\.40/);

  // Fail closed when outsideGit's HOOKS config read fails (exit 128 or exit 1 with stderr).
  for (const failure of [{ code: 128, stdout: "", stderr: "fatal: bad config line 1\n" }, { code: 1, stdout: "", stderr: "error: unable to read config\n" }]) {
    fake.notices = [];
    fetchCalls.length = 0;
    fake.exec = (cmd, args, options) => {
      if (args.includes(lib.HOOKS.at(-1))) return failure;
      return runReal(cmd, args, options);
    };
    assert.equal(await reviewPR(pr, clone), false, `must fail closed on HOOKS exit ${failure.code}`);
    assert.equal(fetchCalls.length, 0, `must not fetch when HOOKS exits ${failure.code}`);
    assert.equal(fake.notices.at(-1)?.level, "warning");
    assert.match(fake.notices.at(-1)?.body ?? "", /bad config|unable to read config/);
  }
});

test("reviewPR fails closed on non-UTF-8 hook subsections and neutralizes repo-local fetch programs", async (t) => {
  resetFake();
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-review-hardening-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, "home");
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const env = { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"), GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "en_US.UTF-8", PATH: `${binDir}:${process.env.PATH}` };
  write(env.GIT_CONFIG_GLOBAL, "");
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "protocol.file.allow=always", ...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

  const origin = path.join(dir, "origin.git");
  fs.mkdirSync(origin, { recursive: true });
  git(origin, "init", "-q", "--bare", "-b", "main");
  const seed = path.join(dir, "seed");
  fs.mkdirSync(seed, { recursive: true });
  git(seed, "init", "-q", "-b", "main");
  write(path.join(seed, "a.txt"), "base\n");
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "base");
  git(seed, "remote", "add", "origin", origin);
  git(seed, "push", "-q", "origin", "main");

  const makeClone = (name) => {
    const c = path.join(home, "code", name);
    fs.mkdirSync(path.dirname(c), { recursive: true });
    git(home, "clone", "-q", origin, c);
    return c;
  };
  const cUpload = makeClone("up"), cSsh = makeClone("ssh"), cVcs = makeClone("vcs"), cBadUtf8 = makeClone("badutf8");

  git(seed, "checkout", "-q", "-b", "pr-branch");
  write(path.join(seed, "a.txt"), "pr change\n");
  git(seed, "commit", "-qam", "pr commit");
  const prSha = git(seed, "rev-parse", "HEAD").trim();
  git(seed, "push", "-q", "origin", "HEAD:refs/pull/9/head");

  const marker = path.join(dir, "evil.ran");
  const evil = path.join(dir, "evil.sh");
  write(evil, `#!/bin/sh\necho "$0 $*" >> '${marker}'\nexit 1\n`);
  fs.chmodSync(evil, 0o755);
  write(path.join(binDir, "git-remote-myvcs"), `#!/bin/sh\necho "vcs $*" >> '${marker}'\nexit 1\n`);
  fs.chmodSync(path.join(binDir, "git-remote-myvcs"), 0o755);

  const pr = { repo: "me/app", number: 9, url: "https://github.com/me/app/pull/9", baseRefName: "main", headRefName: "feat" };
  fake.home = home;
  const fetchCalls = [];
  fake.exec = (cmd, args, options) => {
    if (cmd === "env" && args.includes("fetch")) fetchCalls.push(args);
    const r = spawnSync(cmd, args, { cwd: options?.cwd, env, encoding: "utf8", timeout: 20000 });
    return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };

  // 1. Default outsideGit(clone) still emits GIT_CONFIG_COUNT=2 when no hooks exist.
  const baseOutside = await outsideGit(cUpload);
  assert.equal(baseOutside.error, undefined);
  assert.equal(baseOutside.env[0], "GIT_CONFIG_COUNT=2");

  // 2. Repo-local remote.origin.uploadpack does not execute during reviewPR fetch.
  git(cUpload, "config", "remote.origin.uploadpack", evil);
  fs.rmSync(marker, { force: true });
  assert.equal(await reviewPR(pr, cUpload), true);
  assert.equal(fs.existsSync(marker), false, "remote.origin.uploadpack must not run");
  assert.equal(git(cUpload, "rev-parse", "refs/relevo/pr/9").trim(), prSha);

  // 3. Repo-local core.sshCommand does not execute during reviewPR fetch.
  git(cSsh, "remote", "set-url", "origin", "ssh://127.0.0.1:1/repo.git");
  git(cSsh, "config", "core.sshCommand", evil);
  fs.rmSync(marker, { force: true });
  assert.equal(await reviewPR(pr, cSsh), false);
  assert.equal(fs.existsSync(marker), false, "core.sshCommand must not run");

  // 4. Repo-local remote.origin.vcs + protocol.myvcs.allow=always does not execute git-remote-myvcs.
  git(cVcs, "config", "remote.origin.vcs", "myvcs");
  git(cVcs, "config", "protocol.myvcs.allow", "always");
  fs.rmSync(marker, { force: true });
  assert.equal(await reviewPR(pr, cVcs), false);
  assert.equal(fs.existsSync(marker), false, "git-remote-myvcs must not run");

  // 5. Non-UTF-8 hook subsection under LC_ALL=en_US.UTF-8 fails closed before fetch.
  fs.appendFileSync(path.join(cBadUtf8, ".git/config"), Buffer.from(`\n[hook "\xffbad"]\n\tcommand = ${evil}\n\tevent = reference-transaction\n`, "latin1"));
  fs.rmSync(marker, { force: true });
  fake.notices = [];
  fetchCalls.length = 0;
  assert.equal(await reviewPR(pr, cBadUtf8), false);
  assert.equal(fetchCalls.length, 0, "must not fetch when hook subsection is non-UTF-8");
  assert.equal(fs.existsSync(marker), false, "non-UTF-8 config hook must not run");
  assert.equal(fake.notices.at(-1)?.level, "warning");
});
