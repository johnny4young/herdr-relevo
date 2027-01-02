import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake } from "./fake/herdr.mjs";
import { marginOf, mostMargin } from "../lib/margin.js";
import { shellScript } from "../lib/session-env.js";

const { Sidebar } = await import("../sidebar.js");
const { ACCOUNTS } = await import("../accounts.js");
const q = (h5, d7) => ({ updated: Date.now() / 1000, h5: h5 == null ? null : { pct: h5 }, d7: d7 == null ? null : { pct: d7 } });

test("marginOf: the fuller window decides; no data is unknown", () => {
  assert.equal(marginOf(q(20, 70)), 30);
  assert.equal(marginOf(q(90, 10)), 10);
  assert.equal(marginOf(q(null, 40)), 60);
  assert.equal(marginOf(null), null);
});

test("mostMargin: most room wins, ties keep the preference order, unknown ranks last", () => {
  assert.equal(mostMargin(["a", "b", "c"], { a: q(80, 20), b: q(10, 30), c: q(5, 60) }).key, "b");
  assert.equal(mostMargin(["a", "b"], { a: q(10, 10), b: q(10, 10) }).key, "a");
  assert.equal(mostMargin(["a", "b"], { b: q(95, 95) }).key, "b");
  assert.deepEqual(mostMargin(["a", "b"], {}), { key: "a", i: 0, margin: null });
});

beforeEach(() => resetFake());

test("the shortcut starts the account with most room in the focused folder, and says which", () => {
  const [first, second] = ACCOUNTS;
  fake.focused = { pane: "p1" };
  fake.panes = [{ pane: "p1", cwd: "/r/app" }];
  const bar = new Sidebar();
  bar.quota = { [first.key]: q(90, 40), [second.key]: q(20, 50) };
  bar.launch("best");
  const [name, args] = fake.runs.at(-1);
  assert.equal(name, "tab.new");
  assert.equal(args.folder, "/r/app");
  assert.equal(shellScript(args.argv), second.launcher);
  assert.equal(fake.notices.at(-1).title, `Starting ${second.label}`);
  assert.equal(fake.notices.at(-1).body, "Most room left · 5h 20% · 7d 50%");
});

test("the shortcut prefers an account whose windows ended over a full or nearly full one, not over one with room", () => {
  const [first, second] = ACCOUNTS, bar = new Sidebar(), ended = q(null, null);
  bar.quota = { [first.key]: q(100, 40), [second.key]: ended };
  assert.equal(bar.best(null), second.key);
  bar.quota = { [first.key]: q(93, 40), [second.key]: ended };
  assert.equal(bar.best(null), second.key);
  bar.quota = { [first.key]: ended, [second.key]: q(60, 40) };
  assert.equal(bar.best(null), second.key);
  bar.quota = { [first.key]: q(98, 40), [second.key]: q(92, 40) };
  assert.equal(bar.best(null), second.key, "with none left, the least full");
});

test("an account whose models draw on separate quotas shows a row per group, the chip only on the first", async () => {
  const { find, text } = await import("./fake/ui.mjs");
  const { theme } = await import("./fake/herdr.mjs");
  const [first] = ACCOUNTS;
  const bar = new Sidebar();
  bar.loaded = true;
  const updated = Math.floor(Date.now() / 1000), wrap = (rows) => ({ items: rows });
  const groups = [{ name: "Gemini Models", label: "Gemini", ...q(30, 91) }, { name: "Claude and GPT models", label: "Claude/GPT", ...q(40, 20) }];
  const split = wrap(bar.rows(theme(), first, { updated, ...q(40, 20), groups }, 80));
  assert.equal(split.items.length, 2);
  assert.match(text(find(split, `account-${first.key}-0`)), new RegExp(`^${first.letter} Gemini 5h`));
  assert.match(text(find(split, `account-${first.key}-1`)), /^Claude\/GPT 5h/);
  assert.ok(find(split, `meter-7d-${first.key}-0`) && find(split, `meter-7d-${first.key}-1`));
  assert.equal(wrap(bar.rows(theme(), first, { updated, ...q(10, 10) }, 80)).items.length, 1);
});

test("the best account is never a blocked one while another has room or no reading", () => {
  const [first, second] = ACCOUNTS;
  const blockedLow = { ...q(20, 10), blocked: { reason: "workspace out of credits" } };
  assert.equal(marginOf(blockedLow), 0);
  fake.focused = { pane: "p1" };
  fake.panes = [{ pane: "p1", cwd: "/r/app" }];
  const bar = new Sidebar();
  // Room, no reading, ended windows, and nearly full.
  for (const other of [q(50, 50), null, { h5: null, d7: null }, q(96, 10)]) {
    bar.quota = { [first.key]: blockedLow, [second.key]: other };
    assert.equal(bar.best("/r/app"), second.key);
  }
});
