// Regression tests for Live Agent Pulse, Silent Stall Detection, Warm-Cache Expiry Alerts, and Cold-Cache Guard.
import "./fake/register.mjs";
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fake, resetFake } from "./fake/herdr.mjs";
import { fakeCx, find, text, click, flush } from "./fake/ui.mjs";
import { cacheState, contextWindowFor, detectStall, formatModelName, STALL_MS } from "../lib/pulse.js";
import { clearAndSend } from "../runtime/clear-send.mjs";

const { cacheExpiryAlerts } = await import("../alerts.js");
const { QuickReplies, openReplies } = await import("../replies.js");
const { AGENT_CONTEXT } = await import("../usage-scan.js");
const { default: Agents } = await import("../../relevo-agents/main.js");

let tempHome = null;

beforeEach(() => {
  resetFake();
  tempHome = mkdtempSync(join(tmpdir(), "relevo-pulse-"));
});

afterEach(() => {
  if (tempHome) rmSync(tempHome, { recursive: true, force: true });
  tempHome = null;
});

test("pulse helpers classify warm/expiring/cold caches, 1M windows, and silent stalls", () => {
  assert.equal(formatModelName("claude-opus-4-6-20260101"), "Opus 4.6");
  assert.equal(formatModelName("gemini-4-neon-high"), "Gemini 4 Neon");
  assert.equal(contextWindowFor("gemini-4-neon-high", 50000), 1000000);
  assert.equal(contextWindowFor("claude-opus-4-6", 50000), 1000000);
  assert.equal(contextWindowFor("claude-haiku-4-5", 50000), 200000);

  const now = 10000;
  // 180k context, 1h cache with 5m left -> expiring
  const exp = cacheState({ at: now - 3300, ttl: 3600, context: 180000 }, "idle", now);
  assert.equal(exp.expiring, true);
  assert.equal(exp.cold, false);
  // 180k context, cache gone -> cold
  const cold = cacheState({ at: now - 4000, ttl: 3600, context: 180000 }, "done", now);
  assert.equal(cold.cold, true);
  assert.equal(cold.expiring, false);
  // Small context (<150k), cache gone -> not cold-guarded
  const small = cacheState({ at: now - 4000, ttl: 3600, context: 40000 }, "idle", now);
  assert.equal(small.cold, false);

  // Silent stall tracking: unchanged screen + transcript timestamp past STALL_MS
  const s0 = detectStall(null, { screen: "running tests...", at: 500, status: "working", nowMs: 1000 });
  assert.equal(s0.stalled, false);
  const s1 = detectStall(s0, { screen: "running tests...", at: 500, status: "working", nowMs: 1000 + STALL_MS });
  assert.equal(s1.stalled, true);
  assert.equal(s1.quietMs, STALL_MS);
  // New output resets stall immediately
  const s2 = detectStall(s1, { screen: "all 42 tests passed", at: 500, status: "working", nowMs: 1000 + STALL_MS + 1000 });
  assert.equal(s2.stalled, false);
});

test("cacheExpiryAlerts fires once per (agent, message) for expiring >=150k 1h caches", () => {
  const now = 10000;
  const contexts = { t1: { at: now - 3300, ttl: 3600, context: 210000 } };
  const agentList = [{ address: "t1", status: "done", tab_name: "api", pane: "p1" }];
  const paneList = [{ pane: "p1", cwd: "/w/api" }];
  cacheExpiryAlerts(contexts, agentList, paneList, now);
  assert.equal(fake.notices.length, 1);
  assert.match(fake.notices[0].title, /prompt cache expires in 5m/);
  // Calling again for the same turn does not repeat the alert
  cacheExpiryAlerts(contexts, agentList, paneList, now + 30);
  assert.equal(fake.notices.length, 1);
});

test("QuickReplies shows cold-cache guard strip and Compact -> new opens note handoff", async () => {
  const now = Math.floor(Date.now() / 1000);
  fake.agents = [{ address: "t1", status: "idle", tab_name: "api", pane: "p1", focused: true, space: "sp1" }];
  fake.panes = [{ pane: "p1", cwd: "/w/api" }];
  fake.terminals = [{ address: "t1", state: "live", labels: {} }];
  fake.stored[AGENT_CONTEXT] = { t1: { model: "claude-opus-4-6", context: 195000, ttl: 3600, at: now - 5000 } };
  await openReplies("t1");
  const overlay = fake.overlays.at(-1);
  assert.equal(overlay.props.coldContext, 195000);

  fake.props = { ...overlay.props, overlay: "qr-1" };
  const view = new QuickReplies(), cx = fakeCx();
  view.init({}, cx);
  let tree = view.render();
  assert.match(text(find(tree, "reply-cache-guard")), /Cache cold · 195k ctx/);
  click(find(tree, "reply-clear-first"), cx);
  assert.equal(view.clearFirst, true);
  click(find(view.render(), "reply-compact-handoff"), cx);
  assert.equal(fake.overlays.at(-1).props.role, "handoff");
  assert.equal(fake.overlays.at(-1).props.reason, "cache");
  view.close();
});

test("runtime clearAndSend reads & deletes 0600 prompt file, sends /clear, waits idle, then sends prompt", async () => {
  const promptsDir = join(tempHome, ".local/state/relevo/prompts");
  mkdirSync(promptsDir, { recursive: true, mode: 0o700 });
  const promptFile = join(promptsDir, "msg-1.txt");
  writeFileSync(promptFile, "Continue with PR #2", { mode: 0o600 });

  const sent = [];
  let checks = 0;
  const host = {
    exec: async (cmd, args) => { sent.push([cmd, ...args]); return { code: 0, stdout: "", stderr: "" }; },
    record: async () => ({ status: ++checks < 2 ? "working" : "idle" }),
    sleep: async () => {},
  };
  const res = await clearAndSend({ userHome: tempHome, payload: { address: "t1", promptFile }, host });
  assert.equal(res.ok, true);
  assert.equal(existsSync(promptFile), false);
  assert.deepEqual(sent, [["hc", "send", "t1", "/clear"], ["hc", "send", "t1", "Continue with PR #2"]]);
});

test("relevo-agents shows live tool verb, silent-stall quiet pill, and outside-Herdr Antigravity rows", async () => {
  const now = Date.now();
  fake.agents = [{ address: "t1", status: "working", space: "sp1", space_name: "api", pane: "p1", tab: "tb1", seq: 1 }];
  fake.spaces = [{ id: "sp1", name: "api", tabs: [{ id: "tb1", name: "api" }] }];
  fake.panes = [{ pane: "p1", tab: "tb1", terminal: "t1", cwd: "/w/api" }];
  fake.terminals = [{ address: "t1", state: "live", labels: {} }];
  fake.stored[AGENT_CONTEXT] = {
    t1: { model: "claude-opus-4-6", context: 120000, ttl: 3600, at: Math.floor(now / 1000) - 400, doing: "editing auth.js", stalled: true, quietMs: 6 * 60000 },
  };
  fake.stored["relevo.agy"] = [
    { id: "44d41124-baa5-4535-944e-803e82d86ddd", provider: "agy", project: "web", title: "Audit CSS", state: "review", at: Math.floor(now / 1000) - 60, said: "Updated grid tokens." },
  ];
  const mod = new Agents(), cx = fakeCx();
  mod.init({}, cx);
  const tree = mod.render(cx);
  assert.match(text(find(tree, "what-t1")), /editing auth\.js/);
  assert.match(text(find(tree, "stall-t1")), /quiet 6m/);
  click(find(tree, "stall-t1"), cx);
  assert.deepEqual(fake.runs.at(-1), ["terminal.peek", { terminal: "t1" }]);
  const agyRow = find(tree, "ew-44d41124-baa5-4535-944e-803e82d86ddd");
  assert.ok(agyRow);
  assert.match(text(agyRow), /Antigravity/);
  mod.close();
});
