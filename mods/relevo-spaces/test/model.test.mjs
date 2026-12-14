// From this folder: node --test 'test/*.test.mjs'.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  COLORS,
  MARK,
  compileRule,
  expandHomePath,
  folderFor,
  machineLookFor,
  matches,
  paint,
} from "../lib/folders.js";
import {
  DAY_MS,
  aliveBySpace,
  branchNote,
  buildModel,
  mostUrgent,
  movesTo,
  place,
  portsIn,
  quietSpaces,
  spaceTurn,
  where,
  within,
} from "../lib/model.js";

test("compileRule and matches: bare names, globs, home prefixes and special regex characters", () => {
  assert.equal(compileRule(""), null);
  assert.equal(compileRule("   "), null);
  assert.equal(compileRule("///"), null);

  assert.equal(matches({ match: "api" }, "/work/org/api"), true);
  assert.equal(matches({ match: "api" }, "/work/org/api/sub"), true);
  assert.equal(matches({ match: "api" }, "/work/org/api-v2"), false);

  assert.equal(matches({ match: "~/code/client-*" }, "/Users/dev/code/client-web"), true);
  assert.equal(matches({ match: "~/code/client-*" }, "/home/dev/code/client-api/src"), true);
  assert.equal(matches({ match: "~/code/client-*" }, "/root/code/client-ios"), true);
  assert.equal(matches({ match: "~/code/client-*" }, "/opt/code/client-web"), false);

  assert.equal(matches({ match: "app.v2+prod, other" }, "/work/app.v2+prod"), true);
  assert.equal(matches({ match: "app.v2+prod, other" }, "/work/appXv2prod"), false);
  assert.equal(matches({ match: "a, b" }, null), false);
});

test("folderFor prefers explicit placement over rules and falls back when a folder was removed", () => {
  const work = { id: "work", name: "Work", match: "client-*" };
  const side = { id: "side", name: "Side", match: "toy" };
  const data = { list: [work, side], of: { s1: "side", s2: "deleted" } };

  assert.equal(folderFor("s1", "/work/client-api", data), side);
  assert.equal(folderFor("s2", "/work/client-api", data), work);
  assert.equal(folderFor("s3", "/work/client-api", data), work);
  assert.equal(folderFor("s4", "/work/unrelated", data), null);
  assert.equal(folderFor("s4", "/work/unrelated", null), null);
});

test("expandHomePath, paint and machineLookFor", () => {
  assert.equal(expandHomePath("~", "/srv/me"), "/srv/me");
  assert.equal(expandHomePath("~/code", "/srv/me"), "/srv/me/code");
  assert.equal(expandHomePath("~other/code", "/srv/me"), "~other/code");
  assert.equal(expandHomePath("/abs/path", "/srv/me"), "/abs/path");

  for (const key of COLORS) assert.equal(paint(key), MARK[key]);
  assert.equal(paint("#123456"), "#123456");
  assert.equal(paint(null, "#fallback"), "#fallback");

  const list = [{ name: "box-a", layout: "ok" }, { name: "box-b", layout: "unavailable" }];
  const a = machineLookFor("box-a", list);
  const b = machineLookFor("box-b", list);
  assert.equal(a.away, false);
  assert.equal(b.away, true);
  assert.notEqual(a.color, b.color);
  assert.deepEqual(machineLookFor("ghost", list), machineLookFor("ghost", list));
  assert.equal(machineLookFor("ghost", list).away, false);
});

test("place and where resolve live pane cwd before space.folder", () => {
  const sp = { id: "s1", folder: "/work/fallback", tabs: [{ id: "t1" }] };
  assert.equal(place(sp, [{ tab: "t1", cwd: "/work/live" }]), "/work/live");
  assert.equal(place(sp, [{ tab: "other", cwd: "/work/other" }]), "/work/fallback");
  assert.equal(place({ id: "s2", tabs: [] }, []), null);
  assert.equal(where({ ...sp, machine: "vps" }, []), JSON.stringify(["vps", "/work/fallback"]));
});

test("buildModel groups by folders, nests linked worktrees, isolates machines and puts quiet units last", () => {
  const folders = {
    list: [
      { id: "work", name: "Work", match: "client-*" },
      { id: "empty", name: "Empty", match: "nothing" },
    ],
    of: {},
  };
  const spaces = [
    { id: "s-main", name: "client-api", folder: "/code/client-api" },
    { id: "s-wt1", name: "client-api-wt1", folder: "/code/wt1" },
    { id: "s-wt2", name: "client-api-wt2", folder: "/code/wt2" },
    { id: "s-quiet", name: "client-web", folder: "/code/client-web" },
    { id: "s-loose", name: "scratch", folder: "/tmp/scratch" },
    { id: "s-orphan-wt", name: "orphan", folder: "/tmp/orphan" },
    { id: "vps:s-rem", name: "remote", machine: "vps", folder: "/srv/remote" },
  ];
  const repoKey = JSON.stringify([null, "/code/client-api/.git"]);
  const git = {
    [JSON.stringify([null, "/code/client-api"])]: { name: "client-api", repo: repoKey, linked: false, branch: "main" },
    [JSON.stringify([null, "/code/wt1"])]: { name: "client-api", repo: repoKey, linked: true, branch: "feat/a" },
    [JSON.stringify([null, "/code/wt2"])]: { name: "client-api", repo: repoKey, linked: true, branch: "feat/b" },
    [JSON.stringify([null, "/tmp/orphan"])]: { name: "other", repo: JSON.stringify([null, "/code/other/.git"]), linked: true, branch: "feat/o" },
  };

  // s-main is quiet, but s-wt1 is active -> whole checkout unit stays active (not quiet).
  const model = buildModel({ spaces, panes: [], git, folders, quiet: new Set(["s-main", "s-quiet"]) });
  assert.deepEqual(model.groups.map((g) => g.id), ["work", "empty", "none", "machine:vps"]);

  const workRows = model.groups[0].rows;
  assert.deepEqual(workRows.map((r) => [r.w.id, r.tree, r.kids, r.quiet]), [
    ["s-main", null, 2, false],
    ["s-wt1", "mid", 0, false],
    ["s-wt2", "last", 0, false],
    ["s-quiet", null, 0, true],
  ]);
  assert.deepEqual(model.groups[1].rows, []);
  assert.deepEqual(model.groups[2].rows.map((r) => r.w.id), ["s-loose", "s-orphan-wt"]);
  assert.deepEqual(model.groups[3].label, "vps");
  assert.deepEqual(model.order, ["s-main", "s-wt1", "s-wt2", "s-quiet", "s-loose", "s-orphan-wt", "vps:s-rem"]);

  // When checkout AND all its worktrees are quiet, the entire unit moves after active rows.
  const allQuiet = buildModel({ spaces, panes: [], git, folders, quiet: new Set(["s-main", "s-wt1", "s-wt2"]) });
  assert.deepEqual(allQuiet.groups[0].rows.map((r) => [r.w.id, r.quiet]), [
    ["s-quiet", false],
    ["s-main", true],
    ["s-wt1", true],
    ["s-wt2", true],
  ]);
});

test("movesTo produces sequential 1-based moves that transform current into target", () => {
  assert.deepEqual(movesTo(["a", "b", "c"], ["a", "b", "c"]), []);

  const current = ["a", "b", "c", "d"];
  const target = ["c", "a", "d", "b"];
  const moves = movesTo(current, target);
  const sim = [...current];
  for (const { id, index } of moves) {
    const from = sim.indexOf(id);
    sim.splice(index - 1, 0, sim.splice(from, 1)[0]);
  }
  assert.deepEqual(sim, target);
  assert.deepEqual(movesTo(["a", "b"], ["missing", "b", "a"]), [{ id: "a", index: 3 }]);
});

test("branchNote hides default and matching names, flags detached and unusual branches", () => {
  assert.equal(branchNote(null, "app"), null);
  assert.equal(branchNote({ branch: null }, "app"), "detached");
  assert.equal(branchNote({ branch: "main" }, "app"), null);
  assert.equal(branchNote({ branch: "master" }, "app"), null);
  assert.equal(branchNote({ branch: "Feat-1" }, "feat-1"), null);
  assert.equal(branchNote({ branch: "feat/login" }, "app"), "feat/login");
});

test("spaceTurn and mostUrgent rank blocked > done > working", () => {
  assert.equal(spaceTurn("blocked"), "me");
  assert.equal(spaceTurn("done"), "ready");
  assert.equal(spaceTurn("working"), "flight");
  assert.equal(spaceTurn("idle"), null);
  assert.equal(spaceTurn("unknown"), null);

  assert.equal(mostUrgent([]), null);
  assert.equal(mostUrgent(["idle", "working"]), "working");
  assert.equal(mostUrgent(["working", "done"]), "done");
  assert.equal(mostUrgent(["done", "blocked", "working"]), "blocked");
});

test("within, aliveBySpace and portsIn assign deepest matching space and collect loose projects", () => {
  assert.equal(within("/a/b", "/a/b"), true);
  assert.equal(within("/a/b/c", "/a/b"), true);
  assert.equal(within("/a/bc", "/a/b"), false);
  assert.equal(within(null, "/a"), false);

  const rows = [
    { w: { id: "s-home" }, path: "/srv/me", g: null },
    { w: { id: "s-root" }, path: "/srv/me/repo", g: { top: "/srv/me/repo" } },
    { w: { id: "s-wt" }, path: "/srv/me/repo/wt", g: { top: "/srv/me/repo/wt" } },
  ];
  const { by, loose } = aliveBySpace(rows, {
    home: "/srv/me",
    agents: [{ space: "s-root", status: "working" }],
    desktop: [{ cwd: "/srv/me/repo/wt/src", project: "wt" }, { cwd: "/srv/me/other", project: "other" }],
    elsewhere: [{ cwd: "/srv/me/repo/pkg", project: "repo" }],
    alive: {
      terminals: [
        { spaceId: "s-root", live: true, state: "running", ports: [5173, 3000] },
        { spaceId: "s-root", live: false, state: "failed", ports: [] },
        { spaceId: "s-root", live: true, state: "idle", ports: [] },
        { spaceId: "s-gone", live: true, state: "running", cwd: "/srv/me/other", ports: [8080] },
      ],
      outside: [{ cwd: "/srv/me/repo", ports: [3000, 4000] }],
    },
  });

  assert.equal(by.get("s-home").sessions.length, 0);
  assert.equal(by.get("s-wt").sessions.length, 1);
  assert.equal(by.get("s-wt").sessions[0].from, "desktop");
  assert.equal(by.get("s-root").agents.length, 1);
  assert.equal(by.get("s-root").sessions[0].from, "elsewhere");
  assert.equal(by.get("s-root").terminals.length, 2);
  assert.deepEqual(portsIn(by.get("s-root")), [3000, 4000, 5173]);

  assert.equal(loose.length, 1);
  assert.equal(loose[0].project, "other");
  assert.equal(loose[0].sessions.length, 1);
  assert.equal(loose[0].terminals.length, 1);
  assert.deepEqual(portsIn(loose[0]), [8080]);
});

test("quietSpaces marks inactive spaces older than a day quiet and refreshes busy ones", () => {
  const now = 10 * DAY_MS;
  const rows = [
    { w: { id: "old", name: "old", active: false, status: "idle" }, g: { name: "old", changed: 0 } },
    { w: { id: "dirty", name: "dirty", active: false, status: "idle" }, g: { name: "dirty", changed: 1 } },
    { w: { id: "pr", name: "pr-repo", active: false, status: "idle" }, g: { name: "pr-repo", changed: 0 } },
    { w: { id: "fresh", name: "fresh", active: false, status: "idle" }, g: { name: "fresh", changed: 0 } },
  ];
  const by = new Map(rows.map((r) => [r.w.id, { agents: [], sessions: [], terminals: [], servers: [] }]));
  const touched = { old: now - DAY_MS - 1, dirty: now - 120_000, pr: now - 120_000 };

  const res = quietSpaces(rows, by, {
    touched,
    now,
    firstSeen: () => now - 1000,
    prs: { "pr-repo": { open: 1, me: 1 } },
  });

  assert.deepEqual([...res.quiet], ["old"]);
  assert.equal(touched.dirty, now);
  assert.equal(touched.pr, now);
  assert.equal(touched.fresh, now - 1000);
  assert.deepEqual(res.changed.sort(), ["dirty", "fresh", "pr"]);
});
