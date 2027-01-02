// Turn receipts, with the shell's extraction run for real on a fixture session and its subagents.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { setTimeout } from "node:timers";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fake, resetFake } from "./fake/herdr.mjs";
import { flush } from "./fake/ui.mjs";
import { heavy, keepReceipts, receiptOf, turnRanges } from "../lib/turns.js";

const { TURNS, TurnWatch } = await import("../turns.js");

const line = (n, write, output = 10, ago = 0) => `${JSON.stringify({
  message: { model: "claude-x", id: `msg_${String(n).padStart(14, "0")}`, content: [], usage: {
    input_tokens: 0, cache_creation_input_tokens: write, cache_read_input_tokens: 0, output_tokens: output,
    cache_creation: { ephemeral_1h_input_tokens: write, ephemeral_5m_input_tokens: 0 } } },
  requestId: `req_${n}`, type: "assistant", timestamp: new Date(Date.now() + ago * 1000).toISOString(), entrypoint: "cli", cwd: "/w/app", sessionId: "s1",
})}\n`;

let dir;
beforeEach(() => {
  resetFake();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = mkdtempSync(join(tmpdir(), "relevo-turns-"));
  fake.exec = (cmd, args) => {
    try {
      return { code: 0, stdout: execFileSync(cmd, args).toString() };
    } catch (e) {
      return { code: e.status ?? 1, stdout: e.stdout?.toString() ?? "" };
    }
  };
});

const settle = async () => {
  for (let i = 0; i < 20; i++) {
    await flush();
    await new Promise((r) => setTimeout(r, 10));
  }
};

test("ranges run from each file's size at the start, new files from 0", () => {
  const before = new Map([["/a.jsonl", 100], ["/a/subagents/x.jsonl", 50]]);
  const now = new Map([["/a.jsonl", 300], ["/a/subagents/x.jsonl", 50], ["/a/subagents/y.jsonl", 80]]);
  assert.deepEqual(turnRanges(before, now).map((r) => [r.path, r.from, r.size]), [["/a.jsonl", 100, 300], ["/a/subagents/y.jsonl", 0, 80]]);
});

test("a receipt counts each message once and the subagents started in the turn", () => {
  const msg = (id, write) => ({ id, ts: "2026-11-05T12:00:00Z", model: "m", write, output: 1 });
  const r = receiptOf(new Map([["/s/subagents/old.jsonl", 10]]), [
    { path: "/s.jsonl", msgs: [msg("a", 100), msg("a", 100)] },
    { path: "/s/subagents/new.jsonl", msgs: [msg("b", 1000)] },
    { path: "/s/subagents/old.jsonl", msgs: [msg("c", 500)] },
  ]);
  assert.deepEqual(r, { write: 1600, output: 3, subs: 1, subWrite: 1500, subOutput: 2 });
});

test("only a turn of 5M or more is heavy, and receipts keep the newest 40", () => {
  assert.equal(heavy({ write: 4e6, output: 1e6 }), true);
  assert.equal(heavy({ write: 4e6, output: 0 }), false);
  const list = Array.from({ length: 45 }, (_, i) => ({ n: i })).reduce(keepReceipts, []);
  assert.deepEqual([list.length, list[0].n], [40, 44]);
});

test("an agent's turn, from working to done, gets a receipt and a heavy one an alert", async () => {
  const main = join(dir, "s1.jsonl"), subs = join(dir, "s1", "subagents");
  mkdirSync(subs, { recursive: true });
  writeFileSync(main, line(1, 999999, 10, -60));
  const watch = new TurnWatch(), labels = new Map([["t1", { "agent.transcript": main }]]);
  const agent = (status) => [{ address: "t1", status, tab_name: "fix" }];
  watch.agents(agent("working"), labels);
  await settle();
  appendFileSync(main, line(2, 1_000_000));
  writeFileSync(join(subs, "agent-a.jsonl"), line(3, 4_000_000) + line(4, 500_000));
  watch.agents(agent("blocked"), labels);
  await settle();
  assert.equal(fake.stored[TURNS], undefined);
  watch.agents(agent("done"), labels);
  await settle();
  const [r] = fake.stored[TURNS];
  assert.deepEqual([r.write, r.subs, r.subWrite, r.where, r.surface], [5_500_000, 1, 4_500_000, "fix", "terminal"]);
  assert.equal(fake.notices.at(-1).title, "fix · that turn took 5.5M");
  assert.equal(fake.notices.at(-1).body, "1 subagent: 4.5M · main conversation: 1.0M");
  assert.equal(readFileSync(main, "utf8").split("\n").length, 3);
});

test("a light turn gets a receipt without an alert", async () => {
  const main = join(dir, "s1.jsonl");
  writeFileSync(main, "");
  const watch = new TurnWatch(), labels = new Map([["t1", { "agent.transcript": main }]]);
  watch.agents([{ address: "t1", status: "working", tab_name: "fix" }], labels);
  await settle();
  appendFileSync(main, line(1, 2000));
  watch.agents([{ address: "t1", status: "idle", tab_name: "fix" }], labels);
  await settle();
  assert.equal(fake.stored[TURNS].length, 1);
  assert.equal(fake.notices.length, 0);
});

test("messages from before the turn don't count, though their block is read again", () => {
  const old = { id: "a", ts: "2026-11-05T11:00:00Z", model: "m", write: 9, output: 0 };
  const now = { id: "b", ts: "2026-11-05T12:00:00Z", model: "m", write: 5, output: 0 };
  assert.equal(receiptOf(new Map(), [{ path: "/s.jsonl", msgs: [old, now] }], Date.parse("2026-11-05T11:30:00Z") / 1000).write, 5);
});

test("a Desktop session that finished and left the list still gets its receipt", async () => {
  const main = join(dir, "d1.jsonl");
  writeFileSync(main, "");
  const watch = new TurnWatch();
  watch.transcriptOf = async () => main;
  await watch.desktop([{ id: "local_1", cli: "d1", state: "working", project: "app", title: "Fix" }]);
  await settle();
  appendFileSync(main, line(1, 3000));
  await watch.desktop([]);
  await settle();
  const [r] = fake.stored[TURNS];
  assert.deepEqual([r.where, r.surface, r.write], ["app · Fix", "desktop", 3000]);
});

test("an agent whose terminal closed mid-turn still gets its receipt", async () => {
  const main = join(dir, "s1.jsonl");
  writeFileSync(main, "");
  const watch = new TurnWatch(), labels = new Map([["t1", { "agent.transcript": main }]]);
  watch.agents([{ address: "t1", status: "working", tab_name: "fix" }], labels);
  await settle();
  appendFileSync(main, line(1, 2000));
  watch.agents([], labels);
  await settle();
  assert.equal(fake.stored[TURNS][0].where, "fix");
});


test("a new session in a still-working terminal gets its own receipt", async () => {
  const first = join(dir, "first.jsonl"), second = join(dir, "second.jsonl");
  writeFileSync(first, "");
  writeFileSync(second, "");
  const watch = new TurnWatch();
  const agent = (status, tab_name) => [{ address: "t1", status, tab_name }];
  const labels = (path) => new Map([["t1", { "agent.transcript": path }]]);
  watch.agents(agent("working", "First task"), labels(first));
  await flush();
  appendFileSync(first, line(1, 2000));

  watch.agents(agent("working", "Second task"), labels(second));
  await flush();
  appendFileSync(second, line(2, 3000));
  watch.agents(agent("idle", "Second task"), labels(second));
  await flush();

  assert.deepEqual(fake.stored[TURNS].map((r) => [r.where, r.write, r.surface]), [
    ["Second task", 3000, "terminal"], ["First task", 2000, "terminal"],
  ]);
});

test("a repeated working tick keeps the same receipt even while its label is missing", async () => {
  const main = join(dir, "same.jsonl");
  writeFileSync(main, "");
  const watch = new TurnWatch(), labels = new Map([["t1", { "agent.transcript": main }]]);
  const working = [{ address: "t1", status: "working", tab_name: "Same task" }];
  watch.agents(working, labels);
  await flush();
  appendFileSync(main, line(1, 2000));

  watch.agents(working, new Map());
  watch.agents(working, labels);
  await flush();
  appendFileSync(main, line(2, 3000));
  watch.agents([{ address: "t1", status: "idle", tab_name: "Same task" }], labels);
  await flush();

  assert.deepEqual(fake.stored[TURNS].map((r) => [r.where, r.write]), [["Same task", 5000]]);
});

test("a Desktop session switching CLI transcripts keeps the two receipts separate", async () => {
  const first = join(dir, "desktop-first.jsonl"), second = join(dir, "desktop-second.jsonl");
  writeFileSync(first, "");
  writeFileSync(second, "");
  const watch = new TurnWatch();
  watch.transcriptOf = async (id) => id === "first" ? first : second;
  await watch.desktop([{ id: "local_1", cli: "first", state: "working", project: "app", title: "First task" }]);
  await flush();
  appendFileSync(first, line(1, 2000));

  await watch.desktop([{ id: "local_1", cli: "second", state: "working", project: "app", title: "Second task" }]);
  await flush();
  appendFileSync(second, line(2, 3000));
  await watch.desktop([]);
  await flush();

  assert.deepEqual(fake.stored[TURNS].map((r) => [r.where, r.write, r.surface]), [
    ["app · Second task", 3000, "desktop"], ["app · First task", 2000, "desktop"],
  ]);
});


test("a late Desktop lookup cannot close the newer session receipt", async () => {
  const first = join(dir, "stale.jsonl"), second = join(dir, "current.jsonl");
  writeFileSync(first, "");
  writeFileSync(second, "");
  const watch = new TurnWatch();
  let release;
  const stale = new Promise((resolve) => { release = resolve; });
  watch.transcriptOf = async (id) => id === "first" ? stale : second;
  const older = watch.desktop([{ id: "local_1", cli: "first", state: "working", project: "app", title: "Old task" }]);
  await watch.desktop([{ id: "local_1", cli: "second", state: "working", project: "app", title: "Current task" }]);
  await flush();
  appendFileSync(second, line(1, 2000));

  release(first);
  await older;
  await flush();
  appendFileSync(second, line(2, 3000));
  await watch.desktop([]);
  await flush();

  assert.deepEqual(fake.stored[TURNS].map((r) => [r.where, r.write, r.surface]), [["app · Current task", 5000, "desktop"]]);
});

test("TurnWatch times a turn from when it first sees it, the same start its tokens count from", async () => {
  const main = join(dir, "since.jsonl");
  writeFileSync(main, line(1, 900_000, 10, -15));
  const watch = new TurnWatch(), labels = new Map([["t1", { "agent.transcript": main }]]);
  // Working for a minute before this mod saw it, as after a reload.
  watch.agents([{ address: "t1", status: "working", tab_name: "reloaded", since: Date.now() - 60_000 }], labels);
  await settle();
  appendFileSync(main, line(2, 4_000));
  watch.agents([{ address: "t1", status: "done", tab_name: "reloaded", since: Date.now() }], labels);
  await settle();
  const [r] = fake.stored[TURNS];
  assert.equal(r.write, 4_000);
  assert.ok(r.took <= 5, `took counts from first sight, not a.since (${r.took}s)`);
});

test("a turn receipt drops the Mac's sleep from its time, not a stopped tick", async (t) => {
  const start = Date.parse("2026-11-05T18:00:00Z"), at = (min) => start / 1000 + min * 60;
  const sysctl = (...secs) => ({ code: 0, stdout: secs.map((s) => `{ sec = ${s}, usec = 0 } Thu Nov  5 13:00:00 2026\n`).join("") });
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const real = fake.exec;
  // The tick stops for two hours after the first minute: what sysctl answers, the turn's seconds, and all the Mac slept.
  for (const [i, [name, says, took, slept]] of [
    ["only the Sidebar was closed", sysctl(0, 0, at(-60)), 7260],
    ["it slept for an hour of it", sysctl(at(30), at(90), at(-60)), 3660],
    ["it slept several times, 70 minutes in all", sysctl(at(80), at(90), at(-60)), 3060, 470],
    ["sysctl fails", { code: 1, stdout: "" }, 60],
  ].entries()) {
    resetFake();
    t.mock.timers.setTime(start);
    let clock = 400;
    fake.exec = (cmd, args) => {
      if (cmd === "/usr/bin/perl") return slept ? { code: 0, stdout: String(clock * 60) } : null;
      return cmd === "sysctl" ? says : real(cmd, args);
    };
    const main = join(dir, `sleep-${i}.jsonl`);
    writeFileSync(main, "");
    const watch = new TurnWatch(), labels = new Map([["t1", { "agent.transcript": main }]]);
    const tick = (status) => watch.agents([{ address: "t1", status, tab_name: "sleepy" }], labels);
    // The ledger keeps what the Mac had slept before the turn.
    if (slept) fake.stored["relevo.ledger.slept"] = clock * 60;
    tick("working");
    await settle();
    t.mock.timers.tick(60_000);
    tick("working");
    t.mock.timers.tick(2 * 3600_000);
    clock = slept;
    appendFileSync(main, line(1, 5000));
    tick("done");
    // The ledger's tick comes right after and moves that total on.
    if (slept) fake.stored["relevo.ledger.slept"] = clock * 60;
    await settle();
    assert.equal(fake.stored[TURNS][0].took, took, name);
  }
});

test("on Linux, TurnWatch drops stopped-tick gaps without calling sysctl or /usr/bin/perl", async (t) => {
  const start = Date.parse("2026-11-05T18:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const real = fake.exec;
  const forbidden = [];
  fake.window = { platform: "linux", titlebar: "none", active: true };
  fake.exec = (cmd, args) => {
    if (cmd === "sysctl" || cmd === "/usr/bin/perl") {
      forbidden.push(cmd);
      return { code: 127, stdout: "", stderr: "not found" };
    }
    return real(cmd, args);
  };
  const main = join(dir, "linux-sleep.jsonl");
  writeFileSync(main, "");
  const watch = new TurnWatch(), labels = new Map([["t1", { "agent.transcript": main }]]);
  const tick = (status) => watch.agents([{ address: "t1", status, tab_name: "sleepy" }], labels);
  tick("working");
  await settle();
  t.mock.timers.tick(60_000);
  tick("working");
  t.mock.timers.tick(2 * 3600_000);
  appendFileSync(main, line(1, 5000));
  tick("done");
  await settle();
  assert.deepEqual(forbidden, [], "Linux must never invoke macOS sysctl or /usr/bin/perl");
  assert.equal(fake.stored[TURNS][0].took, 60);
});
