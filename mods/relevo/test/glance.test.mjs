import "./fake/register.mjs";
import crypto from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake, calls } from "./fake/herdr.mjs";
import { fakeCx, flush } from "./fake/ui.mjs";
import {
  GLANCE_ASK_BODY_MAX,
  GLANCE_ASK_HEARTBEAT_MS,
  GLANCE_ASK_STALE_MS,
  GLANCE_CALM_MS,
  GLANCE_MAX_BYTES,
  GLANCE_SCREEN_ANS_DIR,
  GLANCE_SCREEN_ASK_TTL_MS,
  GLANCE_WINDOW_SUPPRESS_MS,
  applyAlertSuppression,
  buildGlanceSnapshot,
  codexApprovalOptions,
  codexScreenAsk,
  isLoopbackAddress,
  isWindowActive,
  matchScreenAnswer,
  parseScreenAnswers,
  screenAskHash,
  screenAskId,
  sha256Hex,
  shouldPushEvent,
  tightestUsage,
  utf8Bytes,
  validateGlanceAction,
} from "../lib/glance.js";
import { readPrompt } from "../lib/prompt.js";

const { GlanceExporter, glanceCodexApprovals } = await import("../glance-export.js");
const { Inbox } = await import("../inbox.js");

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

const codexScreen = (cmd, { cursor = 1, withPersistent = true } = {}) => {
  const mark = (n) => (cursor === n ? "›" : " ");
  const lines = [
    "• Running command",
    "",
    "  Would you like to run the following command?",
    "",
    "  Environment: local",
    "  Reason: Run test suite",
    "",
    `  $ ${cmd}`,
    "",
    `${mark(1)} 1. Yes, proceed (y)`,
  ];
  if (withPersistent) {
    lines.push(`${mark(2)} 2. Yes, and don't ask again for commands that start with npm test (p)`);
    lines.push(`${mark(3)} 3. No, and tell Codex what to do differently (esc)`);
  } else {
    lines.push(`${mark(2)} 2. No, and tell Codex what to do differently (esc)`);
  }
  return lines.join("\n");
};
const boundPrompt = (cmd, blockedAt = 1000, opts) => Object.assign(readPrompt(codexScreen(cmd, opts)), { blockedAt });

test("sha256Hex matches node:crypto and screenAskHash is deterministic & cursor-independent", () => {
  for (const sample of ["", "abc", "x".repeat(200), "café 🚀 — español"]) {
    const expected = crypto.createHash("sha256").update(sample, "utf8").digest("hex");
    assert.equal(sha256Hex(sample), expected);
  }
  const p1 = boundPrompt("npm test", 1000, { cursor: 1 });
  const p2 = boundPrompt("npm test", 1000, { cursor: 2 });
  const pOther = boundPrompt("rm -rf /tmp/other", 1000, { cursor: 1 });
  assert.equal(screenAskHash(p1), screenAskHash(p2), "cursor movement does not alter prompt hash");
  assert.notEqual(screenAskHash(p1), screenAskHash(pOther), "different command produces different hash");
  assert.match(screenAskHash(p1), /^[0-9a-f]{24}$/);
  assert.equal(screenAskId("t1", screenAskHash(p1)), `t1.${screenAskHash(p1)}`);
  assert.equal(screenAskId("../t1", screenAskHash(p1)), null);
  assert.equal(screenAskId("t1", "short"), null);

  // Persistent option is never mapped to allow or deny.
  const opts = codexApprovalOptions(p1);
  assert.equal(opts?.allow?.n, 1);
  assert.equal(opts?.deny?.n, 3);
});

test("validateGlanceAction validates screen-answer strictly", () => {
  const hash = "0123456789abcdef01234567";
  assert.deepEqual(validateGlanceAction({ type: "screen-answer", askId: `t1.${hash}`, choice: "allow" }), {
    ok: true,
    action: { type: "screen-answer", askId: `t1.${hash}`, choice: "allow" },
  });
  assert.deepEqual(validateGlanceAction({ type: "screen-answer", askId: `t1.${hash}`, choice: "deny" }), {
    ok: true,
    action: { type: "screen-answer", askId: `t1.${hash}`, choice: "deny" },
  });

  for (const bad of [
    { type: "screen-answer", askId: "t1", choice: "allow" },
    { type: "screen-answer", askId: `../t1.${hash}`, choice: "allow" },
    { type: "screen-answer", askId: `box/t1.${hash}`, choice: "allow" },
    { type: "screen-answer", askId: `t1..${hash}`, choice: "allow" },
    { type: "screen-answer", askId: "t1.not-hex-hash-value", choice: "allow" },
    { type: "screen-answer", askId: `t1.${hash}`, choice: "always" },
    { type: "screen-answer", askId: `t1.${hash}`, choice: "1" },
    { type: "screen-answer", askId: `t1.${hash}`, choice: 1 },
    { type: "screen-answer", askId: `t1.${hash}`, choice: "deny", note: "nope" },
    { type: "screen-answer", askId: `t1.${hash}`, choice: "allow", extra: true },
  ]) {
    assert.equal(validateGlanceAction(bad).ok, false, `expected reject: ${JSON.stringify(bad)}`);
  }
});

test("buildGlanceSnapshot emits screen-ask for Codex approvals, deduplicates local card, and omits answer when truncated", () => {
  const now = 1_750_000_000_000;
  const shortPrompt = boundPrompt("npm test");
  const longPrompt = boundPrompt(`echo ${"a".repeat(GLANCE_ASK_BODY_MAX + 40)}`);
  const shortAsk = codexScreenAsk("t1", shortPrompt, { repo: "app", at: now / 1000 });
  const longAsk = codexScreenAsk("t2", longPrompt, { repo: "app", at: now / 1000 });
  assert.ok(shortAsk && longAsk);

  const doc = buildGlanceSnapshot({
    now,
    codexApprovals: true,
    screenAsks: [shortAsk, longAsk],
    screenEvents: [
      { key: "screen-answer:ignored:t3.0123456789abcdef01234567", title: "Ignored stale remote answer", body: "Prompt changed on t3; nothing was sent", at: now },
    ],
    entries: [
      { id: "in-t1", turn: "me", title: "app", text: "Would you like to run the following command?" },
      { id: "in-t2", turn: "me", title: "app", text: "Would you like to run the following command?" },
    ],
  });

  assert.equal(doc.counts.needs, 2);
  assert.equal(doc.items.find((i) => i.key === "local:in-t1"), undefined, "Codex screen-ask deduplicates local:in-t1");
  assert.equal(doc.items.find((i) => i.key === "local:in-t2"), undefined, "Codex screen-ask deduplicates local:in-t2");

  const item1 = doc.items.find((i) => i.key === `screen-ask:${shortAsk.id}`);
  assert.equal(item1?.type, "screen-ask");
  assert.equal(item1?.alert, true);
  assert.equal(item1?.body, "npm test");
  assert.deepEqual(item1?.answer, {
    type: "screen-answer",
    askId: shortAsk.id,
    terminal: "t1",
    hash: shortAsk.hash,
    choices: [
      { id: "allow", label: "Allow once" },
      { id: "deny", label: "Deny" },
    ],
  });

  const item2 = doc.items.find((i) => i.key === `screen-ask:${longAsk.id}`);
  assert.equal(item2?.type, "screen-ask");
  assert.equal(item2?.answer, undefined, "truncated Codex command is shown read-only without remote answer");

  assert.equal(doc.events.length, 1);
  assert.equal(doc.events[0].kind, "screen-answer");
  assert.equal(doc.events[0].alert, true);
});

test("GlanceExporter publishes Codex screen-asks from inbox.local without touching ask-hook/req", async () => {
  const written = [];
  const execCalls = [];
  const now = 1_750_000_000_000;
  const prompt = boundPrompt("git status");
  const expectedHash = screenAskHash(prompt);

  const exporter = new GlanceExporter({
    execFn: async (...args) => { execCalls.push(args); return { code: 0 }; },
    writeFileFn: async (p, body) => { written.push({ p, body }); },
    homeFn: () => "/home/test",
    sharedFn: () => null,
    unseenFn: () => true,
    enabledFn: () => true,
    codexApprovalsFn: () => true,
    nowFn: () => now,
  });

  const inbox = {
    local: [{ kind: "blocked", agent: { address: "t1" }, repo: "app", prompt, at: now / 1000 }],
    hookAsks: new Map(),
    workflowTasks: [],
    glanceScreenEvents: [],
  };

  assert.equal(exporter.publish(inbox, [{ id: "in-t1", turn: "me" }]), true);
  await exporter.writeQueue;
  assert.equal(written.length, 1);
  assert.ok(execCalls.every(([, args]) => !args.some((a) => String(a).includes("ask-hook/req"))));
  const doc = JSON.parse(written[0].body);
  assert.equal(doc.items.length, 1);
  assert.equal(doc.items[0].key, `screen-ask:t1.${expectedHash}`);
  assert.equal(doc.items[0].answer?.type, "screen-answer");
  assert.equal(doc.items[0].answer?.hash, expectedHash);
});

test("Reviews screen-answer consumer: hash mismatch presses ZERO keys and reports stale event; matching hash presses single-turn Allow/Deny only", async () => {
  resetFake();
  const promptA = boundPrompt("npm test", 1000, { cursor: 1, withPersistent: true });
  const hashA = screenAskHash(promptA);
  const askIdA = screenAskId("t1", hashA);
  const now = Date.now();

  // Direct pure matcher check for mismatch, expiry, and matching.
  const promptB = boundPrompt("rm -rf /tmp/danger", 1000, { cursor: 1, withPersistent: true });
  const parsedAns = parseScreenAnswers(`${askIdA}.json\t${JSON.stringify({ askId: askIdA, terminal: "t1", hash: hashA, choice: "allow", at: now })}\n`);
  assert.equal(parsedAns.length, 1);
  assert.equal(parsedAns[0].valid, true);
  assert.equal(matchScreenAnswer(parsedAns[0], promptB, { now }).ok, false);
  assert.equal(matchScreenAnswer(parsedAns[0], promptB, { now }).reason, "hash-mismatch");
  assert.equal(matchScreenAnswer(parsedAns[0], promptA, { now }).option?.n, 1);

  const mkInbox = () => {
    const inbox = new Inbox();
    inbox.local = [{ kind: "blocked", agent: { address: "t1", tab_name: "codex" }, repo: "app", prompt: promptA, at: now / 1000 }];
    inbox.prompts = new Map([["t1", { since: now / 1000, prompt: promptA, free: null }]]);
    inbox.notes = new Map([["t1", "local draft note that remote must not send"]]);
    inbox.answering = new Map();
    inbox.nextAt = new Map();
    inbox.glanceScreenEvents = [];
    inbox.glance = { publish: () => true, codexApprovals: () => true };
    inbox.publish = () => {};
    inbox.scanLocal = () => {};
    return inbox;
  };

  // Case 1: Live screen changed to a DIFFERENT command -> ZERO hc keys/send calls, claims answer file, surfaces stale event.
  fake.agents = [{ address: "t1", status: "blocked", tab_name: "codex" }];
  let currentScreen = codexScreen("rm -rf /tmp/danger", { cursor: 1, withPersistent: true });
  const claimed = [];
  fake.exec = (cmd, args) => {
    if (cmd === "hc" && args[0] === "read") return { code: 0, stdout: currentScreen };
    if (cmd === "hc" && args[0] === "get") return { code: 0, stdout: JSON.stringify({ status_ms: 1000 }) };
    if (cmd === "sh" && args[1]?.includes("mv -f")) { claimed.push([args[4], args[5]]); return { code: 0, stdout: "" }; }
    if (cmd === "sh" && args[1]?.includes("head -c 4096")) {
      return { code: 0, stdout: `${askIdA}.json\t${JSON.stringify({ askId: askIdA, terminal: "t1", hash: hashA, choice: "allow", at: now })}\n` };
    }
    return { code: 0, stdout: "" };
  };

  const cx = fakeCx();
  const inboxMismatch = mkInbox();
  inboxMismatch.consumeScreenAnswers(cx);
  await flush();

  assert.equal(calls(/^hc (keys|send)\b/).length, 0, "mismatched hash MUST NOT press any key or send any input");
  assert.deepEqual(claimed, [[`${askIdA}.json`, `${askIdA}.claimed`]], "stale answer file is atomically claimed");
  assert.equal(inboxMismatch.glanceScreenEvents.length, 1);
  assert.equal(inboxMismatch.glanceScreenEvents[0].title, "Ignored stale remote answer");
  assert.match(inboxMismatch.glanceScreenEvents[0].body, /Prompt changed on t1/);
  assert.ok(fake.notices.some((n) => n.title === "Ignored stale remote answer"));

  // Case 2: Matching hash + choice "deny" when cursor sits on option 2 (the persistent option) -> presses its key (esc), NEVER option 2, and never sends local draft note.
  resetFake();
  fake.agents = [{ address: "t1", status: "blocked", tab_name: "codex" }];
  const screenAt2 = codexScreen("npm test", { cursor: 2, withPersistent: true });
  let afterKeyScreen = "Working…";
  let pressed = false;
  const claimed2 = [];
  fake.exec = (cmd, args) => {
    if (cmd === "hc" && args[0] === "read") return { code: 0, stdout: pressed ? afterKeyScreen : screenAt2 };
    if (cmd === "hc" && args[0] === "get") return { code: 0, stdout: JSON.stringify({ status_ms: 1000 }) };
    if (cmd === "hc" && args[0] === "keys") { pressed = true; return { code: 0, stdout: "" }; }
    if (cmd === "sh" && args[1]?.includes("mv -f") && args[3]?.endsWith(GLANCE_SCREEN_ANS_DIR)) {
      claimed2.push([args[4], args[5]]);
      return { code: 0, stdout: "" };
    }
    if (cmd === "sh" && args[1]?.includes("head -c 4096")) {
      return { code: 0, stdout: `${askIdA}.json\t${JSON.stringify({ askId: askIdA, terminal: "t1", hash: hashA, choice: "deny", at: now })}\n` };
    }
    return { code: 0, stdout: "" };
  };

  const inboxDeny = mkInbox();
  inboxDeny.consumeScreenAnswers(cx);
  await flush();

  assert.deepEqual(calls(/^hc keys\b/), ["hc keys t1 esc"], "deny presses Codex's own key, wherever the cursor is");
  assert.equal(calls(/^hc send\b/).length, 0, "remote screen answer never sends unrelated local draft note");
  assert.deepEqual(claimed2, [[`${askIdA}.json`, `${askIdA}.claimed`]]);

  // Case 3: Matching hash + choice "allow" when cursor sits on option 2 -> presses its key (y), NEVER option 2 ("don't ask again").
  resetFake();
  fake.agents = [{ address: "t1", status: "blocked", tab_name: "codex" }];
  pressed = false;
  fake.exec = (cmd, args) => {
    if (cmd === "hc" && args[0] === "read") return { code: 0, stdout: pressed ? afterKeyScreen : screenAt2 };
    if (cmd === "hc" && args[0] === "get") return { code: 0, stdout: JSON.stringify({ status_ms: 1000 }) };
    if (cmd === "hc" && args[0] === "keys") { pressed = true; return { code: 0, stdout: "" }; }
    if (cmd === "sh" && args[1]?.includes("head -c 4096")) {
      return { code: 0, stdout: `${askIdA}.json\t${JSON.stringify({ askId: askIdA, terminal: "t1", hash: hashA, choice: "allow", at: now })}\n` };
    }
    return { code: 0, stdout: "" };
  };

  const inboxAllow = mkInbox();
  inboxAllow.consumeScreenAnswers(cx);
  await flush();

  assert.deepEqual(calls(/^hc keys\b/), ["hc keys t1 y"], "allow presses Yes, proceed by its key, never option 2");

  // Case 4: Failed atomic claim aborts with zero keypresses (never replays an already-claimed or failed move).
  resetFake();
  fake.agents = [{ address: "t1", status: "blocked", tab_name: "codex" }];
  fake.exec = (cmd, args) => {
    if (cmd === "hc" && args[0] === "read") return { code: 0, stdout: screenAt2 };
    if (cmd === "hc" && args[0] === "get") return { code: 0, stdout: JSON.stringify({ status_ms: 1000 }) };
    if (cmd === "sh" && args[1]?.includes("mv -f")) return { code: 1, stdout: "" };
    if (cmd === "sh" && args[1]?.includes("head -c 4096")) {
      return { code: 0, stdout: `${askIdA}.json\t${JSON.stringify({ askId: askIdA, terminal: "t1", hash: hashA, choice: "allow", at: now })}\n` };
    }
    return { code: 0, stdout: "" };
  };

  const inboxClaimFail = mkInbox();
  inboxClaimFail.consumeScreenAnswers(cx);
  await flush();
  assert.equal(calls(/^hc keys\b/).length, 0, "failed claim must not send any keypress");

  // Case 5: Keypress failure records an alert event for Glance companions.
  resetFake();
  fake.agents = [{ address: "t1", status: "blocked", tab_name: "codex" }];
  fake.exec = (cmd, args) => {
    if (cmd === "hc" && args[0] === "read") return { code: 0, stdout: screenAt2 };
    if (cmd === "hc" && args[0] === "get") return { code: 0, stdout: JSON.stringify({ status_ms: 1000 }) };
    if (cmd === "hc" && args[0] === "keys") return { code: 1, stdout: "", stderr: "terminal closed\n" };
    if (cmd === "sh" && args[1]?.includes("head -c 4096")) {
      return { code: 0, stdout: `${askIdA}.json\t${JSON.stringify({ askId: askIdA, terminal: "t1", hash: hashA, choice: "allow", at: now })}\n` };
    }
    return { code: 0, stdout: "" };
  };

  const inboxPressFail = mkInbox();
  inboxPressFail.consumeScreenAnswers(cx);
  await flush();
  assert.equal(inboxPressFail.glanceScreenEvents.length, 1);
  assert.equal(inboxPressFail.glanceScreenEvents[0].title, "Could not send remote answer");
});

test("GlanceExporter prefers live inbox.prompts and refreshes snapshot heartbeat while a screen-ask is active in background", async () => {
  let now = 1_750_000_000_000;
  const written = [];
  const exp = new GlanceExporter({
    execFn: async () => ({ code: 0, stdout: "" }),
    writeFileFn: async (_p, text) => { written.push(JSON.parse(text)); },
    homeFn: () => "/tmp/fake-home",
    sharedFn: () => null,
    unseenFn: () => true,
    enabledFn: () => true,
    codexApprovalsFn: () => true,
    nowFn: () => now,
  });

  const stalePrompt = boundPrompt("echo old");
  const freshPrompt = boundPrompt("echo fresh");
  const inbox = {
    local: [{ kind: "blocked", agent: { address: "t1" }, repo: "app", prompt: stalePrompt, at: now / 1000 }],
    prompts: new Map([["t1", { prompt: freshPrompt }]]),
    hookAsks: new Map(),
    glanceScreenEvents: [
      { key: "screen-answer:ignored:old", title: "Old", body: "old", at: now - 10_000 },
      { key: "screen-answer:ignored:new", title: "New", body: "new", at: now - 1_000 },
    ],
  };

  assert.equal(exp.publish(inbox, []), true);
  await exp.writeQueue;
  assert.equal(written.length, 1);
  assert.equal(written[0].items[0].body, "echo fresh", "prefers fresher inbox.prompts entry over item.prompt");
  assert.equal(written[0].events[0].key, "screen-answer:ignored:new", "screen events are ordered newest-first");

  // Unchanged within heartbeat window -> skipped.
  now += 10_000;
  assert.equal(exp.publish(inbox, []), false);

  // Past 30s heartbeat while backgrounded with active screen-ask -> refreshes snapshot.at on disk.
  now += 25_000;
  assert.equal(exp.publish(inbox, []), true);
  await exp.writeQueue;
  assert.equal(written.length, 2);
  assert.equal(written[1].at, now);
});

test("Reviews polls screen-ans only while a Codex screen-ask is exported, not for every blocked agent", () => {
  resetFake();
  const inbox = new Inbox();
  inbox.live = inbox.liveSigns([]);
  inbox.commands = [];
  inbox.localAt = inbox.treesAt = Date.now();
  inbox.local = [{ kind: "blocked", agent: { address: "t1" } }];
  inbox.followPrompts = () => {};
  let polls = 0;
  inbox.consumeScreenAnswers = () => { polls++; };
  let active = false;
  inbox.glance = { shouldPollScreenAnswers: () => active };
  inbox.watchLive(fakeCx());
  assert.equal(polls, 0, "a blocked agent without an exported screen-ask spawns no poll");
  active = true;
  inbox.watchLive(fakeCx());
  assert.equal(polls, 1);
});

test("behind other apps, Reviews re-reads waiting screens only while a Codex screen-ask is exported", async () => {
  resetFake();
  fake.window.active = false;
  fake.agents = [{ address: "t1", status: "blocked" }];
  const inbox = new Inbox();
  inbox.local = [{ kind: "blocked", agent: { address: "t1" } }];
  inbox.prompts = new Map();
  inbox.answering = new Map();
  inbox.publish = () => {};
  let active = false;
  inbox.glance = { shouldPollScreenAnswers: () => active };
  inbox.followPrompts(fakeCx());
  await flush();
  assert.equal(calls(/^hc read t1/).length, 0);
  active = true;
  inbox.followPrompts(fakeCx());
  await flush();
  assert.equal(calls(/^hc read t1/).length, 1);
});

const answerLine = (askId, hash, choice, at) => `${askId}.json\t${JSON.stringify({ askId, terminal: "t1", hash, choice, at })}\n`;
const screenInbox = (prompt, at) => {
  const inbox = new Inbox();
  inbox.local = [{ kind: "blocked", agent: { address: "t1", tab_name: "codex" }, repo: "app", prompt, at: at / 1000 }];
  inbox.prompts = new Map([["t1", { since: at / 1000, prompt, free: null }]]);
  inbox.answering = new Map();
  inbox.nextAt = new Map();
  inbox.glanceScreenEvents = [];
  inbox.glance = { publish: () => true, codexApprovals: () => true };
  inbox.publish = () => {};
  inbox.scanLocal = () => {};
  return inbox;
};
const screenExec = ({ screen, answer, statusMs, keys = 0, read = 0 }) => (cmd, args) => {
  if (cmd === "hc" && args[0] === "read") return { code: read, stdout: read ? "" : screen };
  if (cmd === "hc" && args[0] === "get") return { code: 0, stdout: JSON.stringify({ state: "live", status_ms: statusMs, labels: {} }) };
  if (cmd === "hc" && args[0] === "keys") return { code: keys, stdout: "", stderr: keys ? "terminal closed\n" : "" };
  if (cmd === "sh" && args[1]?.includes("head -c 4096")) return { code: 0, stdout: answer };
  return { code: 0, stdout: "" };
};

test("a remote screen answer presses Codex's own shortcut, never arrows relative to a cursor read earlier", async () => {
  const now = Date.now();
  const prompt = boundPrompt("npm test", 1000, { cursor: 2, withPersistent: true });
  const sa = codexScreenAsk("t1", prompt);
  for (const [choice, key] of [["allow", "y"], ["deny", "esc"]]) {
    resetFake();
    fake.agents = [{ address: "t1", status: "blocked", tab_name: "codex" }];
    fake.exec = screenExec({ screen: codexScreen("npm test", { cursor: 2 }), answer: answerLine(sa.id, sa.hash, choice, now), statusMs: 1000 });
    screenInbox(prompt, now).consumeScreenAnswers(fakeCx());
    await flush();
    assert.deepEqual(calls(/^hc keys\b/), [`hc keys t1 ${key}`]);
  }
  const noHint = readPrompt(codexScreen("npm test").replace(" (y)", ""));
  assert.equal(codexApprovalOptions(noHint), null, "an option without its shortcut on screen is not answerable remotely");
});

test("a remote answer is bound to the blocked episode, so the same command asked again gets a new askId and the old answer presses nothing", async () => {
  const now = Date.now();
  const first = codexScreenAsk("t1", boundPrompt("npm test", 1000));
  const again = codexScreenAsk("t1", boundPrompt("npm test", 2000));
  assert.notEqual(first.id, again.id);
  assert.equal(codexScreenAsk("t1", readPrompt(codexScreen("npm test"))), null, "no episode, no remote answer");
  resetFake();
  fake.agents = [{ address: "t1", status: "blocked", tab_name: "codex" }];
  fake.exec = screenExec({ screen: codexScreen("npm test"), answer: answerLine(first.id, first.hash, "allow", now), statusMs: 2000 });
  const inbox = screenInbox(boundPrompt("npm test", 2000), now);
  inbox.consumeScreenAnswers(fakeCx());
  await flush();
  assert.equal(calls(/^hc keys\b/).length, 0);
  assert.match(inbox.glanceScreenEvents[0]?.body ?? "", /Prompt changed on t1/);
  const ans = parseScreenAnswers(answerLine(first.id, first.hash, "allow", now - GLANCE_SCREEN_ASK_TTL_MS - 1000))[0];
  assert.equal(matchScreenAnswer(ans, boundPrompt("npm test", 1000), { now }).reason, "expired", "answers live no longer than the snapshot that offered them");
});

test("when nothing was pressed, the claim is released so the phone can answer again", async () => {
  const now = Date.now();
  const prompt = boundPrompt("npm test", 1000);
  const sa = codexScreenAsk("t1", prompt);
  for (const failure of [{ read: 1 }, { keys: 1 }]) {
    resetFake();
    fake.agents = [{ address: "t1", status: "blocked", tab_name: "codex" }];
    fake.exec = screenExec({ screen: codexScreen("npm test"), answer: answerLine(sa.id, sa.hash, "allow", now), statusMs: 1000, ...failure });
    screenInbox(prompt, now).consumeScreenAnswers(fakeCx());
    await flush();
    const released = fake.execs.filter((l) => l.startsWith("sh ") && l.includes("rm -f") && l.endsWith(`${sa.id}.claimed`));
    assert.equal(released.length, 1, JSON.stringify(failure));
  }
});

test("a Codex command spread over several screen lines is shown read-only", () => {
  const prompt = Object.assign(readPrompt(codexScreen("echo done").replace("  $ echo done", "  $ echo done\n  rm -rf ~/proj")), { blockedAt: 1000 });
  assert.deepEqual(prompt.ask.body, ["echo done", "rm -rf ~/proj"]);
  const doc = buildGlanceSnapshot({ now: Date.now(), codexApprovals: true, screenAsks: [codexScreenAsk("t1", prompt)] });
  const item = doc.items.find((i) => i.type === "screen-ask");
  assert.ok(item);
  assert.equal(item.answer, undefined);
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

test("with Codex approvals off (the default), Glance carries no Codex command, screen text or approval action", async () => {
  assert.equal(glanceCodexApprovals(), false, "off unless config.js turns it on");
  const now = 1_750_000_000_000;
  const prompt = boundPrompt("cat ~/.ssh/SECRET_TOKEN_42");
  const local = [{ kind: "blocked", agent: { address: "t1" }, repo: "app", prompt, at: now / 1000 }];
  const entries = [{ id: "in-t1", turn: "me" }];
  const written = [];
  const exporter = new GlanceExporter({
    execFn: async () => ({ code: 0 }), writeFileFn: async (_p, body) => { written.push(body); }, homeFn: () => "/home/test",
    sharedFn: () => null, unseenFn: () => true, enabledFn: () => true, nowFn: () => now,
  });
  const screenEvents = [{ key: "screen-answer:ignored:t1.0123456789abcdef01234567", title: "Ignored", body: "t1 SECRET_TOKEN_42", at: now }];
  assert.equal(exporter.publish({ local, prompts: new Map([["t1", { prompt }]]), workflowTasks: [], glanceScreenEvents: screenEvents }, entries), true);
  await exporter.writeQueue;
  const body = written.at(-1);
  assert.doesNotMatch(body, /SECRET_TOKEN_42|\.ssh|screen-ask|screen-answer|codexApprovals/);
  assert.equal(exporter.shouldPollScreenAnswers(now), false, "nothing to answer, so screen-ans is never read");

  // Byte for byte what Glance wrote before Codex approvals existed: the local card with the question only.
  const doc = JSON.parse(body);
  const main = buildGlanceSnapshot({ now, windowVisible: false, entries: [{ id: "in-t1", turn: "me", title: "app", reason: prompt.question, at: now / 1000 }] });
  assert.deepEqual(doc.items, main.items);
  assert.deepEqual(doc.events, main.events);
  assert.equal(doc.v, main.v);

  // The pure builder fails closed too: screen asks and events handed to it are dropped unless it is told the flag is on.
  const sa = codexScreenAsk("t1", prompt, { repo: "app", at: now / 1000 });
  const off = buildGlanceSnapshot({ now, screenAsks: [sa], screenEvents });
  assert.deepEqual(off, buildGlanceSnapshot({ now }));
  const on = buildGlanceSnapshot({ now, codexApprovals: true, screenAsks: [sa] });
  assert.equal(on.codexApprovals, true);
  assert.equal(on.items[0].answer?.type, "screen-answer");
});

test("with Codex approvals off, Reviews never reads screen-ans or presses a key, even for a valid answer file", async () => {
  resetFake();
  const now = Date.now();
  const prompt = boundPrompt("npm test");
  const sa = codexScreenAsk("t1", prompt);
  fake.agents = [{ address: "t1", status: "blocked", tab_name: "codex" }];
  fake.exec = screenExec({ screen: codexScreen("npm test"), answer: answerLine(sa.id, sa.hash, "allow", now), statusMs: 1000 });
  const inbox = screenInbox(prompt, now);
  inbox.glance = { publish: () => true, codexApprovals: () => false };
  inbox.consumeScreenAnswers(fakeCx());
  await flush();
  assert.deepEqual(calls(/^hc keys\b/), []);
  assert.deepEqual(calls(/screen-ans/), []);
});

test("behind other apps, a listed Claude ask keeps the snapshot fresh, so the server never takes it for stale", async () => {
  let now = 1_750_000_000_000;
  const written = [];
  const exporter = new GlanceExporter({
    execFn: async () => ({ code: 0 }), writeFileFn: async (_p, body) => { written.push(JSON.parse(body)); }, homeFn: () => "/home/test",
    sharedFn: () => null, unseenFn: () => true, enabledFn: () => true, nowFn: () => now,
  });
  const ask = { id: "t1.1750000000.42", terminal: "t1", provider: "claude", pid: 42, tool: "Bash", input: { command: "npm test" }, at: now / 1000, expiresAt: now / 1000 + 590 };
  const inbox = { local: [{ kind: "blocked", agent: { address: "t1" } }], hookAsks: new Map([["t1", ask]]), workflowTasks: [] };
  assert.equal(exporter.publish(inbox, []), true);
  await exporter.writeQueue;
  now += GLANCE_ASK_HEARTBEAT_MS;
  assert.equal(exporter.publish(inbox, []), true);
  await exporter.writeQueue;
  assert.equal(written.at(-1).at, now);
  assert.ok(GLANCE_ASK_HEARTBEAT_MS * 2 <= GLANCE_ASK_STALE_MS, "a missed beat is not yet stale");
});

test("tightestUsage ranks blocked accounts ahead of non-blocked 100% accounts for both normalized and raw payloads", () => {
  const resets = 1_750_005_000;
  // Normalized: blocked Codex at 20% beats non-blocked personal at 100%, preserving real window/used/left.
  assert.deepEqual(tightestUsage({
    personal: { h5: { pct: 100, resets } },
    codex: { h5: { pct: 20, resets }, blocked: { kind: "workspace", reason: "workspace out of credits" } },
  }), {
    account: "codex",
    window: "5h",
    used: 20,
    left: 80,
    resetsAt: resets * 1000,
    blocked: "workspace out of credits",
  });

  // Windowless blocked payload emits null window/used/left with blocked reason.
  assert.deepEqual(tightestUsage({
    personal: { h5: { pct: 95, resets } },
    codex: { h5: null, d7: null, blocked: { kind: "spend", reason: "spending limit reached" } },
  }), {
    account: "codex",
    window: null,
    used: null,
    left: null,
    blocked: "spending limit reached",
  });

  // Raw { rate_limits } payload works identically.
  assert.deepEqual(tightestUsage({
    personal: { rate_limits: { five_hour: { used_percentage: 100, resets_at: resets } } },
    codex: { rate_limits: { five_hour: { used_percentage: 20, resets_at: resets }, blocked: { kind: "usage", reason: "usage not allowed" } } },
  }), {
    account: "codex",
    window: "5h",
    used: 20,
    left: 80,
    resetsAt: resets * 1000,
    blocked: "usage not allowed",
  });
});
