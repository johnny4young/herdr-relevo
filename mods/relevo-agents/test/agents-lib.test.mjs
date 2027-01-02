// Pure Node unit tests for relevo-agents (no Herdr fake).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { URL } from "node:url";

import { folderColor, machineLook } from "../folder-colors.js";
import {
  isMachineName,
  isNetworkMachine,
  isRemoteMachine,
  machineAway,
  machineKeys,
  machineOf,
  machineSelector,
} from "../lib/machines.js";
import {
  RANK,
  compileRule,
  folderOfSpace,
  kidStatus,
  leadPanes,
  plainTurn,
  rankOf,
  rule,
  rules,
  turnOf,
} from "../lib/grouping.js";
import { trackAgentChanges, validSince } from "../lib/state.js";

describe("relevo-agents pure module isolation", () => {
  it("lib/grouping.js, lib/state.js, lib/machines.js and folder-colors.js do not import herdr, gpui or main.js", () => {
    for (const rel of ["../lib/grouping.js", "../lib/state.js", "../lib/machines.js", "../folder-colors.js"]) {
      const src = readFileSync(new URL(rel, import.meta.url), "utf8");
      assert.doesNotMatch(src, /from\s+["'](?:herdr|gpui-[^"']+)["']/, rel);
      assert.doesNotMatch(src, /from\s+["']\.\/main\.js["']/, rel);
    }
  });
});

describe("relevo-agents grouping and ranking (lib/grouping.js)", () => {
  it("leadPanes prefers agent pane > focused terminal > first terminal and ignores non-terminals", () => {
    const panes = [
      { tab: "t1", pane: "p0", terminal: false, program: { agent: true } },
      { tab: "t1", pane: "p1", terminal: true, focused: false },
      { tab: "t1", pane: "p2", terminal: true, focused: true },
      { tab: "t1", pane: "p3", terminal: true, focused: false, program: { agent: true } },
      { tab: "t2", pane: "p4", terminal: true, focused: false },
      { tab: "t2", pane: "p5", terminal: true, focused: true },
      { tab: "t3", pane: "p6", terminal: true, focused: false },
      { tab: "t3", pane: "p7", terminal: true, focused: false },
    ];
    const leads = leadPanes(panes);
    assert.equal(leads.get("t1").pane, "p3");
    assert.equal(leads.get("t2").pane, "p5");
    assert.equal(leads.get("t3").pane, "p6");
  });

  it("compileRule and rule cache patterns, strip trailing slashes and ignore blanks", () => {
    assert.equal(compileRule(""), null);
    assert.equal(compileRule("  "), null);
    assert.equal(compileRule(null), null);

    const r1 = rule("~/work/app/");
    const r2 = rule("~/work/app/");
    assert.equal(r1, r2);
    assert.ok(rules.has("~/work/app/"));
    assert.ok(r1.test("/Users/dev/work/app"));
    assert.ok(r1.test("/home/dev/work/app/sub"));
    assert.equal(r1.test("/Users/dev/other/app"), false);

    // Match relevo-spaces parity: ~foo must not expand to $HOME.
    const tildeName = compileRule("~foo");
    assert.equal(tildeName.test("/Users/devfoo"), false);
    assert.equal(tildeName.test("/rootfoo"), false);
  });

  it("folderOfSpace resolves remote machine prefix, manual override and pane/space fallback", () => {
    const all = {
      "": {
        list: [
          { id: "f-work", name: "Work", match: "~/work/*" },
          { id: "f-pers", name: "Personal", match: "side-proj" },
        ],
        of: { sOverride: "f-pers", sDeleted: "missing" },
      },
      vps: {
        list: [{ id: "f-remote", name: "Remote", match: "/srv/api" }],
        of: { r1: "f-remote" },
      },
    };
    const ps = [{ tab: "t-live", cwd: "/Users/dev/work/repo" }];

    assert.equal(folderOfSpace({ id: "s1", tabs: [{ id: "t-live" }], folder: "/tmp" }, all, ps)?.id, "f-work");
    assert.equal(folderOfSpace({ id: "s2", tabs: [], folder: "/opt/side-proj" }, all, ps)?.id, "f-pers");
    assert.equal(folderOfSpace({ id: "sOverride", tabs: [{ id: "t-live" }] }, all, ps)?.id, "f-pers");
    assert.equal(folderOfSpace({ id: "sDeleted", tabs: [{ id: "t-live" }] }, all, ps), null);
    assert.equal(folderOfSpace({ id: "vps/r1", machine: "vps", tabs: [] }, all, ps)?.id, "f-remote");
    assert.equal(folderOfSpace({ id: "sEmpty", tabs: [] }, all, ps), null);
    assert.equal(folderOfSpace(null, all, ps), null);
  });

  it("kidStatus maps error to blocked, done to idle and prefers listed map status", () => {
    const listed = new Map([["a2", "error"], ["a3", "working"]]);
    assert.equal(kidStatus({ address: "a1", status: "done" }, listed), "idle");
    assert.equal(kidStatus({ address: "a1", status: "error" }, listed), "blocked");
    assert.equal(kidStatus({ address: "a2", status: "idle" }, listed), "blocked");
    assert.equal(kidStatus({ address: "a3", status: "done" }, listed), "working");
  });

  it("plainTurn and turnOf propagate helper urgency without downgrading parent urgency", () => {
    assert.equal(plainTurn("blocked"), "me");
    assert.equal(plainTurn("working"), "flight");
    assert.equal(plainTurn("done"), "ready");
    assert.equal(plainTurn("idle"), "old");
    assert.equal(plainTurn("unknown"), "open");

    const subs = new Map([
      ["a1", ["idle", "working"]],
      ["a2", ["working", "blocked"]],
      ["a3", ["idle"]],
    ]);
    assert.equal(turnOf({ address: "a1", status: "idle" }, subs), "flight");
    assert.equal(turnOf({ address: "a2", status: "working" }, subs), "me");
    assert.equal(turnOf({ address: "a3", status: "blocked" }, subs), "me");
  });

  it("rankOf keeps viewed done agent in RANK.done while held as idle", () => {
    const held = { address: "a1", rank: RANK.done };
    assert.equal(rankOf({ address: "a1", status: "idle" }, held), RANK.done);
    assert.equal(rankOf({ address: "a1", status: "working" }, held), RANK.working);
    assert.equal(rankOf({ address: "a2", status: "idle" }, held), RANK.idle);
    assert.equal(rankOf({ address: "a1", status: "unknown" }, null), 0);
  });
});

describe("folder-colors.js", () => {
  it("resolves ansi tokens, passes custom hex through and falls back when empty", () => {
    assert.equal(folderColor("ansi4", "#000"), "#5b8def");
    assert.equal(folderColor("#123456", "#000"), "#123456");
    assert.equal(folderColor("", "#999"), "#999");
    assert.equal(folderColor(null, "#999"), "#999");
  });

  it("machineLook picks list order color, hashes unknown names deterministically and flags unavailable", () => {
    const list = [
      { name: "m0", layout: "ready" },
      { name: "m1", layout: "unavailable" },
    ];
    assert.deepEqual(machineLook("m0", list), { name: "m0", color: "#8b7cf6", away: false });
    assert.deepEqual(machineLook("m1", list), { name: "m1", color: "#22a99a", away: true });
    assert.deepEqual(machineLook("unlisted", list), machineLook("unlisted", list));
    assert.equal(machineLook("unlisted", list).away, false);
  });

  it("machineLook enforces route_id > name > id precedence, bridges relevo.machines, and ignores local entries", () => {
    const local = { name: null, id: "local", route_id: "local", layout: "ready" };
    assert.equal(isRemoteMachine(local), false);
    assert.equal(machineLook("local", [local]).away, false);

    // Precedence collision: exact name "c2" wins over another machine whose id is "c2".
    const precedence = [
      local,
      { name: "lab", id: "c2", layout: "ready" },
      { name: "c2", id: "c1", layout: "unavailable" },
    ];
    assert.deepEqual(machineLook("c2", precedence), { name: "c2", color: "#22a99a", away: true });

    // Direct route_id wins over name.
    const withRoute = [
      { name: "core:c2", layout: "ready" },
      { name: "lab", route_id: "core:c2", layout: "unavailable" },
    ];
    assert.deepEqual(machineLook("core:c2", withRoute), { name: "lab", color: "#22a99a", away: true });

    // Bridge through relevo.machines when machines() only carries { name, layout }.
    const netId = `net:${"a".repeat(64)}`;
    const live = [local, { name: "box", layout: "ready" }, { name: "lab", layout: "unavailable" }];
    const awayMap = {
      [netId]: { state: "needs_login", why: null, name: "lab", network: true },
      "core:c2": { state: "needs_login", why: null, name: "lab" },
    };
    assert.deepEqual(machineLook(netId, live, awayMap), { name: "lab", color: "#22a99a", away: true });
    assert.deepEqual(machineLook("core:c2", live, awayMap), { name: "lab", color: "#22a99a", away: true });

    // Stale relevo.machines entry flips back to away: false as soon as the single live machine is ready.
    const reconnected = [local, { name: "box", layout: "ready" }, { name: "lab", layout: "ready" }];
    assert.deepEqual(machineLook("core:c2", reconnected, awayMap), { name: "lab", color: "#22a99a", away: false });

    // Colliding live names fall back to directAway instead of guessing which one reconnected.
    const colliding = [
      { name: "vps", layout: "ready" },
      { name: "vps", layout: "unavailable" },
    ];
    assert.deepEqual(
      machineLook("core:c1", colliding, { "core:c1": { state: "needs_login", why: null, name: "vps" } }),
      { name: "vps", color: "#8b7cf6", away: true },
    );
  });

  it("machineAway and selector helpers guard prototype keys, network peers, and invalid names", () => {
    const awayMap = { "core:c2": { state: "needs_login", why: null, name: "lab" } };
    assert.deepEqual(machineAway(awayMap, "core:c2"), { state: "needs_login", why: null, name: "lab" });
    assert.equal(machineAway(awayMap, "missing"), null);
    assert.equal(machineAway(awayMap, "constructor"), null);
    assert.equal(machineAway(awayMap, "toString"), null);
    assert.equal(machineAway(awayMap, ""), null);
    assert.equal(machineAway(null, "core:c2"), null);

    assert.equal(machineOf("core:c2/t7"), "core:c2");
    assert.equal(machineOf("t7"), null);
    assert.equal(isMachineName("lab-01.local"), true);
    assert.equal(isMachineName("core:c2"), false);
    assert.equal(isMachineName("-bad"), false);
    assert.equal(isMachineName(null), false);
    assert.equal(isNetworkMachine({ network: true }), true);
    assert.equal(isNetworkMachine({ route_id: "net:abc" }), true);
    assert.equal(isNetworkMachine({ target: "net:abc" }), true);
    assert.equal(isNetworkMachine({ route_id: "core:c2", target: "me@10.0.0.6" }), false);
    assert.equal(machineSelector({ route_id: "core:c2", id: "c2", name: "lab" }), "core:c2");
    assert.equal(machineSelector({ id: "c2", name: "lab" }), "c2");
    assert.equal(machineSelector({ name: "lab" }), "lab");
    assert.deepEqual(machineKeys({ name: "lab", id: "c2", route_id: "core:c2" }), ["lab", "core:c2"]);
    assert.deepEqual(machineKeys({ route_id: "net:abc" }), ["net:abc"]);
    assert.deepEqual(machineKeys({ name: "lab", route_id: "lab" }), ["lab"]);
  });
});

describe("lib/state.js edge cases", () => {
  it("validSince rejects non-finite, zero, negative, string and future timestamps", () => {
    const now = 1_700_000_000_000;
    for (const since of [NaN, Infinity, -Infinity, -1, 0, "1000", null, undefined, now + 1]) {
      assert.equal(validSince({ since }, now), null, `expected null for ${String(since)}`);
    }
    assert.equal(validSince({ since: 1 }, now), 1);
    assert.equal(validSince({ since: now }, now), now);
  });

  it("trackAgentChanges enforces the exact 30-day departed-agent retention boundary", () => {
    const TTL = 30 * 86400000;
    const now = 2_000_000_000_000;
    const changed = {
      "keep-edge": { s: "idle", at: now - TTL },
      "drop-past": { s: "idle", at: now - TTL - 1 },
    };
    const dirty = trackAgentChanges(changed, [{ address: "live", status: "working", since: now - 1000 }], now);
    assert.equal(dirty, true);
    assert.ok("keep-edge" in changed);
    assert.equal("drop-past" in changed, false);
  });
});
