import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fake, resetFake } from "./fake/herdr.mjs";

import {
  ALERT_COOLDOWN_MS,
  MACHINE_HEALTH,
  alertBadge,
  holdLimits,
  holdReason,
  memoryGuardStep,
  parseLinuxMeminfo,
  parseMacMemory,
} from "../lib/machine-health.js";
import { sampleHealth } from "../runtime/health.mjs";
import { createRuntime } from "../runtime/coordinator.mjs";

const { MachineWatch } = await import("../machine-watch.js");

beforeEach(() => resetFake());

test("parseMacMemory prefers kern.memorystatus_level and falls back to vm_stat", () => {
  const total = 16 * 1024 ** 3;
  const fromLevel = parseMacMemory(total, "25", "");
  assert.equal(fromLevel.pct, 75);
  assert.equal(fromLevel.total, total);

  const vm = [
    "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
    "Pages free:                               100000.",
    "Pages inactive:                           200000.",
    "Pages speculative:                         50000.",
    "Pages purgeable:                           50000.",
  ].join("\n");
  const fromVm = parseMacMemory(total, "", vm);
  assert.equal(fromVm.total, total);
  assert.ok(fromVm.pct > 50 && fromVm.pct < 70);
});

test("parseLinuxMeminfo parses MemTotal and MemAvailable (or MemFree fallback)", () => {
  const txt = "MemTotal:       16384000 kB\nMemFree:         1000000 kB\nMemAvailable:    4096000 kB\n";
  assert.equal(parseLinuxMeminfo(txt).pct, 75);
  const noAvail = "MemTotal:       10000000 kB\nMemFree:         2000000 kB\n";
  assert.equal(parseLinuxMeminfo(noAvail).pct, 80);
});

test("holdReason checks memory, load, and disk with configurable null overrides", () => {
  assert.equal(holdReason({ cores: 8, load: 2.0, cpu: 25, memory: 60, disk: 50 }), null);
  assert.equal(holdReason({ cores: 8, load: 2.0, cpu: 25, memory: 85, disk: 50 }), "memory is 85% full");
  assert.equal(holdReason({ cores: 8, load: 10.0, cpu: 125, memory: 60, disk: 50 }), "CPU is 125% busy");
  assert.equal(holdReason({ cores: 8, load: 2.0, cpu: 25, memory: 60, disk: 94 }), "disk is 94% full");
  assert.equal(holdReason({ cores: 8, load: 10.0, cpu: 125, memory: 85, disk: 50 }, { startMemory: null, startLoad: null }), null);
  assert.deepEqual(holdLimits({ startMemory: 70 }), { startLoad: 1.0, startMemory: 70, startDisk: 90 });
});

test("alertBadge stays quiet when ok and escalates busy -> over on worst metric", () => {
  assert.equal(alertBadge({ cores: 8, load: 4, cpu: 50, memory: 60, disk: 50 }), null);
  const busy = alertBadge({ cores: 8, load: 4, cpu: 50, memory: 84, disk: 50 });
  assert.equal(busy.level, "busy");
  assert.equal(busy.label, "RAM 84%");
  const over = alertBadge({ cores: 8, load: 14, cpu: 175, memory: 84, disk: 50 });
  assert.equal(over.level, "over");
  assert.equal(over.label, "Load 1.8×");
});

test("memoryGuardStep applies hysteresis, reaps idle terminals first, and respects alert cooldown", () => {
  const s1 = memoryGuardStep({}, { memory: 85 }, { now: 1000, reclaimable: ["term-1", "term-2"] });
  assert.equal(s1.state.active, true);
  assert.deepEqual(s1.reap, ["term-1", "term-2"]);
  assert.equal(s1.alert, false);

  // Hysteresis: still active at 78% (above 75% recover), alerts only >= 90% when nothing left to reap.
  const s2 = memoryGuardStep(s1.state, { memory: 78 }, { now: 2000, reclaimable: [] });
  assert.equal(s2.state.active, true);
  assert.equal(s2.alert, false);

  const s3 = memoryGuardStep(s2.state, { memory: 92 }, { now: ALERT_COOLDOWN_MS + 5000, reclaimable: [] });
  assert.equal(s3.alert, true);

  // Cooldown prevents repeated alert inside 10 min.
  const s4 = memoryGuardStep(s3.state, { memory: 93 }, { now: ALERT_COOLDOWN_MS + 6000, reclaimable: [] });
  assert.equal(s4.alert, false);

  // Drops below recover threshold -> deactivates.
  const s5 = memoryGuardStep(s4.state, { memory: 72 }, { now: ALERT_COOLDOWN_MS + 7000, reclaimable: [] });
  assert.equal(s5.state.active, false);
});

test("sampleHealth returns finite host metrics", async () => {
  const h = await sampleHealth();
  assert.ok(h.cores >= 1);
  assert.ok(Number.isFinite(h.memory) && h.memory >= 0 && h.memory <= 100);
  assert.ok(Number.isFinite(h.disk) && h.disk >= 0 && h.disk <= 100);
});

test("coordinator holds dispatch while machine is busy and reaps idle finished terminals on RAM pressure", async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-health-test-")));
  const home = path.join(tmp, "home");
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repo });
  fs.writeFileSync(path.join(home, "relevo-goals.json"), JSON.stringify({ goals: [{ id: "g1", title: "Goal", criteria: "Do it", state: "active" }] }));

  const killed = [];
  let health = { cores: 8, load: 1, cpu: 12, memory: 92, disk: 40 };
  const rt = createRuntime({
    home,
    healthImpl: () => health,
    fingerprintImpl: async () => "fp-1",
    runCommand: async (argv) => {
      if (argv[0] === "hc" && argv[1] === "get") {
        const addr = argv[3];
        if (addr === "done-exec") return { code: 0, stdout: JSON.stringify({ state: "live", status: "idle", cwd: repo, turn: 1 }) };
        if (addr === "busy-rev") return { code: 0, stdout: JSON.stringify({ state: "live", status: "working", cwd: repo, turn: 1 }) };
        return { code: 0, stdout: JSON.stringify({ state: "live", status: "idle", cwd: repo, turn: 1 }) };
      }
      if (argv[0] === "hc" && argv[1] === "kill") {
        killed.push(argv[2]);
        return { code: 0, stdout: "" };
      }
      if (argv[0] === "hc" && argv[1] === "send") return { code: 0, stdout: "{}" };
      return { code: 0, stdout: "" };
    },
  });

  // Seed one ready task and one accepted worktree task with an idle executor + working reviewer.
  const created = await rt.command({
    action: "create",
    start: true,
    task: {
      goalId: "g1", title: "Queued work", criteria: "Ship it", root: repo,
      executor: { address: "exec-1", label: "Writer" },
      reviewer: { address: "rev-1", label: "Reviewer" },
    },
  });
  const doneCreated = await rt.command({
    action: "create",
    task: {
      goalId: "g1", title: "Finished work", criteria: "Done", root: repo,
      executor: { address: "done-exec", label: "Old Writer" },
      reviewer: { address: "busy-rev", label: "Busy Reviewer" },
      worktree: { branch: "run/old-123456", base: repo },
    },
  });
  // Mark second task accepted so finishedAgents() yields its addresses.
  const statePath = path.join(home, "relevo-workflow", "state.json");
  const raw = JSON.parse(fs.readFileSync(statePath, "utf8"));
  raw.tasks.find((t) => t.id === doneCreated.result.taskId).state = "accepted";
  fs.writeFileSync(statePath, JSON.stringify(raw));

  await rt.tick();
  const afterBusy = rt.read();
  const t1 = afterBusy.tasks.find((t) => t.id === created.result.taskId);
  assert.equal(t1.state, "ready", "dispatch must wait while RAM is 92%");
  assert.match(t1.waitsFor ?? "", /^Machine busy: memory is 92% full/);
  assert.deepEqual(killed, ["done-exec"], "reaps idle finished terminal, never a working one");

  // Once RAM drops, dispatch proceeds.
  health = { cores: 8, load: 1, cpu: 12, memory: 55, disk: 40 };
  await rt.tick();
  const afterClear = rt.read();
  assert.equal(afterClear.tasks.find((t) => t.id === created.result.taskId).state, "running");

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("MachineWatch.tickHealth publishes badge on pressure and clears when healthy or stale", async () => {
  const watch = new MachineWatch();
  fake.exec = () => ({ code: 0, stdout: "---OS---\nDarwin\n---SYSCTL---\n{ 1.00 1.00 1.00 }\n8\n17179869184\n9\n---DF---\n/dev/disk3 100 40 60 40% /\n" });
  await watch.tickHealth(50000);
  assert.equal(fake.stored[MACHINE_HEALTH].local.level, "over");
  assert.equal(fake.stored[MACHINE_HEALTH].local.label, "RAM 91%");

  // Failed sample past 2x HEALTH_MS clears stale badge.
  fake.exec = () => ({ code: 1, stdout: "" });
  await watch.tickHealth(150000);
  assert.deepEqual(fake.stored[MACHINE_HEALTH], {});
});
