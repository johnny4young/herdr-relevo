// The Spaces sidebar: one row per repo under its folder, worktrees under their checkout, and the order ⌃1…⌃9 follow.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake, calls } from "./fake/herdr.mjs";
import { fakeCx, find, flush, text } from "./fake/ui.mjs";

const { default: Spaces } = await import("../../relevo-spaces/main.js");
const { buildModel, movesTo, branchNote, where } = await import("../../relevo-spaces/model.js");
const { folderFor, compileRule } = await import("../../relevo-spaces/folders.js");
const { readGit } = await import("../../relevo-spaces/git.js");

const FOLDERS = {
  list: [
    { id: "work", name: "Work", color: "ansi4", path: "~/code", match: "acme-api, acme-web" },
    { id: "personal", name: "Personal", color: "ansi2", path: "~/code", match: "~" },
  ],
  of: {},
};
const space = (id, name, cwd, over = {}) => ({ id, name, folder: cwd, machine: null, active: false, status: null, tabs: [{ id: `tb-${id}` }], ...over });
const pane = (id, cwd) => ({ pane: `p-${id}`, terminal: `t-${id}`, tab: `tb-${id}`, cwd, program: { shell: true } });
const repo = (dir, over = {}) => ({ name: dir.split("/").pop(), branch: "main", ahead: 0, behind: 0, changed: 0, repo: JSON.stringify([null, `${dir}/.git`]), gitDir: `${dir}/.git`, linked: false, ...over });

beforeEach(() => resetFake());

test("folder rules take bare repo names anywhere in the path and ~ paths from home", () => {
  assert.ok(compileRule("acme-api").test("/home/test/code/acme-api/src"));
  assert.equal(compileRule("acme-api").test("/home/test/code/acme-api-old"), false);
  assert.ok(compileRule("~").test("/Users/me/code/x"));
  assert.ok(compileRule("~/code/client-*").test("/home/test/code/client-a"));
  assert.equal(folderFor("sp1", "/home/test/code/acme-web", FOLDERS).id, "work");
  assert.equal(folderFor("sp1", "/home/test/code/blog", FOLDERS).id, "personal");
  assert.equal(folderFor("sp1", "/home/test/code/acme-web", { ...FOLDERS, of: { sp1: "personal" } }).id, "personal");
});

test("spaces group by folder in the folders' order, and the order lists every space as shown", () => {
  const spaces = [space("a", "blog", "/home/test/code/blog"), space("b", "acme-api", "/home/test/code/acme-api"), space("c", "notes", "/home/test/notes")];
  const m = buildModel({ spaces, panes: [], folders: FOLDERS });
  assert.deepEqual(m.groups.map((g) => [g.id, g.rows.map((r) => r.w.id)]), [["work", ["b"]], ["personal", ["a", "c"]]]);
  assert.deepEqual(m.order, ["b", "a", "c"]);
});

test("a worktree's space sits under its checkout, in the checkout's folder, wherever it was made", () => {
  const spaces = [space("wt", "fix-login", "/home/test/wt/fix-login"), space("main", "acme-api", "/home/test/code/acme-api")];
  const git = {
    [where(spaces[0], [])]: repo("/home/test/wt/fix-login", { branch: "fix-login", linked: true, repo: JSON.stringify([null, "/home/test/code/acme-api/.git"]) }),
    [where(spaces[1], [])]: repo("/home/test/code/acme-api"),
  };
  const m = buildModel({ spaces, panes: [], git, folders: FOLDERS });
  assert.deepEqual(m.groups[0].rows.map((r) => [r.w.id, r.tree]), [["main", null], ["wt", "last"]]);
  assert.deepEqual(m.order, ["main", "wt"]);
});

test("a space follows its first terminal's live folder", () => {
  const spaces = [space("a", "acme-api", "/home/test")];
  const m = buildModel({ spaces, panes: [pane("a", "/home/test/code/acme-api")], folders: FOLDERS });
  assert.equal(m.groups.find((g) => g.rows.length).id, "work");
});

test("moves count the ones before them", () => {
  assert.deepEqual(movesTo(["a", "b", "c"], ["c", "a", "b"]), [{ id: "c", index: 1 }]);
  assert.deepEqual(movesTo(["a", "b", "c"], ["a", "b", "c"]), []);
  assert.deepEqual(movesTo(["a", "b", "c", "d"], ["d", "c", "a", "b"]), [{ id: "d", index: 1 }, { id: "c", index: 2 }]);
});

test("the branch shows only when unusual", () => {
  assert.equal(branchNote(repo("/x"), "x"), null);
  assert.equal(branchNote(repo("/x", { branch: "feat/limits" }), "x"), "feat/limits");
  assert.equal(branchNote(repo("/x", { branch: "spike" }), "Spike"), null);
  assert.equal(branchNote(repo("/x", { branch: null }), "x"), "detached");
  assert.equal(branchNote(null, "x"), null);
});

test("git's counts and changed files come back in three reads, then one", async () => {
  fake.exec = (cmd, args) => {
    const a = args.join(" ");
    if (a.includes("--show-toplevel")) return { stdout: "/home/test/code/acme-api\n" };
    if (a.includes("--git-common-dir")) return { stdout: "/home/test/code/acme-api/.git\n" };
    if (a.includes("status")) return { stdout: "# branch.head feat/limits\n# branch.ab +2 -1\n1 .M N... 100644 100644 100644 a b a.js\n? b.js\n" };
    return null;
  };
  const g = await readGit("/home/test/code/acme-api");
  assert.deepEqual({ name: g.name, branch: g.branch, ahead: g.ahead, behind: g.behind, changed: g.changed, linked: g.linked }, { name: "acme-api", branch: "feat/limits", ahead: 2, behind: 1, changed: 2, linked: false });
  const reads = calls(/^git /);
  assert.ok(reads.length === 3 && reads.every((line) => /^git (rev-parse|status) /.test(line)), reads.join("\n"));
  assert.match(reads.find((line) => line.includes(" status ")), /--porcelain=v2 --branch.*--ignore-submodules=all/);
  const before = calls(/^git /).length;
  const refreshed = await readGit("/home/test/code/acme-api", null, g);
  assert.equal(calls(/^git /).length - before, 1, "subsequent refresh uses one git status call");
  assert.equal(refreshed.branch, "feat/limits");
});

test("not a repo is remembered; a git that can't answer is asked again", async () => {
  fake.exec = () => ({ code: 128, stderr: "fatal: not a git repository" });
  assert.equal(await readGit("/home/test/notes"), null);
  fake.exec = () => ({ code: 1, stderr: "connection lost" });
  await assert.rejects(readGit("/home/test/notes"));
});

async function open(spaces, panes = []) {
  fake.spaces = spaces;
  fake.panes = panes;
  fake.stored["space-folders"] = { "": JSON.parse(JSON.stringify(FOLDERS)) };
  fake.exec = (cmd, args, options) => {
    const a = args.join(" "), cwd = options?.cwd ?? "";
    if (a.includes("--show-toplevel")) return { stdout: `${cwd}\n` };
    if (a.includes("--git-common-dir")) return { stdout: `${cwd}/.git\n` };
    if (a.includes("status")) {
      const branch = cwd.endsWith("acme-api") ? "feat/limits" : "main";
      const ab = cwd.endsWith("acme-api") ? "+3 -0" : "+0 -0";
      const dirty = cwd.endsWith("blog") ? "1 .M N... 0 0 0 a b a\n1 .M N... 0 0 0 a b b\n" : "";
      return { stdout: `# branch.head ${branch}\n# branch.ab ${ab}\n${dirty}` };
    }
    return null;
  };
  const mod = new Spaces(), cx = fakeCx();
  mod.init({}, cx);
  cx.fire(500);
  await flush();
  return { mod, cx, ui: () => mod.render(cx) };
}

test("each folder heads its spaces, and a row says its unusual branch, ahead count and changed files", async () => {
  const { ui } = await open([space("a", "blog", "/home/test/code/blog"), space("b", "acme-api", "/home/test/code/acme-api")]);
  const shown = text(ui());
  assert.ok(shown.indexOf("WORK") < shown.indexOf("acme-api") && shown.indexOf("acme-api") < shown.indexOf("PERSONAL"), shown);
  assert.match(text(find(ui(), "space-b")), /feat\/limits ↑3/);
  assert.match(text(find(ui(), "space-a")), /±2/);
  assert.doesNotMatch(text(find(ui(), "space-a")), /main/);
});

test("the spaces move so ⌃1…⌃9 follow the list", async () => {
  const { ui } = await open([space("a", "blog", "/home/test/code/blog"), space("b", "acme-api", "/home/test/code/acme-api")]);
  ui();
  assert.deepEqual(fake.runs.filter(([n]) => n === "space.move").map(([, a]) => a), [{ id: "b", index: 1 }]);
  ui();
  assert.equal(fake.runs.filter(([n]) => n === "space.move").length, 1, "the same move is not sent again before its echo");
});

test("dropping a space on another folder puts it there", async () => {
  const { mod, cx, ui } = await open([space("b", "acme-api", "/home/test/code/acme-api"), space("a", "blog", "/home/test/code/blog")]);
  const row = find(ui(), "space-a");
  row.handlers["on_mouse_down:left"]({}, cx);
  const head = find(ui(), "folder-work");
  head.handlers.on_mouse_move({}, cx);
  head.handlers["on_mouse_up:left"]({}, cx);
  assert.equal(fake.stored["space-folders"][""].of.a, "work");
  assert.equal(mod.pressed, null);
});

test("a click on a row shows its space; a click on a folder folds it", async () => {
  const { cx, ui } = await open([space("a", "blog", "/home/test/code/blog")]);
  const row = find(ui(), "space-a");
  row.handlers["on_mouse_down:left"]({}, cx);
  row.handlers["on_mouse_up:left"]({}, cx);
  assert.deepEqual(fake.runs.at(-1), ["space.select", { id: "a" }]);
  find(ui(), "folder-personal").handlers.on_click({}, cx);
  assert.equal(fake.stored["space-folders"][""].list.find((f) => f.id === "personal").folded, true);
  assert.equal(find(ui(), "space-a"), null);
});

test("a new folder goes before the default one, and a context's folder can't be deleted", async () => {
  fake.stored["space-folders"] = { "": JSON.parse(JSON.stringify(FOLDERS)) };
  fake.stored["relevo.setup"] = { contexts: [{ key: "personal" }, { key: "work" }] };
  fake.props = { editFolder: null, overlay: 7 };
  const cx = fakeCx(), editor = new Spaces();
  editor.init({}, cx);
  editor.name.type("Clients", cx);
  editor.match.type("client-*", cx);
  find(editor.render(cx), "folder-save").handlers.on_click({}, cx);
  const list = fake.stored["space-folders"][""].list;
  assert.deepEqual(list.map((f) => f.name), ["Work", "Clients", "Personal"]);
  assert.equal(list[1].match, "client-*");
  assert.deepEqual(fake.closedOverlays, [7]);
  fake.props = { folderMenu: "work" };
  const menu = new Spaces();
  menu.init({}, cx);
  assert.equal(find(menu.render(cx), "folder-delete"), null);
  fake.props = { folderMenu: list[1].id };
  assert.ok(find(menu.render(cx), "folder-delete"));
});

test("a new space in a folder starts in its path with ~ expanded", async () => {
  const { cx, ui } = await open([space("a", "blog", "/home/test/code/blog")]);
  find(ui(), "folder-new-personal").handlers.on_click({}, cx);
  await flush();
  assert.deepEqual(fake.runs.at(-1), ["space.new", { folder: "/home/test/code", machine: "" }]);
  fake.props = { folderMenu: "personal" };
  const menu = new Spaces();
  menu.init({}, cx);
  fake.runs.length = 0;
  find(menu.render(cx), "folder-space").handlers.on_click({}, cx);
  await flush();
  assert.deepEqual(fake.runs.at(-1), ["space.new", { folder: "/home/test/code", machine: "" }]);
});

test("a folder whose path was moved or deleted says so instead of opening a space", async () => {
  const { cx, ui } = await open([space("a", "blog", "/home/test/code/blog")]);
  fake.exec = (cmd) => (cmd === "test" ? { code: 1 } : null);
  find(ui(), "folder-new-personal").handlers.on_click({}, cx);
  await flush();
  assert.equal(fake.runs.some(([n]) => n === "space.new"), false);
  assert.match(fake.notices.at(-1).body, /\/home\/test\/code was moved, deleted/);
});

test("a space whose folder was deleted drops its stale branch and says the folder is gone", async () => {
  const { mod, cx, ui } = await open([space("b", "acme-api", "/home/test/code/acme-api")]);
  assert.match(text(find(ui(), "space-b")), /feat\/limits/);
  fake.exec = (cmd) => {
    if (cmd === "test") return { code: 1 };
    throw Error("no such folder");
  };
  await mod.check(JSON.stringify([null, "/home/test/code/acme-api"]), cx);
  const row = text(find(ui(), "space-b"));
  assert.match(row, /folder gone/);
  assert.doesNotMatch(row, /feat\/limits/);
});

test("a drag let go outside the list ends when the pointer leaves it", async () => {
  const { mod, cx, ui } = await open([space("a", "blog", "/home/test/code/blog"), space("b", "acme-api", "/home/test/code/acme-api")]);
  Object.assign(mod, { pressed: "a", over: "x" });
  find(ui(), "spaces-list").handlers.on_hover(false, cx);
  assert.deepEqual([mod.pressed, mod.over], [null, null]);
  mod.pressed = null;
  find(ui(), "spaces-list").handlers.on_hover(false, cx);
  assert.equal(mod.pressed, null, "leaving without a drag changes nothing");
});

test("a folder's new space opens on this computer even when a remote space is focused", async () => {
  const { cx, ui } = await open([space("a", "blog", "/home/test/code/blog"), space("box/b", "api", "/srv/api", { machine: "box" })]);
  fake.focused = { space: "box/b" };
  find(ui(), "folder-new-personal").handlers.on_click({}, cx);
  await flush();
  assert.deepEqual(fake.runs.at(-1), ["space.new", { folder: "/home/test/code", machine: "" }]);
});

test("New space follows the focused space's machine, and opens here when that machine can't be reached", async () => {
  const { cx, ui } = await open([space("a", "blog", "/home/test/code/blog"), space("box/b", "api", "/srv/api", { machine: "box" })]);
  fake.focused = { space: "box/b" };
  fake.machines = [{ name: null, layout: "ready" }, { name: "box", layout: "ready" }];
  find(ui(), "space-new").handlers.on_click({}, cx);
  assert.deepEqual(fake.runs.at(-1), ["space.new", {}]);
  fake.machines[1].layout = "unavailable";
  find(ui(), "space-new").handlers.on_click({}, cx);
  assert.deepEqual(fake.runs.at(-1), ["space.new", { machine: "" }]);
});

test("another machine's group folds and opens again from its header", async () => {
  const { cx, ui } = await open([space("a", "blog", "/home/test/code/blog"), space("box/b", "api", "/srv/api", { machine: "box" })]);
  assert.ok(find(ui(), "space-box/b"));
  find(ui(), "folder-machine:box").handlers.on_click({}, cx);
  assert.equal(find(ui(), "space-box/b"), null);
  assert.ok(find(ui(), "folder-machine:box"));
  find(ui(), "folder-machine:box").handlers.on_click({}, cx);
  assert.ok(find(ui(), "space-box/b"));
});

test("each other machine gets its own color on its group and its spaces, and says when it's offline", async () => {
  fake.machines = [{ name: null, layout: "ready" }, { name: "box", layout: "ready" }, { name: "lab", layout: "unavailable" }];
  const { ui } = await open([
    space("a", "blog", "/home/test/code/blog"),
    space("box/b", "api", "/srv/api", { machine: "box" }),
    space("lab/c", "web", "/srv/web", { machine: "lab" }),
  ]);
  const dot = (id) => find(ui(), `avatar-${id}`).items.find((c) => typeof c === "object")?.fill;
  assert.equal(dot("a"), undefined, "a local space has no machine mark");
  assert.ok(dot("box/b") && dot("lab/c") && dot("box/b") !== dot("lab/c"));
  assert.equal(find(ui(), "folder-machine:box").items[1].ink, dot("box/b"), "the group's icon wears the machine's color");
  assert.doesNotMatch(text(find(ui(), "folder-machine:box")), /offline/);
  assert.match(text(find(ui(), "folder-machine:lab")), /offline/);
});

test("a machine that waits for a login says so, with why in its tooltip and Log in opening a space here to type it", async () => {
  fake.machines = [{ name: null, layout: "ready" }, { name: "lab", layout: "unavailable" }, { name: "box", layout: "unavailable" }];
  fake.stored["relevo.machines"] = { lab: { state: "needs_login", why: null }, box: { state: "unreachable", why: "No route to host" } };
  const { ui } = await open([space("lab/c", "web", "/srv/web", { machine: "lab" }), space("box/b", "api", "/srv/api", { machine: "box" })]);
  assert.match(text(find(ui(), "folder-machine:lab")), /needs login.*Log in/);
  assert.match(text(find(ui(), "folder-machine:box")), /offline/);
  assert.equal(find(ui(), "login-machine:box"), null, "nothing to type for a machine that can't be reached");
  assert.equal(find(ui(), "away-machine:box").tip, "No route to host");
  find(ui(), "login-machine:lab").handlers.on_click({}, { stop_propagation() {} });
  assert.deepEqual(fake.runs.at(-1), ["space.new", { name: "Log in to lab", argv: ["hc", "machine", "login", "lab"], machine: "" }]);
});

test("route_id machines bridge through relevo.machines for color, human label, tooltips, Log in, and newSpace", async () => {
  fake.machines = [{ name: null, layout: "ready" }, { name: "box", layout: "ready" }, { name: "lab", layout: "unavailable" }];
  fake.stored["relevo.machines"] = {
    "core:c2": { state: "needs_login", why: "SSH key refused", name: "lab" },
    lab: { state: "needs_login", why: "SSH key refused", name: "lab" },
  };
  const { machineLook, logIn } = await import("../../relevo-spaces/folders.js");
  const { ui } = await open([
    space("box/b", "api", "/srv/api", { machine: "box" }),
    space("core:c2/c", "web", "/srv/web", { machine: "core:c2" }),
  ]);
  const wide = ui();
  const labColor = machineLook("lab", fake.machines).color;
  assert.equal(find(wide, "folder-machine:core:c2").items[1].ink, labColor);
  assert.match(text(find(wide, "folder-machine:core:c2")), /^LAB 1 needs login Log in$/);
  assert.match(find(wide, "space-core:c2/c").tip, /^lab \(needs login\) · \/srv\/web/);

  // Compact sidebar tooltip also shows the resolved human name, not the raw route_id.
  fake.layout = { id: "root", children: [{ id: "sidebar", size: { px: 60 } }] };
  const rail = ui();
  assert.equal(find(rail, "space-core:c2/c").tip, "web · lab (needs login)");
  fake.layout = null;

  // Log in passes the human machine name to hc machine login.
  find(wide, "login-machine:core:c2").handlers.on_click({}, { stop_propagation() {} });
  assert.deepEqual(fake.runs.at(-1), ["space.new", { name: "Log in to lab", argv: ["hc", "machine", "login", "lab"], machine: "" }]);

  // New space falls back to local when the focused route_id machine is unavailable.
  fake.focused = { space: "core:c2/c" };
  find(wide, "space-new").handlers.on_click({}, fakeCx());
  assert.deepEqual(fake.runs.at(-1), ["space.new", { machine: "" }]);

  // Unsafe selectors in logIn fail closed.
  const before = fake.runs.length;
  logIn("-bad");
  logIn("core:c2");
  assert.equal(fake.runs.length, before);
});

test("MachineWatch.tick feeds Spaces end-to-end for core: and hides Log in for herd network peers", async () => {
  const { MachineWatch } = await import("../machine-watch.js");
  const netId = `net:${"e".repeat(64)}`;
  fake.machines = [{ name: null, layout: "ready" }, { name: "lab", layout: "unavailable" }, { name: "peer", layout: "unavailable" }];
  fake.exec = (cmd, args) => (cmd === "hc" && args[0] === "machine"
    ? {
      stdout: JSON.stringify({
        machines: [
          { name: "lab", id: "c2", route_id: "core:c2", state: "needs_login", why: "Key expired", target: "me@lab", via: false },
          { name: "peer", id: "n1", route_id: netId, network: true, state: "needs_login", why: "Herd auth", target: netId, via: false },
        ],
      }),
    }
    : cmd === "ssh" ? { code: 255 } : null);
  await new MachineWatch().tick(1_000_000);
  const { ui } = await open([
    space("core:c2/c", "web", "/srv/web", { machine: "core:c2" }),
    space(`${netId}/d`, "docs", "/srv/docs", { machine: netId }),
  ]);
  const drawn = ui();
  assert.match(text(find(drawn, "folder-machine:core:c2")), /^LAB 1 needs login Log in$/);
  assert.ok(find(drawn, "login-machine:core:c2"));
  assert.match(text(find(drawn, `folder-machine:${netId}`)), /^PEER 1 needs login$/);
  assert.equal(find(drawn, `login-machine:${netId}`), null, "herd network peers do not offer SSH hc machine login");
});
