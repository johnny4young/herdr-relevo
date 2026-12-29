// Claude's weekly limit for Fable alone: learned from a stop that names it, used in routing, gone at the reset or when Fable answers.
import "./fake/register.mjs";
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake } from "./fake/herdr.mjs";

const { FABLE_LIMITS, fableLimit } = await import("../lib/quota-routing.js");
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
