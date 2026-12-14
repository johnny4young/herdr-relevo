import "./fake/register.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  GLANCE_ASK_BODY_MAX,
  GLANCE_CALM_MS,
  GLANCE_MAX_BYTES,
  GLANCE_WINDOW_SUPPRESS_MS,
  applyAlertSuppression,
  buildGlanceSnapshot,
  isLoopbackAddress,
  isWindowActive,
  shouldPushEvent,
  tightestUsage,
  utf8Bytes,
  validateGlanceAction,
} from "../lib/glance.js";

const { GlanceExporter } = await import("../glance-export.js");

test("buildGlanceSnapshot: keeps <= 15 KiB cap (even after alert suppression), deduplicates asks, supports ISO runs & normalized quotas", () => {
  const now = 1_750_000_000_000;
  const entries = [
    // Duplicate local blocked entry for terminal t1 (already covered by live ask t1.100.42).
    { id: "in-t1", turn: "me", title: "repo", text: "npm test" },
  ];
  for (let i = 0; i < 60; i++) {
    entries.push({
      id: `pr-https://github.com/org/repo/pull/${i + 1}`,
      turn: i < 5 ? "me" : i < 10 ? "ready" : "flight",
      title: `repo #${i + 1} with a long descriptive pull request title`,
      text: "x".repeat(200),
      snooze: { id: `pr-https://github.com/org/repo/pull/${i + 1}`, updatedAt: 1_750_000_000 - i * 60 },
    });
  }
  const runs = Array.from({ length: 60 }, (_, i) => ({
    id: `run-${i}`,
    title: `Completed run ${i} with lots of detail`,
    state: "accepted",
    turn: "done",
    updatedAt: new Date(now - i * 1000).toISOString(),
    summary: "y".repeat(200),
  }));

  const quotas = { personal: { h5: { pct: 62.4, resets: 1_750_005_000 }, d7: { pct: 31 } } };
  const baseInput = {
    now,
    windowVisible: true,
    lastVisibleAt: now,
    asks: [
      { id: "t1.100.42", terminal: "t1", provider: "claude", pid: 42, tool: "Bash", input: { command: "npm test" }, at: 1_750_000_000, expiresAt: 1_750_000_590 },
      { id: "t2.101.43", terminal: "t2", provider: "claude", pid: 43, tool: "ExitPlanMode", input: { plan: "plan" }, at: 1_750_000_000, expiresAt: 1_750_000_590 },
      { id: "t3.102.44", terminal: "t3", provider: "claude", pid: 44, tool: "Bash", input: { command: `echo ${"a".repeat(GLANCE_ASK_BODY_MAX + 50)}` }, at: 1_750_000_000, expiresAt: 1_750_000_590 },
    ],
    entries,
    runs,
    quotas,
    health: { load: 12, cores: 4, memory: 95, disk: 50 },
    rebootDropped: [{ kind: "claude", address: "s1:t1" }],
  };

  const doc = buildGlanceSnapshot(baseInput);
  assert.ok(utf8Bytes(`${JSON.stringify(doc)}\n`) <= GLANCE_MAX_BYTES, "snapshot fits under 15 KiB");
  const allKeys = new Set([...doc.items.map((i) => i.key), ...doc.events.map((e) => e.key)]);
  const muted = applyAlertSuppression(doc, allKeys);
  assert.ok(utf8Bytes(`${JSON.stringify(muted)}\n`) <= GLANCE_MAX_BYTES, "suppressed snapshot still fits under 15 KiB");

  // 2 eligible asks (t1 + t3) + 5 me PRs (in-t1 deduplicated, ExitPlanMode excluded).
  assert.equal(doc.counts.needs, 7);
  assert.equal(doc.counts.ready, 5);
  assert.equal(doc.counts.working, 50);
  assert.equal(doc.counts.done, 60);
  assert.equal(doc.items.find((i) => i.key === "local:in-t1"), undefined, "blocked terminal covered by ask is not double-counted");
  assert.equal(doc.items.find((i) => i.key === "ask:t1.100.42")?.answer?.askId, "t1.100.42");
  assert.equal(doc.items.find((i) => i.key === "ask:t1.100.42")?.expiresAt, 1_750_000_590_000);
  assert.equal(doc.items.find((i) => i.key === "ask:t2.101.43"), undefined);
  assert.equal(doc.items.find((i) => i.key === "ask:t3.102.44")?.answer, undefined, "truncated Bash ask cannot offer remote Allow");
  assert.equal(doc.items.find((i) => i.key === "ask:t3.102.44")?.expiresAt, 1_750_000_590_000);
  assert.equal(doc.usage?.account, "personal");
  assert.equal(doc.usage?.used, 62);
  assert.equal(doc.usage?.left, 38);
  assert.equal(doc.events.length, 2);

  // Advancing `now` and toggling windowVisible must NOT churn `v` or `urgent`.
  const later = buildGlanceSnapshot({ ...baseInput, now: now + 120_000, windowVisible: false });
  assert.equal(later.v, doc.v);
  assert.equal(later.urgent, doc.urgent);
  assert.equal(later.suppressAlerts, false);
  assert.equal(later.items.find((i) => i.key === "ask:t1.100.42")?.answer?.askId, "t1.100.42", "120s-old ask remains valid before expiresAt");

  // Once now passes expiresAt, expired asks are dropped from the snapshot.
  const expired = buildGlanceSnapshot({ ...baseInput, now: now + 591_000, windowVisible: false });
  assert.equal(expired.items.find((i) => i.key === "ask:t1.100.42"), undefined);
  assert.equal(expired.items.find((i) => i.key === "ask:t3.102.44"), undefined);

  // Changing ONLY 5h usage alters `v`, never `urgent`.
  const moreUsage = buildGlanceSnapshot({
    ...baseInput,
    quotas: { personal: { h5: { pct: 75, resets: 1_750_005_000 }, d7: { pct: 31 } } },
  });
  assert.notEqual(moreUsage.v, doc.v);
  assert.equal(moreUsage.urgent, doc.urgent);

  // Adding a non-urgent working/done run changes `v` ONLY, never `urgent` (preserves 60s calm SSE throttle).
  const moreWorking = buildGlanceSnapshot({
    ...baseInput,
    runs: [...runs, { id: "run-working-extra", title: "Background work", state: "running", turn: "flight", updatedAt: now }],
  });
  assert.notEqual(moreWorking.v, doc.v);
  assert.equal(moreWorking.urgent, doc.urgent);
});

test("tightestUsage reads both normalized fromClaude() groups and raw rate_limits", () => {
  const fromNorm = tightestUsage({
    agy: { h5: { pct: 20 }, groups: [{ label: "Pro", h5: { pct: 84.6, resets: 1_750_005_000 } }] },
    work: { rate_limits: { five_hour: { used_percentage: 50 } } },
  });
  assert.equal(fromNorm?.account, "agy/Pro");
  assert.equal(fromNorm?.used, 85);
  assert.equal(fromNorm?.left, 15);
  assert.equal(fromNorm?.resetsAt, 1_750_005_000_000);
});

test("window visibility grace period and alert suppression recompute urgent cleanly", () => {
  const t0 = 1_750_000_000_000;
  assert.equal(isWindowActive({ windowVisible: true, lastVisibleAt: null }, t0), true);
  assert.equal(isWindowActive({ windowVisible: false, lastVisibleAt: t0 - GLANCE_WINDOW_SUPPRESS_MS + 1 }, t0), true);
  assert.equal(isWindowActive({ windowVisible: false, lastVisibleAt: t0 - GLANCE_WINDOW_SUPPRESS_MS }, t0), false);

  const doc = buildGlanceSnapshot({
    now: t0,
    asks: [{ id: "t1.1.99", terminal: "t1", provider: "claude", pid: 99, tool: "Bash", input: { command: "ls" }, at: t0 / 1000 }],
  });
  assert.equal(doc.items[0].alert, true);
  const suppressed = applyAlertSuppression(doc, new Set(["ask:t1.1.99"]));
  assert.equal(suppressed.items[0].alert, false);
  assert.notEqual(suppressed.urgent, doc.urgent);
});

test("shouldPushEvent pushes urgent immediately and throttles routine v changes to 60s", () => {
  const a = { v: "v1", urgent: "u1" };
  const bRoutine = { v: "v2", urgent: "u1" };
  const cUrgent = { v: "v3", urgent: "u2" };

  assert.equal(shouldPushEvent(null, a, { lastSentAt: 0, now: 1000 }), "urgent");
  assert.equal(shouldPushEvent(a, { v: "v1", urgent: "u1" }, { lastSentAt: 1000, now: 2000 }), null);
  assert.equal(shouldPushEvent(a, bRoutine, { lastSentAt: 1000, now: 1000 + GLANCE_CALM_MS - 1 }), "defer");
  assert.equal(shouldPushEvent(a, bRoutine, { lastSentAt: 1000, now: 1000 + GLANCE_CALM_MS }), "update");
  assert.equal(shouldPushEvent(a, cUrgent, { lastSentAt: 1000, now: 1005 }), "urgent");
});

test("validateGlanceAction enforces strict allowlist for answer and snooze only", () => {
  assert.deepEqual(validateGlanceAction({ type: "answer", askId: "t1.123.45", choice: "allow" }), {
    ok: true,
    action: { type: "answer", askId: "t1.123.45", choice: "allow" },
  });
  assert.deepEqual(validateGlanceAction({ type: "answer", askId: "t1.123.45", choice: "deny", note: "stop\nnow" }), {
    ok: true,
    action: { type: "answer", askId: "t1.123.45", choice: "deny", note: "stop now" },
  });
  assert.deepEqual(validateGlanceAction({ type: "snooze", id: "pr-https://github.com/a/b/pull/1", minutes: 45, label: "a #1" }), {
    ok: true,
    action: { type: "snooze", id: "pr-https://github.com/a/b/pull/1", minutes: 45, label: "a #1" },
  });

  // Disallowed actions, extra keys, traversal, shell metacharacters, bad types.
  for (const bad of [
    null,
    [],
    { type: "send", text: "rm -rf /" },
    { type: "exec", cmd: "whoami" },
    { type: "answer", askId: "../etc/passwd", choice: "allow" },
    { type: "answer", askId: "t1.1.2", choice: "always" },
    { type: "answer", askId: "t1.1.2", choice: "allow", note: "unexpected" },
    { type: "answer", askId: "t1.1.2", choice: "allow", extra: true },
    { type: "snooze", id: "../evil", minutes: 30 },
    { type: "snooze", id: "pr-https://github.com/a/b/pull/1;rm", minutes: 30 },
    { type: "snooze", id: "pr-https://github.com/a/b/pull/1$(id)", minutes: 30 },
    { type: "snooze", id: "in-s1:t1", minutes: 0 },
    { type: "snooze", id: "in-s1:t1", minutes: 1441 },
    { type: "snooze", id: "in-s1:t1", minutes: 15.5 },
  ]) {
    assert.equal(validateGlanceAction(bad).ok, false, `expected reject: ${JSON.stringify(bad)}`);
  }

  assert.equal(isLoopbackAddress("127.0.0.1"), true);
  assert.equal(isLoopbackAddress("::1"), true);
  assert.equal(isLoopbackAddress("::ffff:127.0.0.1"), true);
  assert.equal(isLoopbackAddress("192.168.1.5"), false);
});

test("GlanceExporter writes via writeTextFile (never argv), filters stale asks, and retries after write errors", async () => {
  const execCalls = [];
  const written = [];
  let failWrite = false;
  let now = 1_750_000_000_000;
  let visible = true;
  let enabled = false;
  const exporter = new GlanceExporter({
    execFn: async (...args) => { execCalls.push(args); return { code: 0 }; },
    writeFileFn: async (p, body) => {
      if (failWrite) throw Error("ENOSPC");
      written.push({ p, body });
    },
    homeFn: () => "/home/test",
    sharedFn: () => null,
    unseenFn: () => !visible,
    enabledFn: () => enabled,
    nowFn: () => now,
  });

  const inbox = {
    local: [{ kind: "blocked", agent: { address: "t1" }, repo: "app", prompt: { question: "Run?" }, at: now / 1000 }],
    hookAsks: new Map([
      ["t1", { id: "t1.1.42", terminal: "t1", provider: "claude", pid: 42, tool: "Bash", input: { command: "ls" }, at: now / 1000 - 120, expiresAt: now / 1000 + 470 }],
      // Stale/unblocked terminal ask must be excluded.
      ["t2", { id: "t2.1.43", terminal: "t2", provider: "claude", pid: 43, tool: "Bash", input: { command: "pwd" }, at: now / 1000, expiresAt: now / 1000 + 590 }],
    ]),
    workflowTasks: [],
  };

  assert.equal(exporter.publish(inbox, []), false);
  assert.equal(written.length, 0);

  enabled = true;
  assert.equal(exporter.publish(inbox, []), true);
  await exporter.writeQueue;
  assert.equal(written.length, 1);
  // Payload never passed in shell argv.
  assert.ok(execCalls.every(([, args]) => !args.some((a) => String(a).includes('"format":1'))));
  const parsed = JSON.parse(written[0].body);
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].key, "ask:t1.1.42");
  assert.equal(parsed.items[0].expiresAt, now + 470_000);

  // Unchanged within heartbeat window -> skipped.
  now += 2000;
  assert.equal(exporter.publish(inbox, []), false);
  assert.equal(written.length, 1);

  // Failed write clears lastSig so the very next call retries even if nothing changed.
  failWrite = true;
  visible = false;
  now += 500;
  assert.equal(exporter.publish(inbox, []), true);
  await exporter.writeQueue;
  assert.equal(written.length, 1);

  failWrite = false;
  assert.equal(exporter.publish(inbox, []), true);
  await exporter.writeQueue;
  assert.equal(written.length, 2);
});

test("buildGlanceSnapshot fails closed on malformed expiresAt and enforces ASK_MAX_AGE_S ceiling", () => {
  const now = 1_750_000_000_000;
  const nowSec = now / 1000;
  const snap = buildGlanceSnapshot({
    now,
    asks: [
      { id: "t1.1.42", terminal: "t1", provider: "claude", pid: 42, tool: "Bash", input: { command: "ls" }, at: nowSec - 10, expiresAt: "not-a-time" },
      { id: "t2.1.43", terminal: "t2", provider: "claude", pid: 43, tool: "Bash", input: { command: "pwd" }, at: nowSec - 700 },
    ],
    entries: [
      { id: "in-t1", turn: "me", title: "app", text: "Run?", at: nowSec },
    ],
  });
  // Malformed ask does not emit an ask item and does not suppress the fallback local card; legacy ask >600s is omitted.
  assert.equal(snap.items.some((i) => i.key.startsWith("ask:")), false);
  assert.equal(snap.items.some((i) => i.key === "local:in-t1"), true);
});

test("GlanceExporter names a limit cutoff or MCP wait instead of a file count", async () => {
  const written = [];
  const now = 1_750_000_000_000;
  const exporter = new GlanceExporter({
    execFn: async () => ({ code: 0 }), writeFileFn: async (p, body) => { written.push(body); }, homeFn: () => "/home/test",
    sharedFn: () => null, unseenFn: () => false, enabledFn: () => true, nowFn: () => now,
  });
  const inbox = {
    local: [
      { kind: "stopped", agent: { address: "t1" }, repo: "app", reason: "stopped by limit", at: now / 1000 },
      { kind: "mcp", agent: { address: "t2" }, repo: "api", reason: "waiting for a response from an MCP server", at: now / 1000 },
    ],
    workflowTasks: [],
  };
  assert.equal(exporter.publish(inbox, [{ id: "in-t1", turn: "me" }, { id: "in-t2", turn: "me" }]), true);
  await exporter.writeQueue;
  const body = written.at(-1);
  assert.match(body, /stopped by limit/);
  assert.match(body, /waiting for a response from an MCP server/);
  assert.doesNotMatch(body, /0 files/);
});
