// Claude's weekly limit for Fable alone: learned from a stop that names it, used in routing, gone at the reset or when Fable answers.
import "./fake/register.mjs";
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { URL } from "node:url";
import { fake, resetFake } from "./fake/herdr.mjs";

const { FABLE_LIMITS, FABLE_LIMIT_TEXT, fableLimit, transcriptTurn } = await import("../lib/quota-routing.js");
const { REVIEWER_SESSION_LABEL } = await import("../lib/agent-wait.js");
const { readHooklessTurn } = await import("../runtime/coordinator-quota.mjs");
const { agentModel, clearFableLimit, watchFableLimit } = await import("../fable-limit.js");
const { pickAccount, withRoom } = await import("../accounts.js");
const { AGENT_CONTEXT } = await import("../usage-scan.js");

const now = Math.floor(Date.now() / 1000), at = now - 10, DAY = 86400;
const quota = (pct, resets = now + 2 * DAY) => ({ updated: now, h5: { pct, resets: now + 3600 }, d7: { pct, resets } });
const term = (address, labels = {}, over = {}) => ({ address, state: "live", agent: "claude", labels: { "agent.account": "personal", ...labels }, ...over });
const stopped = (fable = at, over = {}) => term("t1", { "agent.stop": "rate_limit", "agent.fable": String(fable) }, over);
const watch = (terms, personal = quota(40)) => watchFableLimit(terms, { personal }, now);
const answers = (address, model, when) => { fake.stored[AGENT_CONTEXT] = { [address]: { model, at: when } }; };
const mark = () => fake.stored[FABLE_LIMITS]?.personal ?? null;

beforeEach(resetFake);

test("a Fable session stopped at 40% sends Fable to another account, and other models stay", () => {
  const quotas = { personal: quota(40), work: quota(45) };
  watch([stopped()]);
  assert.deepEqual(mark(), { at, resets: now + 2 * DAY, terminal: "t1" });
  const pick = pickAccount("me/app", quotas, { model: "claude-fable-5-1[1m]" });
  assert.equal(pick.key, "work");
  assert.match(pick.note, /Fable limit reached — using/);
  for (const model of ["opus", "", undefined]) assert.equal(pickAccount("me/app", quotas, { model }).key, "personal");
  assert.equal(withRoom("work", { ...quotas, work: quota(100) }, { model: "fable" }).key, "work", "an account out of Fable is no alternate");
});

test("a stop that does not name Fable's limit marks nothing, whatever ran", () => {
  watch([term("t1", { "agent.stop": "rate_limit", "agent.fable": "", "agent.model": "claude-fable-5-1" })]);
  assert.equal(mark(), null);
});

test("without a reading the mark lasts a week, and takes the account's reset once one arrives", () => {
  watchFableLimit([stopped()], {}, now);
  assert.equal(mark().resets, at + 7 * DAY);
  watch([stopped()]);
  assert.equal(mark().resets, now + 2 * DAY);
  watch([stopped()], quota(41, now + 2 * DAY + 1));
  assert.equal(mark().resets, now + 2 * DAY, "a reading that drifts a second writes nothing");
});

test("the mark ends at the reset or with a new week", () => {
  watch([stopped()]);
  assert.equal(fableLimit(fake.stored[FABLE_LIMITS], "personal", "fable", now + 2 * DAY + 1), null);
  watch([stopped()], quota(3, now + 7 * DAY));
  assert.equal(mark(), null);
});

test("Fable answering again clears the mark: at once in the terminal that stopped, after a minute in another", () => {
  const both = [stopped(), term("t2")];
  watch(both);
  for (const [address, model, when] of [["t1", "claude-fable-5-1", at + 1], ["t1", "opus", at + 45], ["t2", "claude-fable-5-1", at + 45]]) {
    answers(address, model, when);
    watch(both);
    assert.ok(mark(), `${address} ${model} ${when - at}s`);
  }
  answers("t1", "claude-fable-5-1", at + 45);
  watch(both);
  assert.equal(mark(), null);

  watch([stopped(at + 1), term("t2")]);
  answers("t2", "claude-fable-5-1", at + 90);
  watch([stopped(at + 1), term("t2")]);
  assert.equal(mark(), null);
});

test("a cleared mark does not come back from the same stop, even after its terminal drops off; a new stop marks again", () => {
  watch([stopped()]);
  clearFableLimit("personal");
  for (const terms of [[stopped()], [stopped(at, { state: "restoring" })], [stopped()], [], [stopped()]]) watch(terms);
  assert.equal(mark(), null);
  watch([stopped(at + 5)]);
  assert.ok(mark());
});

test("an agent stopped on Fable's limit runs Fable; any other runs its last message's model, else its hook's", () => {
  assert.equal(agentModel({ "agent.stop": "rate_limit", "agent.fable": "1", "agent.model": "opus" }, null), "fable");
  assert.equal(agentModel({ "agent.stop": "", "agent.fable": "1", "agent.model": "fable" }, { model: "opus" }), "opus");
  assert.equal(agentModel({ "agent.stop": "rate_limit", "agent.model": "fable" }, null), "fable");
  assert.equal(agentModel(undefined, null), null);
});

test("transcriptTurn parses synthetic Fable rate-limit entries, matches FABLE_JQ parity, and rejects spoofs", () => {
  const hookSrc = fs.readFileSync(new URL("../hooks/relevo-labels.sh", import.meta.url), "utf8");
  const jqMatch = /^FABLE_JQ='\.last_assistant_message \| \(type == "string" and test\("(.+)"; "i"\)\)'$/m.exec(hookSrc);
  assert.ok(jqMatch, "FABLE_JQ present in relevo-labels.sh");
  const jqRegex = jqMatch[1].replaceAll("\\\\", "\\");
  assert.equal(FABLE_LIMIT_TEXT.source.replaceAll("(?:", "("), jqRegex, "FABLE_LIMIT_TEXT matches FABLE_JQ");

  const ts = "2026-01-02T12:00:00Z", tsSec = Math.floor(Date.parse(ts) / 1000);
  const line = (obj) => JSON.stringify({ timestamp: ts, ...obj });
  const apiErr = (text, error = "rate_limit", model = "<synthetic>") =>
    line({ type: "assistant", isApiErrorMessage: true, error, message: { model, content: [{ type: "text", text }] } });

  const jqExpr = jqMatch[0].slice("FABLE_JQ='".length, -1);
  for (const msg of [
    "Fable limit reached · continuing on Fable 5.1 uses usage credits, and the prompt to confirm went unanswered",
    "Fable 5 limit reached",
    "You've hit your Fable limit · resets Mon 12:00am",
    "API Error: 429 You've hit your Fable 5.1 weekly limit",
  ]) {
    assert.deepEqual(transcriptTurn(apiErr(msg)), { kind: "fable_limit", at: tsSec, text: msg }, msg);
    const jqHit = execFileSync("jq", ["-e", jqExpr], { input: JSON.stringify({ last_assistant_message: msg }), encoding: "utf8" });
    assert.equal(jqHit.trim(), "true");
  }

  // Synthetic Fable error with missing error field still counts when model is <synthetic>
  assert.deepEqual(transcriptTurn(apiErr("Fable limit reached", undefined, "<synthetic>")), { kind: "fable_limit", at: tsSec, text: "Fable limit reached" });

  // Non-Fable rate limits return rate_limit (never fable_limit)
  for (const msg of [
    "You've hit your session limit · resets 3:45pm",
    "You've hit your weekly limit · resets Mon 12:00am",
    "You've hit your Opus limit · resets 3:45pm",
    "API Error: Usage credits required for 1M context",
    "Fable is experiencing high load, please use /model to switch to Sonnet",
  ]) {
    assert.deepEqual(transcriptTurn(apiErr(msg)), { kind: "rate_limit", at: tsSec, text: msg }, msg);
  }

  // Spoof resistance: user prompt/diff, real assistant reply, or non-rate-limit API error
  assert.deepEqual(transcriptTurn(line({ type: "user", message: { content: "Fable limit reached" } })), { kind: "user", at: tsSec });
  assert.deepEqual(
    transcriptTurn(line({ type: "assistant", message: { model: "claude-fable-5-1", content: [{ type: "text", text: "Fable limit reached" }] } })),
    { kind: "answer", at: tsSec, model: "claude-fable-5-1" },
  );
  assert.deepEqual(transcriptTurn(apiErr("Fable limit reached", "server_error")), { kind: "error", at: tsSec, error: "server_error" });
  assert.deepEqual(transcriptTurn(apiErr("Fable limit reached", "billing_error")), { kind: "error", at: tsSec, error: "billing_error" });

  // Newer user prompt after an old Fable error returns user; sidechains & meta user entries are ignored
  const afterPrompt = [
    apiErr("Fable limit reached"),
    line({ type: "user", isMeta: true, message: { content: "meta" } }),
    line({ type: "assistant", isSidechain: true, message: { model: "claude-fable-5-1", content: [{ type: "text", text: "side" }] } }),
  ].join("\n");
  assert.equal(transcriptTurn(afterPrompt).kind, "fable_limit");
  assert.deepEqual(transcriptTurn(`${apiErr("Fable limit reached")}\n${line({ type: "user", timestamp: "2026-01-02T12:01:00Z" })}`), { kind: "user", at: tsSec + 60 });

  // Survives truncated first line after bounded tail read; returns null on empty/unparseable text
  assert.equal(transcriptTurn(`{"broken":\n${apiErr("Fable limit reached")}\n`).kind, "fable_limit");
  assert.equal(transcriptTurn(""), null);
  assert.equal(transcriptTurn("{not json\n"), null);
});

test("readHooklessTurn feeds watchFableLimit with deterministic timestamps that honor Clear and clear when Fable answers", (t) => {
  const userHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-fable-hl-")));
  t.after(() => fs.rmSync(userHome, { recursive: true, force: true }));
  const sid = "11111111-2222-4333-8444-555555555555";
  const file = path.join(userHome, ".claude", "projects", "-w-app", `${sid}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const stopIso = new Date(at * 1000).toISOString();
  fs.writeFileSync(file, `${JSON.stringify({
    type: "assistant", isApiErrorMessage: true, error: "rate_limit", timestamp: stopIso,
    message: { model: "<synthetic>", content: [{ type: "text", text: "Fable limit reached · resets Mon 12:00am" }] },
  })}\n`);

  const actor = {
    state: "live", status: { app: "claude", state: "done" },
    labels: { "agent.account": "personal", [REVIEWER_SESSION_LABEL]: sid, "agent.model": "fable" },
  };
  const attempt = { role: "reviewer", at: new Date((at - 20) * 1000).toISOString() };
  const accounts = [{ key: "personal", claudeDir: ".claude" }];

  const probed = readHooklessTurn({ actor, attempt, userHome, accounts });
  assert.equal(probed.labelUpdates["agent.stop"], "rate_limit");
  assert.equal(probed.labelUpdates["agent.fable"], String(at));
  assert.equal(probed.labelUpdates["agent.transcript"], file);

  const reviewerTerm = term("r1", probed.labels);
  watch([reviewerTerm]);
  assert.deepEqual(mark(), { at, resets: now + 2 * DAY, terminal: "r1" });

  // Clicking Clear stays cleared across subsequent ticks because agent.fable uses deterministic timestamp.
  clearFableLimit("personal");
  const probedAgain = readHooklessTurn({ actor: { ...actor, labels: probed.labels }, attempt, userHome, accounts });
  assert.deepEqual(probedAgain.labelUpdates, {});
  watch([term("r1", probedAgain.labels)]);
  assert.equal(mark(), null);

  // Re-mark on a later stop, then clear when Fable answers in the reviewer terminal.
  const laterAt = at + 30;
  fs.appendFileSync(file, `${JSON.stringify({
    type: "assistant", isApiErrorMessage: true, error: "rate_limit", timestamp: new Date(laterAt * 1000).toISOString(),
    message: { model: "<synthetic>", content: [{ type: "text", text: "Fable limit reached" }] },
  })}\n`);
  const probedLater = readHooklessTurn({ actor: { ...actor, labels: probed.labels }, attempt, userHome, accounts });
  watch([term("r1", probedLater.labels)]);
  assert.equal(mark()?.at, laterAt);
  answers("r1", "claude-fable-5-1", laterAt + 5);
  watch([term("r1", probedLater.labels)]);
  assert.equal(mark(), null);
});

test("readHooklessTurn rejects symlinked projectsDir and evicts cache on parent-dir symlink swap", (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-fable-sym-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const sid = "33333333-4444-4555-8666-777777777777";
  const outside = path.join(base, "outside");
  fs.mkdirSync(outside, { recursive: true });
  const fableLine = `${JSON.stringify({
    type: "assistant", isApiErrorMessage: true, error: "rate_limit", timestamp: new Date(at * 1000).toISOString(),
    message: { model: "<synthetic>", content: [{ type: "text", text: "Fable limit reached" }] },
  })}\n`;
  fs.writeFileSync(path.join(outside, `${sid}.jsonl`), fableLine);

  const actor = { state: "live", status: { app: "claude", state: "done" }, labels: { "agent.account": "personal", [REVIEWER_SESSION_LABEL]: sid } };
  const attempt = { role: "reviewer", at: new Date((at - 20) * 1000).toISOString() };
  const accounts = [{ key: "personal", claudeDir: ".claude" }];

  // (a) projectsDir itself is a symlink -> refused.
  const symHome = path.join(base, "sym-home");
  fs.mkdirSync(path.join(symHome, ".claude"), { recursive: true });
  fs.mkdirSync(path.join(outside, "proj"), { recursive: true });
  fs.writeFileSync(path.join(outside, "proj", `${sid}.jsonl`), fableLine);
  fs.symlinkSync(outside, path.join(symHome, ".claude", "projects"));
  assert.equal(readHooklessTurn({ actor, attempt, userHome: symHome, accounts }), null);

  // (b) Cache hit after tick 1 when <projects>/<entry> is swapped to a symlink outside projectsDir -> evicted and returns null.
  const userHome = path.join(base, "real-home");
  const slugDir = path.join(userHome, ".claude", "projects", "-w-app");
  fs.mkdirSync(slugDir, { recursive: true });
  fs.writeFileSync(path.join(slugDir, `${sid}.jsonl`), fableLine);
  const cache = new Map();
  const first = readHooklessTurn({ actor, attempt, userHome, accounts, cache });
  assert.equal(first?.labelUpdates["agent.fable"], String(at));
  assert.equal(cache.size, 1);

  fs.rmSync(slugDir, { recursive: true, force: true });
  fs.symlinkSync(outside, slugDir);
  const swapped = readHooklessTurn({ actor: { ...actor, labels: first.labels }, attempt, userHome, accounts, cache });
  assert.equal(swapped, null);
  assert.equal(cache.size, 0, "cache evicted on symlink swap");
});

test("readHooklessTurn keeps original agent.fable when turn.at is null and trailing non-turn writes bump mtime", (t) => {
  const userHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-fable-mtime-")));
  t.after(() => fs.rmSync(userHome, { recursive: true, force: true }));
  const sid = "44444444-5555-4666-8777-888888888888";
  const file = path.join(userHome, ".claude", "projects", "-w-app", `${sid}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Fable rate_limit record with NO timestamp -> falls back to mtimeSec on initial detection.
  fs.writeFileSync(file, `${JSON.stringify({
    type: "assistant", isApiErrorMessage: true, error: "rate_limit",
    message: { model: "<synthetic>", content: [{ type: "text", text: "Fable limit reached" }] },
  })}\n`);
  fs.utimesSync(file, at, at);

  const actor = { state: "live", status: { app: "claude", state: "done" }, labels: { "agent.account": "personal", [REVIEWER_SESSION_LABEL]: sid } };
  const attempt = { role: "reviewer", at: new Date((at - 20) * 1000).toISOString() };
  const accounts = [{ key: "personal", claudeDir: ".claude" }];

  const first = readHooklessTurn({ actor, attempt, userHome, accounts });
  assert.equal(first.labelUpdates["agent.fable"], String(at));
  watch([term("r1", first.labels)]);
  assert.equal(mark()?.at, at);
  clearFableLimit("personal");

  // Trailing non-turn record bumps file mtime without adding a new stop.
  fs.appendFileSync(file, `${JSON.stringify({ type: "system", subtype: "progress" })}\n`);
  fs.utimesSync(file, at + 45, at + 45);
  const second = readHooklessTurn({ actor: { ...actor, labels: first.labels }, attempt, userHome, accounts });
  assert.deepEqual(second.labelUpdates, {}, "does not drift agent.fable to newer mtime");
  assert.equal(second.labels["agent.fable"], String(at));
  watch([term("r1", second.labels)]);
  assert.equal(mark(), null, "Clear remains honored after mtime bump");

  // Missing/unparseable attempt.at with empty agent.fable (fableAt === 0) must still use mtimeSec, never "0".
  const missingAt = readHooklessTurn({
    actor: { ...actor, labels: { ...actor.labels, "agent.stop": "rate_limit", "agent.fable": "" } },
    attempt: { role: "reviewer" },
    userHome,
    accounts,
  });
  assert.equal(missingAt.labelUpdates["agent.fable"], String(at + 45));
});
