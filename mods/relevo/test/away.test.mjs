import "./fake/register.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake } from "./fake/herdr.mjs";
import { fakeCx, find, flush } from "./fake/ui.mjs";
import { AWAY_AFTER, leftAt, awaySummary, timeWithin } from "../lib/away.js";
import { parseIndex, parseDetails, titleOf, inRepo, matches } from "../lib/sessions.js";
import { waitResetValue } from "../lib/limit-wait.js";

const { Inbox } = await import("../inbox.js");

test("leftAt: behind other apps, or a gap in the ticks because the Mac slept", () => {
  assert.equal(leftAt({ active: true, now: 100, lastTick: 99 }), null);
  assert.equal(leftAt({ active: false, now: 100, lastTick: 99 }), 100);
  assert.equal(leftAt({ active: true, now: 5 + AWAY_AFTER, lastTick: 5 }), 5);
});

test("awaySummary: what finished, waits, changed on your PRs and was spent, or nothing", () => {
  const agents = [{ address: "t1", status: "done" }, { address: "t2", status: "working" }, { address: "t3", status: "blocked" },
    { address: "t4", status: "idle" }];
  const events = [{ title: "CI failed · api #1", url: "u1", kind: "ci-failed", at: 10 }, { title: "Merged · api #2", url: "u2", kind: "merged", at: 30 },
    { title: "CI failed · api #1", url: "u1", kind: "ci-failed", at: 20 }, { title: "CI passed · api #3", url: "u3", kind: "ci-passed", at: 30 }];
  const s = awaySummary({
    since: 0, now: 1, agents, worked: new Set(["t1", "t2"]), events, labels: { p: "Personal" },
    quotasBefore: { p: { h5: { pct: 10 }, d7: { pct: 40 } }, t: { h5: { pct: 5 } } },
    quotasNow: { p: { h5: { pct: 22 }, d7: { pct: 40 } }, t: { h5: { pct: 5 } }, x: { h5: { pct: 50 } } },
  });
  assert.deepEqual(s.finished, ["t1"]);
  assert.deepEqual(s.waiting, ["t3"]);
  // Newest first, the newest of a repeat, and a tie keeps the later push on top.
  assert.deepEqual(s.prs.map((p) => [p.title, p.at]), [["CI passed · api #3", 30], ["Merged · api #2", 30], ["CI failed · api #1", 20]]);
  assert.deepEqual(s.quota, [{ key: "p", label: "Personal", h5: 12, d7: 0 }]);
  assert.equal(awaySummary({ since: 0, now: 1, agents: [{ address: "t4", status: "idle" }], worked: new Set(), events: [] }), null);
});

test("awaySummary: a window unknown before counts from 0, unless it was already open when you left", () => {
  const since = 1_700_000_000_000, left = since / 1000, now = since + 6 * 3_600_000;
  const spent = (before, after) => awaySummary({ since, now, agents: [], worked: new Set(), events: [], quotasBefore: { p: before }, quotasNow: { p: after } })?.quota ?? null;
  const d7 = { pct: 12 }, week = 7 * 86400;
  assert.deepEqual(spent({ h5: null, d7 }, { h5: { pct: 40 }, d7 }), [{ key: "p", label: "p", h5: 40, d7: 0 }]);
  assert.deepEqual(spent({ h5: null, d7: null }, { h5: null, d7: { pct: 9, resets: left + week + 60 } }), [{ key: "p", label: "p", h5: 0, d7: 9 }]);
  assert.equal(spent({ h5: null, d7: null }, { h5: null, d7: { pct: 58, resets: left + 3 * 86400 } }), null);
  assert.equal(spent(null, { h5: { pct: 40 }, d7 }), null);
});

test("the card: an agent that only waits has not finished; one that asks, failed or ended its wait is listed", async (t) => {
  const start = 1_700_000_000_000, sec = start / 1000, WORKING = { status: "working", labels: {} };
  const CAO = { "cao.managed": "1", "cao.terminal_id": "c1", "cao.waiting": "1" };
  const worker = { address: "w1", state: "live", labels: { "cao.caller": "c1" } };
  const limit = (resets) => ({ "agent.stop": "rate_limit", "relevo.wait-reset": waitResetValue(resets, sec, 1) });
  t.mock.timers.enable({ apis: ["Date"], now: start });
  // Each state holds for a third of an absence of 15 minutes; the window comes back in the last one.
  const rowsAfter = async (...states) => {
    resetFake();
    t.mock.timers.setTime(start);
    const inbox = new Inbox(), cx = fakeCx();
    const tick = ({ status, labels }, active) => {
      fake.window = { active, visible: true, platform: "macos" };
      fake.agents = [{ address: "t1", status, pane: "p1" }];
      fake.panes = [{ pane: "p1", cwd: "/w/app" }];
      fake.terminals = [{ address: "t1", state: "live", turn: 1, labels }, worker];
      inbox.trackAway(fake.agents, cx);
    };
    inbox.init({}, cx);
    await flush();
    for (const state of states) {
      tick(state, false);
      t.mock.timers.tick(AWAY_AFTER / 2);
    }
    tick(states.at(-1), true);
    await flush();
    const card = inbox.render(cx), rows = ["done", "wait"].filter((kind) => find(card, `away-${kind}-t1`));
    inbox.close();
    return rows;
  };
  const resting = (labels, status = "done") => ({ status, labels });
  const later = limit(sec + 3 * 3600);
  for (const status of ["done", "idle"]) {
    assert.deepEqual(await rowsAfter(WORKING, WORKING, resting(CAO, status)), [], `its CAO workers, ${status}`);
    assert.deepEqual(await rowsAfter(WORKING, WORKING, resting(later, status)), [], `its plan limit, ${status}`);
  }
  for (const labels of [{ "agent.ask": "question" }, { "agent.stop": "server_error" }, { "agent.mcp": "wait" }]) {
    assert.deepEqual(await rowsAfter(WORKING, WORKING, resting({ ...CAO, ...labels })), ["done"], Object.keys(labels)[0]);
  }
  assert.deepEqual(await rowsAfter(WORKING, WORKING, resting({ ...later, "agent.mcp": "wait" })), ["done"], "an MCP wait under a limit");
  for (const labels of [CAO, later]) {
    assert.deepEqual(await rowsAfter(WORKING, WORKING, resting(labels, "blocked")), ["wait"], "a dialog");
    assert.deepEqual(await rowsAfter(WORKING, resting(labels), WORKING, resting({})), ["done"], "waited, then completed");
  }
  assert.deepEqual(await rowsAfter(WORKING, WORKING, resting(limit(sec + 60))), ["done"], "its limit has reset");
});

test("timeWithin: only the part of each stretch inside the window", () => {
  assert.equal(timeWithin([{ start: 0, end: 100 }, { start: 150, end: 400 }, { start: 500, end: 600 }], 50, 300), 50 + 150);
});

test("parseIndex: newest per account and session, malformed lines skipped", () => {
  const text = ["p\t100\t/a\ts1", "p\t300\t/a\ts1", "t\t200\t/b\ts1", "p\tx\t/a\ts2", "bad"].join("\n");
  assert.deepEqual(parseIndex(text), [{ account: "p", at: 300, project: "/a", id: "s1" }, { account: "t", at: 200, project: "/b", id: "s1" }]);
});

test("parseDetails: last field wins, a cut string is closed, a half escape dropped", () => {
  const text = ['s1\t"file":true', 's1\t"gitBranch":"old"', 's1\t"gitBranch":"main"', 's1\t"prNumber":12',
    's2\t"file":true', 's2\t"lastPrompt":"a long prompt cut', 's3\t"lastPrompt":"cut in an escape \\u00', "no tab"].join("\n");
  const d = parseDetails(text);
  assert.deepEqual(d.s1, { file: true, gitBranch: "main", prNumber: 12 });
  assert.equal(titleOf(d.s2), "a long prompt cut");
  assert.equal(titleOf(d.s3), "cut in an escape");
  assert.equal(titleOf({ customTitle: "Named", lastPrompt: "x" }), "Named");
});

test("inRepo and matches", () => {
  assert.ok(inRepo("/r/app", "/r/app", "app", "/h"));
  assert.ok(inRepo("/r/app/sub", "/r/app", "app", "/h"));
  assert.ok(inRepo("/h/.herdr/worktrees/app/feat", "/r/app", "app", "/h"));
  assert.ok(!inRepo("/r/app2", "/r/app", "app", "/h"));
  assert.ok(!inRepo("/r/app", null, "app", "/h"));
  const row = { title: "Fix the CI", project: "/r/portavoz", branch: "feat/trim", account: "personal" };
  assert.ok(matches(row, "ci portavoz"));
  assert.ok(matches(row, "TRIM"));
  assert.ok(!matches(row, "ci gancho"));
});
