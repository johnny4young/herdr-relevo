// Which project an agent's time goes to, with real git folders.
import "./fake/register.mjs";
import { test, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fake, resetFake, calls, theme } from "./fake/herdr.mjs";
import { find, flush, text } from "./fake/ui.mjs";
import { repoOfGitDir, totals } from "../lib/ledger.js";

const { agentTimeBetween, ledgerTick, pauseSince, today } = await import("../ledger.js");
const OPEN = "relevo.ledger.open";

function repos(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relevo-ledger-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const main = join(root, "app"), tree = join(root, "app-ABC-1"), plain = join(root, "notes");
  execFileSync("git", ["init", "-q", "-b", "main", main]);
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "i"], { cwd: main });
  execFileSync("git", ["worktree", "add", "-q", "-b", "feat/ABC-1", tree], { cwd: main });
  mkdirSync(join(tree, "src"));
  mkdirSync(plain);
  fake.exec = (cmd, args, options) => {
    if (cmd !== "git") return null;
    const r = spawnSync(cmd, args, { cwd: options?.cwd, encoding: "utf8", env: { ...process.env, GIT_CEILING_DIRECTORIES: root } });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  return { main, tree, plain };
}

function working(...list) {
  fake.agents = list.map(([address], i) => ({ address, pane: `p${i}`, status: "working", space_name: "space" }));
  fake.panes = list.map(([, cwd, branch], i) => ({ pane: `p${i}`, cwd, branch: branch ?? null }));
  fake.terminals = list.map(([address]) => ({ address, labels: {} }));
}
const opened = () => fake.stored[OPEN];

beforeEach(resetFake);

test("a worktree's time goes to its repo", async (t) => {
  const { tree } = repos(t);
  working(["t1", tree, "review-pr-19"]);
  await ledgerTick();
  assert.equal(opened().t1.repo, "app");
});

test("so does a subfolder's, and the main checkout's", async (t) => {
  const { main, tree } = repos(t);
  working(["t1", join(tree, "src")], ["t2", main]);
  await ledgerTick();
  assert.equal(opened().t1.repo, "app");
  assert.equal(opened().t2.repo, "app");
});

test("a folder outside git keeps its name, and git can't change that by failing", async (t) => {
  const { plain } = repos(t);
  working(["t1", plain], ["t2", "/gone/away"], ["t3", null]);
  fake.agents[2].space_name = "from-space";
  await ledgerTick();
  assert.equal(opened().t1.repo, "notes");
  assert.equal(opened().t2.repo, "away");
  assert.equal(opened().t3.repo, "from-space");
});

test("a ticket stays the key, with the repo beside it", async (t) => {
  const { tree } = repos(t);
  working(["t1", tree, "feat/ABC-1"]);
  await ledgerTick();
  assert.equal(opened().t1.jira, "ABC-1");
  assert.equal(opened().t1.repo, "app");
});

test("work in a worktree and in the main checkout add up as one project, overlaps once", async (t) => {
  // At noon, so the ten minutes never cross midnight and get cut to today.
  mock.timers.enable({ apis: ["Date"], now: new Date().setHours(12, 0, 0, 0) });
  t.after(() => mock.timers.reset());
  const { main, tree } = repos(t);
  working(["t1", main], ["t2", tree, "review-pr-19"]);
  await ledgerTick();
  fake.stored[OPEN].t1.start -= 600;
  fake.stored[OPEN].t2.start -= 300;
  const rows = await today();
  assert.deepEqual(rows.map((r) => r.key), ["app"]);
  assert.ok(rows[0].seconds > 590 && rows[0].seconds < 610, String(rows[0].seconds));
});

test("today shows projects only: a ticket's time joins its repo, overlaps once", async () => {
  const noon = new Date().setHours(12, 0, 0, 0);
  mock.timers.enable({ apis: ["Date"], now: noon });
  const line = (repo, jira, from, to) => JSON.stringify({ start: noon / 1000 - from, end: noon / 1000 - to, repo, jira });
  fake.files["/home/test/.local/state/relevo/ledger.jsonl"] = [line("app", "ABC-1", 1200, 600), line("app", null, 900, 300), line("other", "XYZ-9", 200, 80)].join("\n");
  const rows = await today();
  mock.timers.reset();
  assert.deepEqual(rows.map((r) => [r.key, r.jira, r.seconds]), [["app", null, 900], ["other", null, 120]]);
});

test("git is asked once per folder, and only when a stretch opens", async (t) => {
  const { tree } = repos(t);
  const folder = join(tree, "src");
  working(["t1", folder]);
  await ledgerTick();
  await ledgerTick();
  const asked = calls(/git-common-dir/).length;
  assert.equal(asked, 1);
  fake.stored[OPEN] = {};
  await ledgerTick();
  assert.equal(calls(/git-common-dir/).length, asked);
});

test("a closed stretch keeps the project it opened with", async (t) => {
  const { tree } = repos(t);
  working(["t1", tree]);
  await ledgerTick();
  working();
  await ledgerTick();
  const line = calls(/ledger\.jsonl/).at(-1);
  assert.equal(JSON.parse(line.slice(line.indexOf('{"start"'), line.lastIndexOf("}") + 1)).repo, "app");
  assert.deepEqual(opened(), {});
});

test("repoOfGitDir: a checkout, a bare repo and a trailing slash", () => {
  assert.equal(repoOfGitDir("/code/app/.git"), "app");
  assert.equal(repoOfGitDir("/code/app/.git/"), "app");
  assert.equal(repoOfGitDir("/code/app.git"), "app");
  assert.equal(repoOfGitDir("/code/super/.git/modules/lib"), "lib");
  assert.equal(repoOfGitDir(""), null);
});

test("totals still counts a ticket apart from its repo", () => {
  const rows = [{ start: 0, end: 120, jira: "ABC-1", repo: "app" }, { start: 0, end: 300, jira: null, repo: "app" }];
  assert.deepEqual(totals(rows, 0).map((r) => [r.key, r.repo, r.seconds]), [["app", "app", 300], ["ABC-1", "app", 120]]);
});

test("a row of today's time draws the project and its time, nothing else", async () => {
  const { Inbox } = await import("../inbox.js");
  const inbox = new Inbox();
  inbox.expanded = { today: true };
  const [, list] = inbox.todayGroup(theme(), [{ key: "app", repo: "app", jira: null, seconds: 7200 }]);
  assert.equal(text(find(list, "day-app")), "app 2h 00m");
});

test("past its limit the ledger keeps its newest half and moves the rest to ledger.old.jsonl", async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, readFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { APPEND } = await import("../ledger.js");
  const dir = mkdtempSync(join(tmpdir(), "relevo-ledger-")), file = join(dir, "state", "ledger.jsonl");
  for (let i = 1; i <= 6; i++) execFileSync("sh", ["-c", APPEND, "sh", file, `{"n":${i}}`, "40"]);
  const kept = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l).n);
  const old = readFileSync(join(dir, "state", "ledger.old.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).n);
  assert.deepEqual([...old, ...kept], [1, 2, 3, 4, 5, 6]);
  assert.equal(kept.at(-1), 6);
  assert.ok(kept.length < 6);
});

test("the last tick is saved every 30 seconds while a stretch is open, and not while idle", async (t) => {
  mock.timers.enable({ apis: ["Date"], now: new Date().setHours(12, 0, 0, 0) });
  t.after(() => mock.timers.reset());
  const { main } = repos(t);
  const saves = async () => {
    const before = fake.sharedWrites.length;
    for (let i = 0; i < 20; i++) {
      await ledgerTick();
      mock.timers.tick(3000);
    }
    return fake.sharedWrites.slice(before).filter((key) => key === "relevo.ledger.tick").length;
  };
  working();
  assert.equal(await saves(), 0);
  working(["t1", main]);
  assert.equal(await saves(), 2);
});

// As macOS prints kern.sleeptime, kern.waketime and kern.boottime, one a line.
const sysctl = (...secs) => secs.map((s) => `{ sec = ${s}, usec = 0 } Sun Dec 27 20:27:47 2026\n`).join("");

// A ledger whose appended rows are kept, and whose sysctl answers what `mac.says`.
function mac(t) {
  const start = new Date().setHours(9, 0, 0, 0), at = (min) => start / 1000 + min * 60;
  mock.timers.enable({ apis: ["Date"], now: start });
  t.after(() => mock.timers.reset());
  const { main } = repos(t), git = fake.exec, seen = { start, at, main };
  seen.reset = (says) => {
    resetFake();
    mock.timers.setTime(start);
    Object.assign(seen, { says, clock: null, reads: 0, rows: [] });
    fake.exec = (cmd, args, options) => {
      if (cmd === "sysctl") {
        seen.reads++;
        return seen.says;
      }
      if (cmd === "/usr/bin/perl") return typeof seen.clock === "function" ? seen.clock() : seen.clock;
      if (cmd === "sh" && args[1]?.includes("ledger")) seen.rows.push(...args[4].split("\n").map((l) => JSON.parse(l)));
      return git(cmd, args, options);
    };
  };
  // Ticks every three seconds for some minutes.
  seen.run = async (min) => {
    for (let i = 0; i < min * 20; i++) {
      await ledgerTick();
      await flush();
      mock.timers.tick(3000);
    }
    await ledgerTick();
    await flush();
  };
  // Work up to minute five, then no tick until an hour after the start.
  seen.stop = async () => {
    working(["t1", main]);
    await seen.run(5);
    mock.timers.tick(55 * 60_000);
  };
  return seen;
}

test("a stopped tick cuts a stretch only when the Mac says it slept", async (t) => {
  const m = mac(t), { at } = m, printed = (...secs) => ({ code: 0, stdout: sysctl(...secs) });
  // What sysctl answers; then the rows written and the open stretch's start, in minutes, and the minutes seen before the tick.
  for (const [name, says, rows, start, before] of [
    ["only the Sidebar was closed", printed(0, 0, at(-60)), [], 0, 60],
    ["it slept before the tick stopped", printed(at(-30), at(-20), at(-60)), [], 0, 60],
    ["it slept while the tick was stopped", printed(at(20), at(50), at(-60)), [[0, 20]], 50, 20],
    ["it was falling asleep at the last tick", printed(at(4), at(50), at(-60)), [[0, 5]], 50, 5],
    ["it restarted", printed(0, 0, at(40)), [[0, 5]], 60, 5],
    ["sysctl fails", { code: 1, stdout: "" }, [[0, 5]], 60, 5],
    ["sysctl prints something else", { code: 0, stdout: "12\n" }, [[0, 5]], 60, 5],
  ]) {
    m.reset(says);
    await m.stop();
    assert.equal(m.reads, 1, `${name}: asked once at the start, and not on an ordinary tick`);
    assert.equal(await agentTimeBetween(at(0), at(60)), before * 60, `${name}: seen before the tick`);
    m.reads = 0;
    await ledgerTick();
    await ledgerTick();
    assert.equal(m.reads, 1, `${name}: asked once`);
    assert.deepEqual(m.rows.map((r) => [(r.start - at(0)) / 60, (r.end - at(0)) / 60]), rows, name);
    assert.equal((opened().t1.start - at(0)) / 60, start, name);
  }
});

test("every sleep in a gap is left out, not only the last one macOS names", async (t) => {
  const m = mac(t), { at } = m, printed = (...secs) => ({ code: 0, stdout: sysctl(...secs) });
  const clock = (min) => ({ code: 0, stdout: String(min * 60 + 0.00001) });
  // What sysctl and the clocks answer after the gap; then the rows written and the open stretch's start, in minutes.
  for (const [name, says, slept, rows, start] of [
    ["several sleeps", printed(at(45), at(50), at(-900)), clock(440), [[0, 10]], 50],
    ["one sleep", printed(at(20), at(50), at(-900)), clock(430), [[0, 20]], 50],
    ["only the Sidebar was closed", printed(at(-500), at(-100), at(-900)), clock(400), [], 0],
    ["more sleep than fits in the gap", printed(at(20), at(50), at(-900)), clock(450), [[0, 5]], 50],
    ["it restarted", printed(at(45), at(50), at(40)), clock(5), [[0, 5]], 60],
    ["the clocks can't be read", printed(at(45), at(50), at(-900)), { code: 2, stdout: "" }, [[0, 45]], 50],
    ["the clocks print something else", printed(at(45), at(50), at(-900)), { code: 0, stdout: "no clock\n" }, [[0, 45]], 50],
    ["sysctl fails", { code: 1, stdout: "" }, clock(440), [[0, 5]], 60],
  ]) {
    // The night before, with no agent at work, the Mac slept 400 minutes: not this gap's.
    m.reset(printed(at(-500), at(-100), at(-900)));
    m.clock = clock(400);
    await m.stop();
    Object.assign(m, { says, clock: slept });
    const worked = rows.length ? rows[0][1] : 60;
    assert.equal(await agentTimeBetween(at(0), at(60)), worked * 60, `${name}: seen before the tick`);
    await ledgerTick();
    assert.deepEqual(m.rows.map((r) => [(r.start - at(0)) / 60, (r.end - at(0)) / 60]), rows, name);
    assert.equal((opened().t1.start - at(0)) / 60, start, name);
  }
});

test("short sleeps before a gap, at work or idle, are not charged to it", async (t) => {
  const m = mac(t), { at } = m;
  for (const [name, agents] of [["at work", [["t1", m.main]]], ["idle", []]]) {
    m.reset({ code: 0, stdout: sysctl(at(-20), at(-10), at(-900)) });
    let slept = 600;
    fake.stored["relevo.ledger.slept"] = slept;
    m.clock = () => ({ code: 0, stdout: String(slept) });
    working(...agents);
    await m.run(1);
    // Thirty sleeps of 80 seconds: none long enough to cut a stretch.
    for (let i = 0; i < 30; i++) {
      mock.timers.tick(80_000);
      slept += 80;
      await m.run(1);
    }
    assert.equal(m.reads, 31, `${name}: once at the start and once after each sleep`);
    working(["t1", m.main]);
    await m.run(1);
    const last = Date.now() / 1000;
    // Three hours with the Sidebar closed, and one sleep of ten minutes in them.
    mock.timers.tick(3 * 3600_000);
    slept += 600;
    m.says = { code: 0, stdout: sysctl(last + 7200, last + 7800, at(-900)) };
    await ledgerTick();
    assert.deepEqual(m.rows.map((r) => r.end - last), [7200], name);
    assert.equal(opened().t1.start - last, 7800, name);
  }
});

test("a kept total a closing view cut off is asked again, and one nobody can read is not asked every tick", async (t) => {
  const m = mac(t), { at } = m, SLEPT = "relevo.ledger.slept";
  m.reset(new Promise(() => {}));
  m.clock = { code: 0, stdout: "600" };
  working(["t1", m.main]);
  await ledgerTick();
  assert.deepEqual([m.reads, fake.stored[SLEPT], Object.keys(opened())], [1, undefined, ["t1"]]);
  mock.timers.tick(6000);
  m.says = { code: 0, stdout: sysctl(0, 0, at(-900)) };
  await m.run(1);
  assert.deepEqual([m.reads, fake.stored[SLEPT]], [2, 600]);

  m.reset({ code: 1, stdout: "" });
  working(["t1", m.main]);
  await m.run(2);
  assert.equal(m.reads, 1);
});

test("a second night counts only its own sleeps", async (t) => {
  const m = mac(t), { at } = m;
  m.reset({ code: 0, stdout: sysctl(at(45), at(50), at(-60)) });
  await m.stop();
  m.clock = { code: 0, stdout: "2400" };
  await ledgerTick();
  mock.timers.tick(60 * 60_000);
  m.says = { code: 0, stdout: sysctl(at(100), at(110), at(-60)) };
  m.clock = { code: 0, stdout: "4200" };
  await ledgerTick();
  assert.deepEqual(m.rows.map((r) => [(r.start - at(0)) / 60, (r.end - at(0)) / 60]), [[0, 45], [50, 80]]);
  assert.equal(opened().t1.start, at(110));
});

test("the ledger and the receipts of one tick share a read", async (t) => {
  const m = mac(t), { at } = m;
  m.reset({ code: 0, stdout: sysctl(0, 0, at(-60)) });
  await Promise.all([pauseSince(at(0)), pauseSince(at(0))]);
  assert.equal(m.reads, 1);
});

test("a sleep check cut off by a closing view writes nothing and doesn't hold the next tick", async (t) => {
  const m = mac(t), { at } = m;
  m.reset({ code: 1, stdout: "" });
  await m.stop();
  Object.assign(m, { says: new Promise(() => {}), reads: 0 });
  const writes = fake.sharedWrites.length;
  ledgerTick();
  await flush();
  assert.deepEqual([m.reads, fake.sharedWrites.length, m.rows.length], [1, writes, 0]);
  mock.timers.tick(60_000);
  m.says = { code: 0, stdout: sysctl(at(20), at(50), at(-60)) };
  await ledgerTick();
  assert.deepEqual(m.rows.map((r) => r.end), [at(20)]);
  assert.equal(opened().t1.start, at(50));
});

test("sleep gaps close open stretches at the last tick instead of counting overnight sleep", async (t) => {
  const start = new Date().setHours(18, 0, 0, 0);
  mock.timers.enable({ apis: ["Date"], now: start });
  t.after(() => mock.timers.reset());
  const { main } = repos(t);
  const appended = [];
  const baseExec = fake.exec;
  fake.exec = (cmd, args, options) => {
    if (cmd === "sh" && args[1]?.includes("ledger")) {
      appended.push(...args[4].split("\n").map((l) => JSON.parse(l)));
      return { code: 0, stdout: "" };
    }
    return baseExec(cmd, args, options);
  };

  // 5 minutes of real work, ticking every 30s (does not split).
  working(["t1", main], ["t2", main]);
  await ledgerTick();
  for (let i = 0; i < 10; i++) {
    mock.timers.tick(30_000);
    await ledgerTick();
  }
  assert.equal(appended.length, 0, "30-second gaps do not split stretches");

  // 14 hours of Mac sleep with no ticks; t2 stopped during sleep, t1 is still working.
  mock.timers.tick(14 * 3600_000);
  // Before the next tick runs, today() clamps open stretches to the last tick.
  const onWake = await today();
  assert.ok((onWake[0]?.seconds ?? 0) <= 305, `wake view should not include 14h sleep (${onWake[0]?.seconds}s)`);

  working(["t1", main]);
  await ledgerTick();
  assert.equal(appended.length, 2, "both open stretches closed at the last tick before sleep");
  for (const row of appended) assert.equal(row.end - row.start, 300, "each pre-sleep stretch is 5 minutes");
  assert.deepEqual(Object.keys(opened()), ["t1"], "only the still-working agent reopened after wake");

  // 2 more minutes of real work after waking, then finish.
  mock.timers.tick(120_000);
  working();
  await ledgerTick();
  const t1Rows = appended.filter((r) => r.end - r.start !== 300);
  assert.equal(t1Rows.length, 1);
  assert.equal(t1Rows[0].end - t1Rows[0].start, 120);
});

test("on Linux, ledgerTick and pauseSince never call sysctl or /usr/bin/perl and close gaps at the last tick", async (t) => {
  const start = new Date().setHours(9, 0, 0, 0);
  mock.timers.enable({ apis: ["Date"], now: start });
  t.after(() => mock.timers.reset());
  const { main } = repos(t);
  const git = fake.exec;
  const appended = [];
  const forbidden = [];
  fake.window = { platform: "linux", titlebar: "none", active: true };
  fake.exec = (cmd, args, options) => {
    if (cmd === "sysctl" || cmd === "/usr/bin/perl") {
      forbidden.push(cmd);
      return { code: 127, stdout: "", stderr: "not found" };
    }
    if (cmd === "sh" && args[1]?.includes("ledger")) {
      appended.push(...args[4].split("\n").map((l) => JSON.parse(l)));
      return { code: 0, stdout: "" };
    }
    return git(cmd, args, options);
  };

  const last = Math.round(start / 1000) - 600;
  const ans = await pauseSince(last, 0);
  assert.deepEqual(ans, { pause: { from: last, to: Math.round(start / 1000) }, total: null });

  working(["t1", main]);
  await ledgerTick();
  for (let i = 0; i < 10; i++) {
    mock.timers.tick(30_000);
    await ledgerTick();
  }
  mock.timers.tick(55 * 60_000);
  await ledgerTick();
  assert.deepEqual(forbidden, [], "Linux must never invoke macOS sysctl or /usr/bin/perl");
  assert.equal(appended.length, 1);
  assert.equal(appended[0].end - appended[0].start, 300);
});
