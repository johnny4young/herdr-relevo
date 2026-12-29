// Claude's weekly limit for Fable alone: learned from a stop, used in routing, gone at the reset or when Fable answers.
import "./fake/register.mjs";
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake } from "./fake/herdr.mjs";

const { FABLE_LIMITS, fableLimit } = await import("../lib/quota-routing.js");
const { agentModel, clearFableLimit, watchFableLimit } = await import("../fable-limit.js");
const { pickAccount, withRoom } = await import("../accounts.js");
const { AGENT_CONTEXT } = await import("../usage-scan.js");

const now = Math.floor(Date.now() / 1000), at = now - 10, DAY = 86400;
const quota = (h5, d7 = h5, over = {}) => ({ updated: now - 300, h5: { pct: h5, resets: now + 3600 }, d7: { pct: d7, resets: now + 2 * DAY }, ...over });
const stopped = (labels = {}, address = "t1") => ({ address, state: "live", agent: "claude",
  labels: { "agent.account": "personal", "agent.stop": "rate_limit", "agent.stop-at": String(at), "agent.limit": "unknown", "agent.model": "claude-fable-5-1", ...labels } });
const watch = (terms, quotas = { personal: quota(40) }, when = now) => watchFableLimit(terms, quotas, when);
const mark = () => fake.stored[FABLE_LIMITS]?.personal ?? null;

beforeEach(resetFake);

test("a Fable session stopped at 40% sends Fable to another account, and other models stay", () => {
  const quotas = { personal: quota(40), work: quota(45) };
  watch([stopped()], quotas);
  assert.deepEqual(mark(), { at, resets: now + 2 * DAY, inferred: true });
  const pick = pickAccount("me/app", quotas, { model: "claude-fable-5-1[1m]" });
  assert.equal(pick.key, "work");
  assert.match(pick.note, /Fable limit reached — using/);
  for (const model of ["opus", "", undefined]) assert.equal(pickAccount("me/app", quotas, { model }).key, "personal");
  assert.equal(withRoom("work", { ...quotas, work: quota(100) }, { model: "fable" }).key, "work", "an account out of Fable is no alternate");
});

test("only a stop on Fable's own limit marks the account", () => {
  const cases = [
    ["another model", { "agent.model": "opus" }],
    ["no known model", { "agent.model": "" }],
    ["a limit all models share, or a passing one", { "agent.limit": "other" }],
    ["another error", { "agent.stop": "server_error" }],
    ["an old stop with no limit named", { "agent.stop-at": String(now - 600) }],
    ["the week is full", {}, quota(40, 100)],
    ["the five hours are nearly full", {}, quota(95, 40)],
    ["no reading", {}, null],
  ];
  for (const [name, labels, q = quota(40)] of cases) {
    resetFake();
    watch([stopped(labels)], { personal: q });
    assert.equal(mark(), null, name);
  }
  watch([stopped({ "agent.limit": "fable", "agent.stop-at": String(now - 600) })], {});
  assert.deepEqual(mark(), { at: now - 600, resets: now - 600 + 7 * DAY, inferred: false }, "a message that names Fable needs no reading");
});

test("the mark ends at the reset, with a new week, or when Fable answers again", () => {
  const seen = [stopped()];
  watch(seen);
  watch(seen, { personal: quota(41, 41, { d7: { pct: 41, resets: now + 2 * DAY + 1 } }) });
  assert.equal(mark().resets, now + 2 * DAY, "a reading that drifts a second writes nothing");
  assert.equal(fableLimit(fake.stored[FABLE_LIMITS], "personal", "fable", now + 2 * DAY + 1), null, "routing does not wait for the watcher");
  watch(seen, { personal: quota(3, 3, { d7: { pct: 3, resets: now + 7 * DAY } }) });
  assert.equal(mark(), null, "a week that began after the stop");

  resetFake();
  watch(seen);
  const other = { address: "t2", state: "live", agent: "claude", labels: { "agent.account": "personal" } };
  const answers = (model, when) => { fake.stored[AGENT_CONTEXT] = { t2: { model, at: when } }; watch([...seen, other]); };
  answers("claude-opus-4-8", at + 90);
  answers("claude-fable-5-1", at + 5);
  assert.ok(mark(), "neither Opus nor a turn that was already running");
  answers("claude-fable-5-1", at + 90);
  assert.equal(mark(), null);
});

test("a late reading at 100% takes back a deduced mark, not one Claude named", () => {
  const late = { personal: quota(100, 40, { updated: at + 20 }) };
  watch([stopped()]);
  watch([stopped()], late);
  assert.equal(mark(), null);
  watch([stopped({ "agent.limit": "fable", "agent.stop-at": String(at + 1) })]);
  watch([stopped({ "agent.limit": "fable", "agent.stop-at": String(at + 1) })], late);
  assert.ok(mark());
});

test("a cleared mark does not come back from the same stop, only from a new one", () => {
  watch([stopped()]);
  clearFableLimit("personal");
  watch([stopped()]);
  assert.equal(mark(), null);
  watch([stopped({ "agent.stop-at": String(at + 5) })]);
  assert.ok(mark());
});

test("a stopped agent's model comes from its hook, a running one's from its last message", () => {
  const labels = { "agent.model": "fable" }, context = { model: "opus" };
  assert.equal(agentModel({ ...labels, "agent.stop": "rate_limit" }, context), "fable");
  assert.equal(agentModel(labels, context), "opus");
  assert.equal(agentModel(labels, null), "fable");
  assert.equal(agentModel({}, null), null);
});
