// Agents that end a turn with a question in prose: whose turn it is, what ⌘J visits and what the card says.
import "./fake/register.mjs";
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake } from "./fake/herdr.mjs";

const { asksInProse, questionOf, waitsForYou } = await import("../lib/agent-ask.js");
const { nextWaiting } = await import("../commands.js");

beforeEach(resetFake);
const ASK = { "agent.ask": "question" };

test("asksInProse: only a resting agent asks, and addressed ones are left out of the round", () => {
  assert.deepEqual(["idle", "done", "working", "blocked"].map((status) => asksInProse({ status }, ASK)), [true, true, false, false]);
  assert.equal(asksInProse({ status: "done" }, undefined), false);
  assert.equal(waitsForYou({ status: "blocked" }, undefined), true);
  assert.equal(waitsForYou({ status: "done" }, { ...ASK, "relevo.addressed": "3" }), false);
});

test("questionOf: the question out of its line, whole when it can't be told apart", () => {
  assert.equal(questionOf("Hice el commit en main. ¿Lo subo?"), "¿Lo subo?");
  assert.equal(questionOf("Todo pasó en v1.2.3 y main.js. ¿Mergeo el #12?"), "¿Mergeo el #12?");
  assert.equal(questionOf("Should I merge #518 and #520? You only authorized #519."), "Should I merge #518 and #520?");
  assert.equal(questionOf("Which one first, or none?"), "Which one first, or none?");
  assert.equal(questionOf(null), "");
});

test("the next-waiting shortcut also goes to an agent that ended with a question, in list order", () => {
  const agent = (address, status, focused = false) => ({ address, status, focused });
  fake.agents = [agent("t1", "idle", true), agent("t2", "done"), agent("t3", "idle"), agent("t4", "blocked"), agent("t5", "working")];
  fake.terminals = [{ address: "t2", labels: {} }, { address: "t3", labels: ASK }, { address: "t5", labels: ASK }];
  const visited = [];
  for (let i = 0; i < 3; i++) {
    nextWaiting();
    const to = fake.runs.at(-1)[1].terminal;
    visited.push(to);
    fake.agents = fake.agents.map((a) => ({ ...a, focused: a.address === to }));
  }
  assert.deepEqual(visited, ["t3", "t4", "t3"]);
});
