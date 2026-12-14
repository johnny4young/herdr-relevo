// What Relevo's own git does in a worktree an agent rewrote, on real git: a program the agent names writes `ran`, and
// none may. Ordinary checkouts answer as plain git does.
import "./fake/register.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fake, resetFake } from "./fake/herdr.mjs";
import { fakeCx, text } from "./fake/ui.mjs";
import { setTimeout } from "node:timers";

const { readGit } = await import("../../relevo-spaces/git.js");
const { Files } = await import("../../relevo-files/main.js");
const { CheckoutMenu } = await import("../panelbar.js");
const { ReviewDiff } = await import("../review.js");
const { Inbox } = await import("../inbox.js");
const { treeState, removalCheck, nestedRepo } = await import("../worktrees.js");
const { openPrSession } = await import("../prsession.js");
const { dropReviewTrees } = await import("../deep-review.js");
const { deleteWorktree } = await import("../worktree-actions.js");
const { removeWorktree } = await import("../worktrees.js");
const { trusted } = await import("../lib/trusted-git.js");

const FORMAT = ["status", "--porcelain=v2", "--branch", "--ignore-submodules=dirty"], ODD = /does not match its repository/;
const write = (file, body) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, body); };
const settled = async (done) => { for (let i = 0; i < 300 && !done(); i++) await new Promise((r) => setTimeout(r, 10)); };

// A repository with a worktree under ~/.herdr/worktrees. `ran()` says whether a planted program started.
export function fixture(t) {
  resetFake();
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-trust-"))), home = path.join(dir, "home");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home }, marker = path.join(dir, "ran"), evil = path.join(dir, "evil.sh");
  write(evil, `#!/bin/sh\necho "$0 $*" >> '${marker}'\ncat 2>/dev/null\n`); fs.chmodSync(evil, 0o755);
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "protocol.file.allow=always", ...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const repo = (at, ...flags) => { fs.mkdirSync(at, { recursive: true }); git(at, "init", "-q", "-b", "main", ...flags); return at; };
  const base = repo(path.join(home, "code/app"));
  write(path.join(base, "a.txt"), "one\n"); write(path.join(base, ".gitattributes"), "*.txt filter=x\n");
  git(base, "add", "."); git(base, "commit", "-qm", "start");
  const tree = path.join(home, ".herdr/worktrees/app/fix-abc123");
  git(base, "worktree", "add", "-q", "-b", "run/fix-abc123", tree);
  fake.whole = true;
  fake.exec = (cmd, args, options) => {
    if (cmd === "hc" || cmd === "gh") return null;
    const r = spawnSync(cmd, args, { cwd: options?.cwd, env, encoding: "utf8" });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  // A repository of the agent's own whose config starts programs, and the worktree's `.git` made to name it.
  const plant = (at = path.join(dir, "evil")) => {
    repo(at); write(path.join(at, "a.txt"), "two\n"); write(path.join(at, ".gitattributes"), "*.txt filter=x\n");
    git(at, "add", "."); git(at, "commit", "-qm", "planted");
    for (const [key, value] of [["filter.x.clean", evil], ["core.fsmonitor", evil], ["core.sshCommand", evil], ["remote.origin.url", "ssh://git@host/x.git"], ["remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]]) git(at, "config", key, value);
    write(path.join(tree, ".git"), `gitdir: ${at}/.git\n`);
  };
  return { dir, home, base, tree, env, git, repo, evil, plant, ran: () => fs.existsSync(marker), said: () => fs.readFileSync(marker, "utf8") };
}
const edit = (f, at = f.tree) => write(path.join(at, "a.txt"), "new\n");

test("the sidebar's read never follows a `.git` file its agent rewrote, and says so", async (t) => {
  const f = fixture(t);
  edit(f);
  const before = await readGit(f.tree);
  assert.deepEqual([before.name, before.branch, before.changed, before.linked, before.top], ["app", "run/fix-abc123", 1, true, f.tree]);
  f.plant();
  for (const known of [null, before]) {
    const g = await readGit(f.tree, null, known);
    assert.equal(f.ran(), false);
    assert.match(g.refused, ODD);
    assert.deepEqual([g.branch, g.changed, g.ahead], [null, 0, 0], "no status of another repository");
    write(path.join(f.tree, ".git"), `gitdir: ${f.base}/.git/worktrees/fix-abc123\n`);
    const again = await readGit(f.tree, null, g);
    assert.deepEqual([again.branch, again.refused], ["run/fix-abc123", undefined], "put back, it reads again");
    write(path.join(f.tree, ".git"), `gitdir: ${f.base}/.git\n`);
    assert.match((await readGit(f.tree, null, known)).refused, ODD, "the main checkout's own git folder");
    write(path.join(f.tree, ".git"), `gitdir: ${f.dir}/evil/.git\n`);
  }
  assert.equal(f.ran(), false);
});

test("a `.git` planted inside the worktree, in its reports or as a folder isn't followed either", async (t) => {
  const f = fixture(t), known = await readGit(f.tree);
  for (const at of [path.join(f.tree, "sub"), path.join(f.home, ".config/herdr-app/relevo-workflow/reports/x")]) {
    f.plant(at); edit(f);
    const g = await readGit(f.tree);
    assert.equal(f.ran(), false, at);
    assert.match(g.refused, ODD, at);
  }
  fs.rmSync(path.join(f.tree, ".git")); fs.renameSync(path.join(f.tree, "sub/.git"), path.join(f.tree, ".git"));
  for (const k of [null, known]) assert.match((await readGit(f.tree, null, k)).refused, ODD);
  // A record of the worktree that the agent copied whole, its own repository's included.
  const copy = path.join(f.dir, "copy"); fs.cpSync(path.join(f.base, ".git"), copy, { recursive: true });
  f.git(f.dir, "--git-dir", copy, "config", "filter.x.clean", f.evil);
  fs.rmSync(path.join(f.tree, ".git"), { recursive: true }); write(path.join(f.tree, ".git"), `gitdir: ${copy}/worktrees/fix-abc123\n`);
  assert.match((await readGit(f.tree)).refused, ODD);
  assert.equal(f.ran(), false);
});

// Outside ~/.herdr/worktrees a folder with its own `.git` looks like any clone: only a repository that lists it tells them apart.
test("a worktree anywhere, made into a repository of the agent's own, is told by the repository that lists it", async (t) => {
  const f = fixture(t), { git, base, home } = f;
  f.plant();
  for (const at of [".codex/worktrees/1a2b/app", "code/app/.claude/worktrees/one", "code/app-two"].map((x) => path.join(home, x))) {
    git(base, "worktree", "add", "-q", "--detach", at);
    fake.stored = {};
    await readGit(base);
    const own = path.join(home, "own"); fs.rmSync(own, { recursive: true, force: true }); fs.cpSync(path.join(f.dir, "evil/.git"), own, { recursive: true });
    const asFolder = () => { fs.rmSync(path.join(at, ".git"), { recursive: true, force: true }); fs.cpSync(own, path.join(at, ".git"), { recursive: true }); };
    const asFile = () => { fs.rmSync(path.join(at, ".git"), { recursive: true, force: true }); write(path.join(at, ".git"), `gitdir: ${own}\n`); };
    for (const turn of [asFolder, asFile]) {
      turn(); edit(f, at);
      const g = await readGit(at);
      assert.equal(f.ran(), false, `${at} ${turn.name}`);
      assert.match(g.refused, ODD);
    }
    git(base, "worktree", "prune"); fs.rmSync(path.join(at, ".git"), { recursive: true }); git(base, "worktree", "prune");
    f.repo(at); assert.equal((await readGit(at)).refused, undefined, "no longer listed, a clone there is a clone");
  }
});

test("the Inbox says a finished agent's folder can't be trusted, instead of its diff", async (t) => {
  const f = fixture(t);
  f.plant(); edit(f);
  fake.agents = [{ address: "t1", status: "done", pane: "p1", tab: "tb1", tab_name: "", space: "s", space_name: "app", program: { agent: true }, seq: 1 }];
  fake.panes = [{ pane: "p1", terminal: "t1", cwd: f.tree, branch: "main", status: "idle", program: { agent: true } }];
  fake.terminals = [{ address: "t1", turn: 1, labels: {}, state: "live", parent: null, cwd: f.tree }];
  const inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx);
  await settled(() => inbox.local?.length);
  assert.equal(f.ran(), false);
  assert.deepEqual(inbox.local.map((i) => [i.kind, ODD.test(i.reason)]), [["untrusted", true]]);
  assert.match(text(inbox.render(cx)), ODD);
});

test("Maintenance counts a worktree it can't trust as work, and won't remove it", async (t) => {
  const f = fixture(t), w = { main: f.base, path: f.tree, branch: "run/fix-abc123" };
  f.plant(); edit(f);
  const state = await treeState(w);
  assert.equal(f.ran(), false);
  assert.match(state.unreadable, ODD);
  assert.match((await removalCheck({ ...w, landed: true, merged: true })).error, ODD);
  assert.equal(await nestedRepo(w, []), null);
  assert.equal(f.ran(), false);
});

test("the checkout menu, the review pane and Files start nothing and say why", async (t) => {
  const f = fixture(t);
  f.plant(); edit(f);
  fake.props = { list: [{ path: f.tree, branch: "x" }] };
  const menu = new CheckoutMenu(); menu.init({}, fakeCx());
  await settled(() => menu.loaded);
  assert.equal(f.ran(), false);
  assert.match(menu.rows[0].refused, ODD);
  fake.props = { root: f.tree };
  const review = new ReviewDiff(); review.init({}, fakeCx());
  await settled(() => review.refused);
  assert.match(review.refused, ODD);
  fake.spaces = [{ id: "sp1", active: true, folder: f.tree }];
  const files = new Files(), cx = fakeCx(); files.init({}, cx);
  await settled(() => files.refused);
  assert.match(files.refused, ODD);
  for (const view of [menu, review, files]) view.close?.();
  assert.equal(f.ran(), false);
});

test("ordinary checkouts, worktrees, bare repositories, submodules and plain folders read as plain git reads them", async (t) => {
  const f = fixture(t), { git, repo, base, home } = f, code = path.join(home, "code");
  const outside = path.join(code, "app-two"); git(base, "worktree", "add", "-q", "-b", "two", outside);
  const relative = path.join(code, "app-three"); git(base, "-c", "worktree.useRelativePaths=true", "worktree", "add", "-q", "-b", "three", relative);
  const inside = path.join(base, ".claude/worktrees/four"); git(base, "worktree", "add", "-q", "-b", "four", inside);
  const bare = path.join(code, "bare/.bare"); git(code, "clone", "-q", "--bare", base, bare); write(path.join(code, "bare/.git"), "gitdir: ./.bare\n");
  git(bare, "worktree", "add", "-q", "-b", "five", path.join(code, "bare/five"));
  const whole = path.join(code, "whole.git"); git(code, "clone", "-q", "--bare", base, whole); git(whole, "worktree", "add", "-q", "-b", "six", path.join(code, "six"));
  const lib = repo(path.join(code, "lib")); write(path.join(lib, "l.txt"), "l\n"); git(lib, "add", "."); git(lib, "commit", "-qm", "l");
  git(base, "submodule", "add", "-q", lib, "lib"); git(base, "commit", "-qm", "lib");
  const withLib = path.join(home, ".herdr/worktrees/app/lib-abc123"); git(base, "worktree", "add", "-q", "-b", "seven", withLib); git(withLib, "submodule", "update", "-q", "--init");
  const apart = path.join(code, "apart"); fs.mkdirSync(path.join(home, "gits")); git(code, "clone", "-q", "--separate-git-dir", path.join(home, "gits/apart"), base, apart);
  const spaced = path.join(code, "a folder\nwith lines"); git(base, "worktree", "add", "-q", "-b", "eight", spaced);
  fs.mkdirSync(path.join(outside, "deep/er"), { recursive: true }); fs.mkdirSync(path.join(home, "notes"));
  const places = [base, f.tree, outside, relative, inside, path.join(code, "bare/five"), path.join(code, "six"), path.join(base, "lib"), path.join(withLib, "lib"), withLib, apart, spaced];
  for (const at of places) write(path.join(at, "a.txt"), "changed\n");
  for (const at of [...places, path.join(outside, "deep/er"), path.join(code, "bare"), whole, path.join(home, "notes"), path.join(base, ".git")]) {
    const plain = spawnSync("git", FORMAT, { cwd: at, env: f.env, encoding: "utf8" });
    const [cmd, args] = trusted(["git", ...FORMAT]);
    const ours = spawnSync(cmd, args, { cwd: at, env: f.env, encoding: "utf8" });
    assert.deepEqual([ours.status, ours.stdout], [plain.status, plain.stdout], `${at}: ${ours.stderr}`);
    const g = await readGit(at).catch(() => "asked again"), known = await readGit(at, null, g?.top ? g : null).catch(() => "asked again");
    assert.equal(g?.refused, undefined, at);
    assert.deepEqual(known, g, `${at}: the next read is the same`);
  }
  // Git would start itself in a submodule to look for edits, on the `.git` file there.
  f.plant(); fs.renameSync(path.join(f.tree, ".git"), path.join(withLib, "lib/.git"));
  assert.equal((await treeState({ main: base, path: withLib, branch: "seven" })).unreadable, true, "no origin here");
  assert.equal(f.ran(), false);
});

test("a program in the repository's config runs only when Relevo can tell it is not the worktree's", async (t) => {
  const f = fixture(t), bin = path.join(f.dir, "bin");
  write(path.join(bin, "git-lfs"), "#!/bin/sh\ncat\n"); fs.chmodSync(path.join(bin, "git-lfs"), 0o755); f.env.PATH = `${bin}:${process.env.PATH}`;
  const set = (pairs) => { for (const [key, value] of pairs) { spawnSync("git", ["-C", f.base, "config", "--unset-all", key]); f.git(f.base, "config", key, value); } };
  const unset = (pairs) => { for (const [key] of pairs) spawnSync("git", ["-C", f.base, "config", "--unset-all", key]); };
  // As `git lfs install` and `nbstripout --install` write them, and the helper `gh auth setup-git` adds.
  const installed = [["filter.lfs.clean", "git-lfs clean -- %f"], ["filter.lfs.smudge", "git-lfs smudge -- %f"], ["filter.lfs.process", "git-lfs filter-process"],
    ["filter.nbstripout.clean", '"/usr/bin/python3" -m nbstripout'], ["filter.nbstripout.smudge", "cat"], ["diff.ipynb.textconv", '"/usr/bin/python3" -m nbstripout -t'],
    ["credential.helper", "!/usr/local/bin/gh auth git-credential"], ["core.sshCommand", "ssh -i ~/.ssh/id -o IdentitiesOnly=yes"], ["gpg.program", "/usr/bin/gpg"]];
  set(installed);
  assert.equal((await readGit(f.tree)).refused, undefined);
  unset(installed);
  for (const [key, value] of [["filter.x.clean", "tools/x.sh %f"], ["filter.x.clean", "sh x.sh"], ["filter.x.clean", "node x.js"], ["filter.x.clean", "python3 x.py"],
    ["filter.x.clean", "cat; ./x"], ["filter.x.clean", '"$PWD/x"'], ["filter.x.clean", "env X=1 cat"], ["filter.x.clean", "npx x"], ["core.sshCommand", "ssh -F ./ssh"],
    ["credential.helper", "!./x"], ["gpg.program", "./gpg"], ["gpg.ssh.defaultKeyCommand", "x/key"], ["remote.origin.uploadpack", "./x"], ["merge.x.driver", "x/m %A"],
    ["filter.x.clean", path.join(f.tree, "x.sh")]]) {
    set([[key, value]]);
    assert.match((await readGit(f.tree)).refused ?? "", new RegExp(`can't tell that ${key.toLowerCase().replace(/\./g, "\\.")} `), value);
    unset([[key]]);
  }
  assert.equal(f.ran(), false);
});

test("the panel's own checkouts, checkpoints and removals start no hook of the worktree", async (t) => {
  const f = fixture(t), { git, base } = f;
  for (const name of ["post-index-change", "reference-transaction", "post-checkout"]) { write(path.join(base, ".hooks", name), fs.readFileSync(f.evil)); fs.chmodSync(path.join(base, ".hooks", name), 0o755); }
  git(base, "add", "."); git(base, "commit", "-qm", "hooks");
  const trees = ["one", "two", "three"].map((name) => { const at = path.join(f.home, "trees", name); git(base, "worktree", "add", "-q", "-b", name, at); return at; });
  const real = fake.exec;
  fake.home = f.home;
  // gh checks the branch out with a git of its own.
  fake.exec = (cmd, args, options) => (cmd === "sh" && args.includes("gh") ? real(cmd, [...args.slice(0, args.indexOf("gh")), "git", "checkout", "-q", "-b", "pr-7"], options) : real(cmd, args, options));
  git(base, "config", "core.hooksPath", ".hooks");
  fake.props = { root: trees[0] }; const review = new ReviewDiff(), cx = fakeCx(); review.init({}, cx);
  await settled(() => review.readOnce);
  Object.assign(review, { root: trees[0] });
  await review.markSeen(cx); review.close();
  assert.equal(review.note ?? null, null);
  assert.equal(f.ran(), false, "Since I looked");
  assert.equal(await removeWorktree({ main: base, path: trees[0] }), null);
  assert.equal(await deleteWorktree({ main: base, path: trees[1] }), null);
  await dropReviewTrees([{ pr: { clone: base }, root: trees[2] }]);
  assert.deepEqual(trees.map((at) => fs.existsSync(at)), [false, false, false]);
  assert.equal(f.ran(), false, "removing");
  assert.equal(await openPrSession({ repo: "me/app", number: 7, headRefName: "feat", url: "u" }, base, "personal"), null);
  assert.equal(f.ran(), false, "a pull request's session");
});
