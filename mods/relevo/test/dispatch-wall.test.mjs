// Dispatch starts agents only in the repositories picked, never beside one at work; Fleet Wall is a layout Herdr can draw.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { fake, resetFake } from "./fake/herdr.mjs";
import { fakeCx, find, text, click, flush } from "./fake/ui.mjs";
import { dispatchRepos, dispatchSkills, togglePrs } from "../lib/dispatch.js";
import { WALL_KEY, rankAgents, wallLayout, wallSize } from "../lib/fleet-wall.js";

const { Dispatch } = await import("../dispatch.js");
const { Inbox } = await import("../inbox.js");
const { WallHeader, openFleetWall } = await import("../fleet-wall.js");

beforeEach(() => resetFake());

test("the skills offered are the ones typed most, then the configured ones, never the CLI's own commands", () => {
  assert.deepEqual(dispatchSkills({ clear: 90, model: 40, "acme-review": 7, testing: 9 }, ["review", "testing", "fix-ci"]), ["/testing", "/acme-review", "/review", "/fix-ci"]);
  assert.deepEqual(dispatchSkills({}, ["review"]), ["/review"]);
});

test("repositories come from this machine's spaces in focus, with their open PRs and an agent at work in them", () => {
  const repos = dispatchRepos({
    spaces: [{ name: "api", folder: "/w/api/" }, { name: "web", folder: "/w/web" }, { name: "far", folder: "/w/far", machine: "box" }, { name: "home", folder: "/other/home" }],
    panes: [{ pane: "p1", cwd: "/w/api/src" }], agents: [{ status: "working", pane: "p1" }, { status: "idle", cwd: "/w/web" }, { address: "vps/t7", status: "working", cwd: "/w/web" }],
    prs: { "/w/web": { repo: "acme/web", open: 2 } }, shown: (folder) => folder.startsWith("/w/"),
  });
  assert.deepEqual(repos, [{ folder: "/w/web", name: "web", prs: 2, busy: null }, { folder: "/w/api", name: "api", prs: 0, busy: "working" }]);
  const on = togglePrs(repos, new Set(["/w/api"]));
  assert.deepEqual([...on], ["/w/api", "/w/web"]);
  assert.deepEqual([...togglePrs(repos, on)], ["/w/api"]);
});

test("two repositories of one name keep their own PRs and show their owners", () => {
  const repos = dispatchRepos({ spaces: ["/w/api", "/x/api", "/y/api"].map((folder) => ({ name: "api", folder })), panes: [], agents: [], shown: () => true,
    prs: { "/w/api": { repo: "acme/api", open: 0 }, "/x/api": { repo: "other/api", open: 3 } } });
  assert.deepEqual(repos.map((r) => [r.folder, r.prs, r.note]), [["/x/api", 3, "other/api"], ["/w/api", 0, "acme/api"], ["/y/api", 0, "y/api"]]);
  assert.deepEqual([...togglePrs(repos, new Set())], ["/x/api"]);
});

test("Reviews tells Dispatch the open PRs of each clone it checked", () => {
  const box = new Inbox();
  box.clones = { "acme/api": "/w/api", "other/api": null };
  box.publishRepoPRs([{ repo: "acme/api" }, { repo: "acme/api" }, { repo: "other/api" }]);
  assert.deepEqual(fake.stored["relevo.clonePRs"], { "/w/api": { repo: "acme/api", open: 2 } });
});

async function dispatch() {
  fake.props = { overlay: "ov" };
  fake.spaces = ["api", "web", "cli"].map((name) => ({ id: name, name, folder: `/w/${name}`, machine: null }));
  fake.stored["relevo.clonePRs"] = { "/w/web": { repo: "acme/web", open: 1 }, "/w/api": { repo: "acme/api", open: 1 } };
  const view = new Dispatch(), cx = fakeCx();
  view.init({}, cx);
  await flush();
  const press = (key, modifiers = {}) => view.key({ key, modifiers }, cx);
  return { view, cx, press, opened: () => fake.runs.map(([name, args]) => [name, args.space, args.focus]) };
}

test("nothing starts until a prompt and a repository are picked", async () => {
  const { view, press, opened } = await dispatch();
  press("enter", { platform: true });
  press("1");
  press("enter", { platform: true });
  assert.deepEqual(opened(), []);
  assert.match(text(find(view.render(), "dispatch-go")), /Start 0 agents/);
  press("space");
  press("enter", { platform: true });
  press("enter", { platform: true });
  assert.deepEqual(opened(), [["tab.new", "api", false]], "a second press starts nothing more");
  assert.deepEqual(fake.closedOverlays, ["ov"]);
  view.close();
});

test("an agent that starts working after its repository was picked keeps a second one out", async () => {
  const { view, press, opened } = await dispatch();
  press("a");
  press("1");
  assert.match(text(find(view.render(), "dispatch-go")), /Start 2 agents/);
  fake.agents = [{ address: "t1", status: "working", cwd: "/w/api" }];
  press("enter", { platform: true });
  assert.deepEqual(opened(), [["tab.new", "web", false]]);
  assert.match(fake.notices.at(-1).body, /1 skipped/);
  view.close();
});

test("a prompt that starts with a dash is no option of the CLI", async () => {
  const { view, press } = await dispatch();
  view.words.set_value("--version of the API: document it");
  press("space");
  press("enter", { platform: true });
  assert.ok(fake.runs[0][1].argv.includes(" --version of the API: document it"));
  view.close();
});

test("what is typed in the prompt is not a shortcut", async () => {
  const { view, press } = await dispatch();
  view.words.focused = () => true;
  press("a");
  press("1");
  assert.deepEqual([view.selected.size, view.skill], [0, null]);
  view.close();
});

test("the skill picked stays picked when the history is read after it", async (t) => {
  // Past the hour the usage counts are kept.
  const later = Date.now() + 2 * 3600e3;
  t.mock.method(Date, "now", () => later);
  let answer;
  fake.exec = (_cmd, args) => (args.at(-1).endsWith("history.jsonl") ? new Promise((resolve) => { answer = resolve; }) : null);
  const { view, press } = await dispatch();
  press("2");
  const picked = view.skill;
  answer({ stdout: ["deploy", "docs", "bench", "testing"].map((name, i) => `  ${9 - i} "display":"/${name}`).join("\n") });
  await flush();
  assert.equal(view.skill, picked);
  assert.deepEqual(view.skills, [picked, "/deploy", "/docs", "/bench"]);
  view.close();
});

const agents = [["t1", "idle"], ["t2", "working"], ["t3", "blocked"], ["t4", "done"], ["t5", "working"]].map(([address, status], i) => ({ address, status, space_name: `r${i}`, pane: `p${i}` }));

test("the wall is a Herdr layout: rows of columns, each a header block over its terminal", () => {
  assert.deepEqual([wallSize(1440), wallSize(1920)], [{ cols: 2, max: 4 }, { cols: 3, max: 6 }]);
  assert.deepEqual(rankAgents(agents, new Set(["t1"])).map((a) => a.address), ["t1", "t3", "t4", "t2", "t5"]);
  const nodes = [], walk = (n) => { nodes.push(n); n.children?.forEach(walk); };
  walk(wallLayout(["t3", "t4", "t2"], 2));
  assert.equal(new Set(nodes.map((n) => n.id)).size, nodes.length);
  for (const n of nodes) assert.ok(n.type === "block" ? n.content.mod === "relevo" || n.content.terminal : ["row", "column"].includes(n.type) && n.children.length, n.id);
  assert.deepEqual(nodes.filter((n) => n.content?.terminal).map((n) => n.content.terminal), ["t3", "t4", "t2"]);
  assert.deepEqual(nodes.filter((n) => n.content?.props?.close).map((n) => n.content.props.address), ["t4"]);
});

test("the wall opens with a size, swaps in an agent it doesn't show, and closes by its own id", () => {
  openFleetWall();
  assert.equal(fake.overlays.length, 0);
  fake.agents = agents;
  fake.window = { width: 1440 };
  openFleetWall();
  const { key, kind, width, height, layout } = fake.overlays.at(-1);
  assert.deepEqual([key, kind], [WALL_KEY, "window"]);
  assert.ok(width && height);
  const cx = fakeCx(), header = (address) => {
    fake.props = { ...layout.children.flatMap((r) => r.children).map((c) => c.children[0].content.props).find((p) => p.address === address), overlay: "ov-1" };
    return new WallHeader().render();
  };
  // t3 ended since: the others keep their places.
  fake.agents = agents.filter((a) => a.address !== "t3");
  click(find(header("t2"), "wall-swap"), cx);
  const shown = fake.overlays.at(-1).layout.children.flatMap((r) => r.children).map((c) => c.children[1].content.terminal);
  assert.deepEqual(shown, ["t4", "t1", "t5"]);
  click(find(header("t4"), "wall-go"), cx);
  assert.deepEqual([fake.closedOverlays.at(-1), fake.runs.at(-1)], ["ov-1", ["agent.focus", { terminal: "t4" }]]);
  click(find(header("t4"), "wall-close"), cx);
  assert.deepEqual(fake.closedOverlays, ["ov-1", "ov-1"]);
});

test("Relevo's keys leave Herdr's own Close pane and Split down alone", () => {
  const ours = JSON.parse(readFileSync(new URL("../../../keys.json", import.meta.url), "utf8"))["layout:relevo"];
  for (const combo of ["cmd-shift-w", "cmd-shift-d", "cmd-w", "cmd-d"]) assert.equal(ours[combo], undefined, combo);
});
