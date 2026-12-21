// Pure Node unit tests for relevo-agents (no Herdr fake).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { URL } from "node:url";

import { folderColor, machineLook } from "../folder-colors.js";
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
  it("lib/grouping.js, lib/state.js and folder-colors.js do not import herdr, gpui or main.js", () => {
    for (const rel of ["../lib/grouping.js", "../lib/state.js", "../folder-colors.js"]) {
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
    assert.equal(tildeName.test("/Users/dev/foo"), false);
    assert.equal(tildeName.test("/home/dev/foo"), false);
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
    assert.equal(plainTurn("idle"), "ready");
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
    assert.deepEqual(machineLook("m0", list), { color: "#8b7cf6", away: false });
    assert.deepEqual(machineLook("m1", list), { color: "#22a99a", away: true });
    assert.deepEqual(machineLook("unlisted", list), machineLook("unlisted", list));
    assert.equal(machineLook("unlisted", list).away, false);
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
