// From this folder: node --test 'test/*.test.mjs'.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  RANK,
  agentTree,
  clean,
  compileRule,
  duration,
  findNode,
  firstLine,
  folderNoteFor,
  folderOfSpace,
  groupAgents,
  isSettledAgent,
  kTokens,
  kidStatus,
  leadPanes,
  modelName,
  mostUrgentTurn,
  nextHeld,
  partitionAgents,
  plainTurn,
  rankFor,
  repoAccountFor,
  rowLabelsAndDetails,
  sortByPriority,
  sortOption,
  tabTitle,
  topKidStatus,
  turnOf,
} from "../lib/agents.js";

test("clean, leadPanes and tabTitle prefer agent panes and telling titles", () => {
  assert.equal(clean("✦ Fixing auth  "), "Fixing auth");
  assert.equal(clean(null), "");

  const panes = [
    { tab: "t1", terminal: false, program: { agent: true, name: "Claude" } },
    { tab: "t1", terminal: true, focused: false, program: { name: "zsh" }, title: "shell" },
    { tab: "t1", terminal: true, focused: true, program: { name: "vim" }, title: "edit" },
    { tab: "t1", terminal: true, focused: false, program: { agent: true, name: "Claude", key: "claude" }, title: "● Refactor tests" },
    { tab: "t2", terminal: true, focused: false, program: { name: "zsh" } },
    { tab: "t2", terminal: true, focused: true, program: { name: "htop" } },
  ];
  const leads = leadPanes(panes);
  assert.equal(leads.get("t1").program.name, "Claude");
  assert.equal(leads.get("t2").program.name, "htop");

  assert.equal(tabTitle({ name: "Claude", named: false }, leads.get("t1")), "Refactor tests");
  assert.equal(tabTitle({ name: "Custom", named: true }, leads.get("t1")), "Custom");
  assert.equal(tabTitle({ name: "1", named: false }, { program: { name: "cmd" }, title: "C:\\work\\app" }), "1");
  assert.equal(tabTitle({ name: "1", named: false }, { program: { name: "ssh" }, title: "me@prod" }), "1");
  assert.equal(tabTitle({ name: "1", named: false }, { program: { name: "Claude", key: "claude" }, title: "claude" }), "1");
});

test("folderNoteFor and folderOfSpace handle home, nested paths, dragged spaces and missing folders", () => {
  assert.equal(folderNoteFor("/srv/me", "home", "/srv/me"), "~");
  assert.equal(folderNoteFor("/srv/me/code/relevo", "relevo", "/srv/me"), null);
  assert.equal(folderNoteFor("/srv/me/code/relevo/sub", "relevo", "/srv/me"), "relevo/sub");
  assert.equal(folderNoteFor("/opt/work/app", "other", "/srv/me"), "work/app");
  assert.equal(folderNoteFor("", "relevo", "/srv/me"), null);

  assert.equal(compileRule("  "), null);
  const folders = {
    "": {
      list: [
        { id: "work", name: "Work", match: "client-*" },
        { id: "lab", name: "Lab", match: "~/lab/*" },
      ],
      of: { s1: "lab" },
    },
  };
  assert.equal(folderOfSpace({ id: "s1", folder: "/code/client-api" }, folders, []).id, "lab");
  assert.equal(folderOfSpace({ id: "s2", tabs: [{ id: "t1" }] }, folders, [{ tab: "t1", cwd: "/code/client-web" }]).id, "work");
  assert.equal(folderOfSpace({ id: "s3", folder: "/other/place" }, folders, []), null);
  assert.equal(folderOfSpace(null, folders, []), null);
  assert.equal(folderOfSpace({ id: "s2", folder: "/code/client-web" }, null, []), null);
});

test("status turns, sub-agent escalation and held done rank", () => {
  assert.equal(plainTurn("blocked"), "me");
  assert.equal(plainTurn("working"), "flight");
  assert.equal(plainTurn("done"), "ready");
  assert.equal(plainTurn("idle"), "ready");
  assert.equal(plainTurn("mystery"), "open");

  const listed = new Map([["k1", "working"]]);
  assert.equal(kidStatus({ address: "k1", status: "idle" }, listed), "working");
  assert.equal(kidStatus({ address: "k2", status: "error" }, listed), "blocked");
  assert.equal(kidStatus({ address: "k3", status: "done" }, listed), "idle");

  assert.equal(turnOf({ status: "idle" }, ["blocked"]), "me");
  assert.equal(turnOf({ status: "idle" }, ["working"]), "flight");
  assert.equal(turnOf({ status: "working" }, ["blocked"]), "me");
  assert.equal(turnOf({ status: "idle" }, []), "ready");

  const held1 = nextHeld([{ address: "a1", status: "done", focused: true }], null);
  assert.deepEqual(held1, { address: "a1", rank: RANK.done });
  const held2 = nextHeld([{ address: "a1", status: "idle", focused: true }], held1);
  assert.deepEqual(held2, held1);
  assert.equal(rankFor({ address: "a1", status: "idle" }, held2), RANK.done);
  assert.equal(rankFor({ address: "a1", status: "unknown" }, null), 0);

  const held3 = nextHeld([{ address: "a1", status: "working", focused: true }], held2);
  assert.deepEqual(held3, { address: "a1", rank: RANK.working });
  assert.equal(nextHeld([{ address: "a1", status: "idle", focused: false }], held3), null);

  assert.equal(topKidStatus([]), null);
  assert.equal(topKidStatus(["idle", "working", "blocked"]), "blocked");
  assert.equal(mostUrgentTurn(["ready", "flight"]), "flight");
  assert.equal(mostUrgentTurn(["flight", "me"]), "me");
  assert.equal(mostUrgentTurn([]), null);
});

test("sortByPriority, partitionAgents and groupAgents cover priority, grouped and edge cases", () => {
  const agents = [
    { address: "a-idle", status: "idle", space: "s1", space_name: "app", seq: 1 },
    { address: "a-work-old", status: "working", space: "s1", space_name: "app", seq: 2 },
    { address: "a-work-new", status: "working", space: "s2", space_name: "web", seq: 3 },
    { address: "a-blocked", status: "blocked", space: "s2", space_name: "web", seq: 4 },
    { address: "a-pin", status: "idle", space: "s3", space_name: "ops", pinned: true, seq: 5 },
    { address: "a-settled", status: "done", space: "s3", space_name: "ops", seq: 6 },
    { address: "a-unknown", status: "weird", space: "s4", seq: 7 },
  ];
  const sinceMap = { "a-work-old": 100, "a-work-new": 200 };
  const sorted = sortByPriority(agents, {
    rankOf: (a) => RANK[a.status] ?? 0,
    since: (a) => sinceMap[a.address] ?? 0,
  });
  assert.equal(sorted[0].address, "a-blocked");
  assert.equal(sorted[1].address, "a-settled");
  assert.equal(sorted[2].address, "a-work-new");
  assert.equal(sorted[3].address, "a-work-old");
  assert.equal(sorted.at(-1).address, "a-unknown");

  const marks = new Map([["a-settled", "1:1"], ["a-blocked", "1:1"]]);
  assert.equal(isSettledAgent(agents[5], marks), true);
  assert.equal(isSettledAgent(agents[3], marks), false);

  const parts = partitionAgents(sorted, marks);
  assert.deepEqual(parts.pinned.map((a) => a.address), ["a-pin"]);
  assert.deepEqual(parts.settled.map((a) => a.address), ["a-settled"]);
  assert.equal(parts.ordered[0].address, "a-pin");
  assert.equal(parts.ordered.at(-1).address, "a-settled");

  const prioGroups = groupAgents({ ...parts, byPriority: true });
  assert.deepEqual(prioGroups.map((g) => g.id), ["pinned", "sec-me", "sec-flight", "sec-idle", "settled"]);
  assert.ok(prioGroups.find((g) => g.id === "sec-idle").members.some((a) => a.address === "a-unknown"));

  const spaceGroups = groupAgents({
    pinned: [],
    rest: [
      { address: "1", space: "s1", space_name: "app", status: "idle" },
      { address: "2", space: "s1", space_name: "app", status: "working" },
      { address: "3", space: "s2", status: "idle" },
    ],
    settled: [],
    byPriority: false,
  });
  assert.deepEqual(spaceGroups.map((g) => [g.id, g.label, g.members.length]), [
    ["sp-s1", "app", 2],
    ["sp-s2", "", 1],
  ]);

  assert.deepEqual(groupAgents({ pinned: [], rest: [], settled: [] }), []);
  assert.equal(sortOption("grouped").id, "grouped");
  assert.equal(sortOption("nope").id, "priority");
});

test("agentTree renders depth-first box lines, filters dead nodes and breaks cycles", () => {
  const all = [
    { address: "k1", parent: "root", state: "live" },
    { address: "k1a", parent: "k1", state: "live" },
    { address: "k2", parent: "root", state: "live" },
    { address: "dead", parent: "root", state: "exited" },
  ];
  const walked = agentTree(all, "root");
  assert.deepEqual(walked.map((x) => [x.t.address, x.lines]), [
    ["k1", ["├"]],
    ["k1a", ["│", "└"]],
    ["k2", ["└"]],
  ]);

  const cyclic = [
    { address: "a", parent: "b", state: "live" },
    { address: "b", parent: "a", state: "live" },
  ];
  assert.deepEqual(agentTree(cyclic, "a").map((x) => x.t.address), ["b"]);
});

test("rowLabelsAndDetails hides unique numeric tab names and keeps disambiguating duplicates", () => {
  const spaces = [
    { id: "s1", tabs: [{ id: "t1", name: "1", named: false }, { id: "t2", name: "2", named: false }] },
    { id: "s2", tabs: [{ id: "t3", name: "1", named: false }] },
  ];
  const list = [
    { address: "a1", space_name: "api", tab: "t1" },
    { address: "a2", space_name: "api", tab: "t2" },
    { address: "a3", space_name: "web", tab: "t3" },
  ];
  const { detail } = rowLabelsAndDetails(list, spaces, []);
  assert.equal(detail.get("a1"), "1");
  assert.equal(detail.get("a2"), "2");
  assert.equal(detail.get("a3"), null);
});

test("modelName, kTokens, firstLine, duration, repoAccountFor and findNode", () => {
  assert.equal(modelName("claude-opus-4-6"), "Opus 4.6");
  assert.equal(modelName("claude-sonnet-4-5-20250929"), "Sonnet 4.5");
  assert.equal(modelName("gpt-5"), "gpt-5");
  assert.equal(modelName(null), "");

  assert.equal(kTokens(999), "999");
  assert.equal(kTokens(1500), "2k");
  assert.equal(firstLine("\n  hello world\nsecond"), "hello world");
  assert.equal(firstLine("   "), null);

  assert.equal(duration(10_000), "<1m");
  assert.equal(duration(5 * 60_000), "5m");
  assert.equal(duration(3 * 3600_000), "3h");
  assert.equal(duration(48 * 3600_000), "2d");

  const account = repoAccountFor("/code/work-api/src", {
    contexts: [{ key: "personal", account: "p" }, { key: "work", account: "w" }],
    folders: [{ id: "work", match: "work-api, work-web" }],
  });
  assert.equal(account, "w");
  assert.equal(repoAccountFor("/code/other", { contexts: [{ key: "personal", account: "p" }], folders: [] }), "p");
  assert.equal(repoAccountFor("/code/other", {}), null);

  const tree = { id: "root", children: [{ id: "left", children: [{ id: "sidebar", size: { px: 120 } }] }] };
  assert.equal(findNode(tree, "sidebar")?.size.px, 120);
  assert.equal(findNode(tree, "missing"), null);
});
