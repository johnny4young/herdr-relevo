import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, statSync, rmSync, existsSync, symlinkSync, readdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, URL } from "node:url";
import { fake, resetFake } from "./fake/herdr.mjs";
import { fakeCx, find, flush, text } from "./fake/ui.mjs";
import { ATOMIC_WRITE_SCRIPT } from "../lib/atomic-write.js";
import { quotaFreshness, readAge, staleQuotaAge } from "../lib/account-status.js";
import { quotaRisk, rankAlternates } from "../lib/quota-routing.js";
import {
  MIGRATED_NOTICE_BODY,
  QUOTA_NOTICE_CHECKED,
  QUOTA_NOTICE_FILE,
  classifyStatusline,
  decideQuotaNotice,
  summarizeStatusline,
} from "../lib/quota-notice.js";

const { maybeNotifyQuotaMigration, checkStatuslineSetup } = await import("../quota-notice.js");
const { ACCOUNTS, loadClaudeQuotas, withRoom } = await import("../accounts.js");
const { quotaAlerts } = await import("../alerts.js");
const { Handoff } = await import("../handoff.js");
const { DeepReviewDialog } = await import("../deep-review-dialog.js");
const { Sidebar } = await import("../sidebar.js");
const { theme } = await import("../lib/readable.js");

const NOTICE_PATH = `/home/test/.config/herdr-app/${QUOTA_NOTICE_FILE}`;
const STATUSLINE_HOOK = fileURLToPath(new URL("../hooks/relevo-statusline.sh", import.meta.url));

beforeEach(() => {
  resetFake();
  fake.checking = false;
});

function wireAtomicWriteFake() {
  fake.exec = (cmd, args) => {
    if (cmd === "sh" && args[1] === ATOMIC_WRITE_SCRIPT) {
      fake.files[args[3]] = args[4];
      return { code: 0, stdout: "", stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
}

test("maybeNotifyQuotaMigration: unset QUOTA_POLLING emits exact migration notice once and persists record", async () => {
  wireAtomicWriteFake();
  const snap = JSON.stringify({ updated: Math.floor(Date.now() / 1000) - 60, rate_limits: { five_hour: { used_percentage: 20 } } });
  for (const a of ACCOUNTS) fake.files[`/home/test/.cache/herdr-relevo/quota-${a.key}.json`] = snap;

  const first = await maybeNotifyQuotaMigration({});
  assert.equal(first?.kind, "migrated");
  assert.equal(fake.notices.length, 1);
  assert.equal(fake.notices[0].title, "Quota polling moved to Passive");
  assert.equal(fake.notices[0].body, MIGRATED_NOTICE_BODY);
  assert.equal(fake.notices[0].level, "info");
  assert.equal(fake.notices[0].timeout, 20000);
  assert.deepEqual(fake.notices[0].action, { name: "relevo.settings" });
  assert.equal(JSON.parse(fake.files[NOTICE_PATH]).migratedNoticeShown, true);

  // Repeated call in same session is a no-op.
  assert.equal(await maybeNotifyQuotaMigration({}), null);
  assert.equal(fake.notices.length, 1);

  // After restart (shared state cleared), persisted quota-notice.json prevents firing again.
  delete fake.stored[QUOTA_NOTICE_CHECKED];
  assert.equal(await maybeNotifyQuotaMigration({}), null);
  assert.equal(fake.notices.length, 1);
});

test("maybeNotifyQuotaMigration: unset config without statusline snapshots appends Settings hint", async () => {
  wireAtomicWriteFake();
  await maybeNotifyQuotaMigration({});
  assert.equal(fake.notices.length, 1);
  assert.equal(fake.notices[0].body, `${MIGRATED_NOTICE_BODY} Open Settings for statusline setup steps.`);
});

test("maybeNotifyQuotaMigration: reload safety during read and during write", async () => {
  // 1) Closing the view while statusline read is in-flight leaves shared state and disk untouched; remount emits 1 notice.
  let releaseRead;
  fake.read = (p) => {
    if (p.includes("quota-personal.json")) return new Promise((resolve) => { releaseRead = () => resolve(null); });
    return fake.files[p] ?? null;
  };
  wireAtomicWriteFake();

  const cx1 = fakeCx();
  cx1.spawn(async () => { await maybeNotifyQuotaMigration({}); });
  await flush();
  cx1.dispose();
  releaseRead();
  await flush();
  assert.equal(fake.notices.length, 0);
  assert.equal(fake.stored[QUOTA_NOTICE_CHECKED], undefined);
  assert.equal(fake.files[NOTICE_PATH], undefined);

  // Remount now succeeds and emits exactly 1 notice.
  fake.read = null;
  const cx2 = fakeCx();
  cx2.spawn(async () => { await maybeNotifyQuotaMigration({}); });
  await flush();
  assert.equal(fake.notices.length, 1);
  assert.equal(JSON.parse(fake.files[NOTICE_PATH]).migratedNoticeShown, true);

  // 2) Closing the view while the atomic write exec is in-flight still completes the write and prevents duplicate notices.
  resetFake();
  let finishWrite;
  fake.exec = (cmd, args) => {
    if (cmd === "sh" && args[1] === ATOMIC_WRITE_SCRIPT) {
      return new Promise((resolve) => {
        finishWrite = () => {
          fake.files[args[3]] = args[4];
          resolve({ code: 0, stdout: "", stderr: "" });
        };
      });
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const cx3 = fakeCx();
  cx3.spawn(async () => { await maybeNotifyQuotaMigration({}); });
  await flush();
  assert.equal(fake.notices.length, 1, "notice emitted synchronously when write launched");
  cx3.dispose();
  // A remount in the same Herdr session (same fake.stored) does not re-emit even before write finishes.
  const cx4 = fakeCx();
  cx4.spawn(async () => { await maybeNotifyQuotaMigration({}); });
  await flush();
  assert.equal(fake.notices.length, 1);
  // The spawned write finishes on its own even after cx3 disposed.
  finishWrite();
  await flush();
  assert.equal(JSON.parse(fake.files[NOTICE_PATH]).migratedNoticeShown, true);
});

test("maybeNotifyQuotaMigration: explicit passive performs zero reads/writes and emits zero notices", async () => {
  let reads = 0;
  fake.read = () => { reads += 1; return null; };
  assert.equal(await maybeNotifyQuotaMigration({ QUOTA_POLLING: "passive" }), null);
  assert.equal(reads, 0);
  assert.equal(fake.execs.length, 0);
  assert.equal(fake.notices.length, 0);
});

test("maybeNotifyQuotaMigration: legacy direct config emits notice once without editing config.js, skipped if confirmed", async () => {
  wireAtomicWriteFake();
  const res = await maybeNotifyQuotaMigration({ QUOTA_POLLING: "direct" });
  assert.equal(res?.kind, "direct-legacy");
  assert.equal(fake.notices.length, 1);
  assert.equal(fake.notices[0].title, "Quota polling is set to Direct");
  assert.match(fake.notices[0].body, /Choose Passive in Settings to stop reading your login/);
  assert.deepEqual(fake.notices[0].action, { name: "relevo.settings" });
  assert.equal(fake.execs.some((c) => c.includes("config.js")), false);
  assert.equal(JSON.parse(fake.files[NOTICE_PATH]).directNoticeShown, true);

  // Restart with directNoticeShown: true -> silent.
  delete fake.stored[QUOTA_NOTICE_CHECKED];
  assert.equal(await maybeNotifyQuotaMigration({ QUOTA_POLLING: "direct" }), null);
  assert.equal(fake.notices.length, 1);

  // Fresh record with directConfirmed: true -> silent.
  resetFake();
  wireAtomicWriteFake();
  fake.files[NOTICE_PATH] = JSON.stringify({ directConfirmed: true, at: Date.now() });
  assert.equal(await maybeNotifyQuotaMigration({ QUOTA_POLLING: "direct" }), null);
  assert.equal(fake.notices.length, 0);
});

test("maybeNotifyQuotaMigration: no-op under herdr-app check (checking() === true)", async () => {
  fake.checking = true;
  assert.equal(await maybeNotifyQuotaMigration({}), null);
  assert.equal(fake.notices.length, 0);
  assert.equal(fake.execs.length, 0);
});

test("classifyStatusline and summarizeStatusline validate snapshots strictly and never expose settings.json secrets", async () => {
  const now = Math.floor(Date.now() / 1000);
  assert.equal(classifyStatusline(JSON.stringify({ updated: now, rate_limits: { five_hour: { used_percentage: 20 } } }), null), "snapshot");
  assert.equal(classifyStatusline(JSON.stringify({ updated: now, rate_limits: { seven_day: { used_percentage: 45 } } }), null), "snapshot");
  // Empty / null / zero-updated snapshots must NOT count as set up.
  assert.equal(classifyStatusline(JSON.stringify({ updated: now, rate_limits: null }), null), "missing");
  assert.equal(classifyStatusline(JSON.stringify({ updated: now, rate_limits: {} }), null), "missing");
  assert.equal(classifyStatusline(JSON.stringify({ updated: 0, rate_limits: { five_hour: { used_percentage: 20 } } }), null), "missing");
  // One nobody refreshes any more doesn't either.
  const old = JSON.stringify({ updated: now - 8 * 86400, rate_limits: { five_hour: { used_percentage: 20 } } });
  assert.equal(classifyStatusline(old, null), "missing");
  assert.equal(classifyStatusline(old, JSON.stringify({ statusLine: { command: "x" } })), "statusline-only");
  assert.equal(classifyStatusline("{bad json", JSON.stringify({ statusLine: { command: "MY_SECRET_TOKEN=xyz ~/.local/bin/sl.sh" }, env: { API_KEY: "super-secret" } })), "statusline-only");
  assert.equal(classifyStatusline(null, JSON.stringify({ statusLine: "   " })), "missing");

  const summary = summarizeStatusline([
    { key: "personal", label: "Personal", status: "missing" },
    { key: "work", label: "Work", status: "statusline-only" },
  ]);
  assert.equal(summary.ready, false);
  assert.match(summary.message, /Personal/);
  assert.match(summary.message, /Work/);

  // checkStatuslineSetup reads settings.json only for non-snapshot accounts and never leaks its contents.
  fake.files["/home/test/.claude/settings.json"] = JSON.stringify({ statusLine: { command: "SECRET_CMD_123" }, apiKey: "SECRET_KEY_456" });
  const checked = await checkStatuslineSetup([
    { key: "personal", label: "Personal", claudeDir: ".claude", file: "quota-personal.json" },
    { key: "work", label: "Work", claudeDir: ".claude-work", file: "quota-work.json" },
  ]);
  assert.equal(checked.ready, false);
  assert.deepEqual(checked.unverified, ["Personal"]);
  assert.deepEqual(checked.missing, ["Work"]);
  assert.equal(JSON.stringify(checked).includes("SECRET_"), false);
  assert.equal(decideQuotaNotice({ QUOTA_POLLING: "passive" }, {}, checked), null);
});

test("a snapshot without a time says so instead of an age, and the Sidebar tooltip omits the usage endpoint", async () => {
  for (const updated of [undefined, 0]) {
    fake.files["/home/test/.cache/herdr-relevo/quota-personal.json"] = JSON.stringify({ updated, rate_limits: { five_hour: { used_percentage: 30 } } });
    assert.equal((await loadClaudeQuotas()).personal.updated, null);
  }
  const now = 1_700_000_000;
  assert.equal(readAge(null, now), "read time unknown");
  assert.equal(readAge(undefined, now), "read time unknown");
  assert.equal(readAge(now - 3600, now), "read 1h ago");
  assert.equal(quotaFreshness({ updated: null, h5: { pct: 30 } }, now), "stale");
  assert.equal(staleQuotaAge({ updated: null, h5: { pct: 30 } }, now), "read time unknown");
  assert.equal(staleQuotaAge({ updated: now - 3600, h5: { pct: 30 } }, now), "read 1h ago");
  assert.equal(staleQuotaAge({ updated: now - 60, h5: { pct: 30 } }, now), null);

  const s = new Sidebar();
  s.width = 268;
  s.loaded = true;
  const acct = ACCOUNTS[0];
  s.quota = {
    [acct.key]: { updated: Math.floor(Date.now() / 1000) - 7200, h5: { pct: 40 }, d7: { pct: 20 } },
    [ACCOUNTS[1].key]: { updated: null, h5: { pct: 10 }, d7: { pct: 10 } },
  };
  const tree = s.render();
  const staleTip = find(tree, `account-name-${acct.key}`).tip;
  assert.match(staleTip, /no newer reading since/);
  assert.doesNotMatch(staleTip, /usage endpoint did not answer/);
  const unknownTip = find(tree, `account-name-${ACCOUNTS[1].key}`).tip;
  assert.match(unknownTip, /Last updated unknown; no newer reading since/);
  const card = s.accountCard({ dim: "#dim", foreground: "#fg", muted: "#m", raised: "#r", border: "#b" }, ACCOUNTS[1], s.quota[ACCOUNTS[1].key]);
  assert.match(card.map(text).join(" "), /Read time unknown/);
});

test("stale quota reading age propagates to all routing surfaces and stays omitted for fresh ones", async () => {
  const now = Math.floor(Date.now() / 1000);
  const staleAt = now - 2 * 3600;
  const freshAt = now - 60;

  // quotaRisk + rankAlternates
  const staleFull = { updated: staleAt, h5: { pct: 95, resets: now + 3600 }, d7: { pct: 30 } };
  const staleRoomy = { updated: staleAt, h5: { pct: 20 }, d7: { pct: 15 } };
  const freshRoomy = { updated: freshAt, h5: { pct: 20 }, d7: { pct: 15 } };
  const untimedRoomy = { h5: { pct: 20 }, d7: { pct: 15 } };

  const rStale = quotaRisk(staleFull, { now });
  assert.equal(rStale.reason, "is at 95% (5h, read 2h ago)");

  const rFresh = quotaRisk({ ...staleFull, updated: freshAt }, { now });
  assert.equal(rFresh.reason, "is at 95% (5h)");

  const rUntimed = quotaRisk({ h5: { pct: 95 }, d7: { pct: 30 } }, { now });
  assert.equal(rUntimed.reason, "is at 95% (5h, read time unknown)");

  const alts = rankAlternates("a", ["a", "b", "c", "d"], { a: staleFull, b: staleRoomy, c: freshRoomy, d: untimedRoomy }, { now });
  const altB = alts.find((x) => x.key === "b");
  const altC = alts.find((x) => x.key === "c");
  const altD = alts.find((x) => x.key === "d");
  assert.equal(altB.age, "read 2h ago");
  assert.equal(altC.age, undefined);
  assert.equal(altD.age, "read time unknown");

  // withRoom
  const picked = withRoom("work", { work: staleFull, personal: staleRoomy });
  assert.equal(picked.key, "personal");
  assert.match(picked.note, /read 2h ago.*using Personal \(read 2h ago\)/);

  // quotaAlerts (both trigger title and alternate handoff body)
  fake.stored["relevo.alerted"] = {};
  quotaAlerts({ work: staleFull, personal: staleRoomy });
  assert.equal(fake.notices.length, 1);
  assert.match(fake.notices[0].title, /\(5h, read 2h ago\)/);
  assert.match(fake.notices[0].body, /read 2h ago/);

  // Handoff rows
  fake.props = { overlay: "ho-1", terminal: "t1", space: "s1", tab: "app", cwd: "/work/app", from: "work", transcript: null, reason: "quota" };
  const ho = new Handoff(), cx = fakeCx();
  ho.init({}, cx); await flush();
  ho.quotas = { work: { updated: staleAt, h5: { pct: 100 } }, personal: staleRoomy, codex: freshRoomy };
  const hoTree = ho.render();
  assert.match(text(find(hoTree, "handoff-row-personal")), /read 2h ago/);
  assert.doesNotMatch(text(find(hoTree, "handoff-row-codex")), /read \d/);
  ho.close();

  // DeepReviewDialog switch banner
  fake.props = {
    overlay: "dr-1", folder: "/work/app",
    pr: { url: "https://github.com/acme/app/pull/10", number: 10, title: "X", repo: "acme/app", headRefOid: "abc", baseRefName: "main", headRefName: "feat" },
  };
  const dr = new DeepReviewDialog(), cxDr = fakeCx();
  dr.init({}, cxDr); await flush();
  dr.rows = [dr.row({ account: "work", model: "sonnet", effort: "high" })];
  dr.quotas = { work: staleFull, personal: staleRoomy, codex: { updated: freshAt, h5: { pct: 95 } } };
  const drTree = dr.render();
  assert.match(text(find(drTree, "deep-quota-warn")), /read 2h ago/);
  assert.match(text(find(drTree, "deep-quota-switch")), /Personal \(read 2h ago\)/);
  // An account whose windows all ended shows no number, not 0%.
  dr.quotas.personal = { updated: staleAt, h5: null, d7: null };
  assert.doesNotMatch(dr.accountChoice(theme(), "personal", "sonnet").map(text).join(" "), /%/);
  dr.close();

  // Sidebar.best toast
  fake.notices.length = 0;
  const sb = new Sidebar();
  sb.quota = { work: staleFull, personal: staleRoomy };
  sb.best("/work/app");
  assert.match(fake.notices.at(-1).body, /read 2h ago/);
});

test("relevo-statusline.sh takes a session's new numbers, even lower ones, and ignores an idle session's old ones", () => {
  const homeDir = mkdtempSync(join(tmpdir(), "relevo-sl-home-"));
  const cache = join(homeDir, ".cache", "herdr-relevo"), snapPath = join(cache, "quota-personal.json");
  const run = (key, rate_limits, session_id = "a") => spawnSync("sh", [STATUSLINE_HOOK, ...(key ? [key] : [])], {
    input: JSON.stringify({ session_id, rate_limits }),
    encoding: "utf8",
    env: { ...process.env, HOME: homeDir },
  });
  const read = () => JSON.parse(readFileSync(snapPath, "utf8"));
  const save = (limits, session) => { const r = run("personal", limits, session); assert.equal(r.status, 0, r.stderr); return read(); };
  const now = Math.floor(Date.now() / 1000), win = (used_percentage, hours) => ({ used_percentage, resets_at: now + hours * 3600 });

  try {
    for (const key of [null, "../escape", "my account", "bad.key"]) {
      const r = run(key, { five_hour: win(10, 2) });
      assert.equal(r.status, 2, `refuses key ${key}`);
      assert.match(r.stderr, /usage/i);
    }
    const noJq = spawnSync("/bin/sh", [STATUSLINE_HOOK, "personal"], { input: "{}", encoding: "utf8", env: { HOME: homeDir, PATH: join(homeDir, "empty") } });
    assert.equal(noJq.status, 1);
    assert.match(noJq.stderr, /needs jq/);
    assert.equal(existsSync(cache), false);

    const full = { five_hour: win(30, 2), seven_day: win(100, 160) };
    const first = save(full, "a");
    assert.deepEqual(first.rate_limits, full);
    assert.ok(Math.abs(first.updated - now) < 60);
    assert.equal(statSync(snapPath).mode & 0o777, 0o600);
    assert.equal(statSync(cache).mode & 0o777, 0o700);

    // Another login in the same folder: less use and an earlier reset, from a new session or the same one.
    const login = { five_hour: win(3, 4), seven_day: win(5, 90) };
    assert.deepEqual(save(login, "b").rate_limits, login);
    const again = { five_hour: win(4, 4), seven_day: win(2, 90) };
    assert.deepEqual(save(again, "b").rate_limits, again, "a drop in the same window counts too");

    // Session a redraws what it said before, or nothing: values and time stay.
    const pinned = { ...read(), updated: now - 7200 };
    writeFileSync(snapPath, JSON.stringify(pinned));
    for (const limits of [full, {}, undefined]) assert.deepEqual(save(limits, "a"), pinned);
    const next = save({ five_hour: win(6, 4) }, "a");
    assert.deepEqual(next.rate_limits, { five_hour: win(6, 4) }, "an absent window is unknown, not another login's");
    assert.ok(next.updated > pinned.updated);

    // Sessions silent for over a week are forgotten; one that comes back with ended windows says nothing.
    const sessions = join(cache, "sessions-personal"), longAgo = now - 10 * 86400;
    utimesSync(join(sessions, "b"), longAgo, longAgo);
    save({ five_hour: win(7, 4) }, "a");
    assert.deepEqual(readdirSync(sessions), ["a"]);
    assert.deepEqual(save({ five_hour: win(80, -200), seven_day: win(90, -30) }, "b").rate_limits, { five_hour: win(7, 4) });
    save({ five_hour: win(8, 4) }, "../../x");
    assert.deepEqual(readdirSync(sessions).sort(), ["______x", "a"]);

    const target = join(homeDir, "target");
    mkdirSync(target);
    symlinkSync(target, join(cache, "quota-linked.json"));
    assert.equal(run("linked", full).status, 1);
    assert.deepEqual(readdirSync(target), []);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test("relevo-statusline.sh: sessions that redraw together all stay known, so none brings old numbers back", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "relevo-sl-home-"));
  const resets_at = Math.floor(Date.now() / 1000) + 7200, snapPath = join(homeDir, ".cache/herdr-relevo/quota-personal.json");
  const redraw = (session_id, used_percentage) => new Promise((done) => {
    const p = spawn("sh", [STATUSLINE_HOOK, "personal"], { env: { ...process.env, HOME: homeDir }, stdio: ["pipe", "ignore", "ignore"] });
    p.on("close", done);
    p.stdin.end(JSON.stringify({ session_id, rate_limits: { five_hour: { used_percentage, resets_at } } }));
  });
  try {
    const ids = Array.from({ length: 24 }, (_, i) => `s${i}`);
    for (let i = 0; i < ids.length; i += 8) assert.deepEqual(await Promise.all(ids.slice(i, i + 8).map((id) => redraw(id, 30))), Array(8).fill(0));
    await redraw("busy", 85);
    const latest = readFileSync(snapPath, "utf8");
    for (let i = 0; i < ids.length; i += 8) await Promise.all(ids.slice(i, i + 8).map((id) => redraw(id, 30)));
    assert.equal(readFileSync(snapPath, "utf8"), latest);
    assert.equal(readdirSync(join(homeDir, ".cache/herdr-relevo/sessions-personal")).length, 25, "one file per session, no leftovers");
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test("maybeNotifyQuotaMigration: bails without clobbering when Direct is confirmed while statusline read is in-flight", async () => {
  let releaseRead;
  fake.read = (p) => {
    if (p.includes("quota-personal.json")) return new Promise((resolve) => { releaseRead = () => resolve(null); });
    return fake.files[p] ?? null;
  };
  let writes = 0;
  fake.exec = (cmd, args) => {
    if (cmd === "sh" && args[1] === ATOMIC_WRITE_SCRIPT) {
      writes += 1;
      fake.files[args[3]] = args[4];
    }
    return { code: 0, stdout: "", stderr: "" };
  };

  const pending = maybeNotifyQuotaMigration({});
  await flush();
  // User confirms Direct in Settings while the startup check is still awaiting statusline reads.
  fake.stored[QUOTA_NOTICE_CHECKED] = "direct";
  fake.files[NOTICE_PATH] = JSON.stringify({ directConfirmed: true, directNoticeShown: true, migratedNoticeShown: true, at: Date.now() });
  releaseRead();
  const result = await pending;

  assert.equal(result, null);
  assert.equal(fake.stored[QUOTA_NOTICE_CHECKED], "direct");
  assert.equal(writes, 0, "must not overwrite quota-notice.json after Direct confirmation");
  assert.equal(fake.notices.length, 0);
  assert.equal(JSON.parse(fake.files[NOTICE_PATH]).directConfirmed, true);
});

test("quotaAlerts uses opts.now for both trigger title age and alternate body age", () => {
  const fixedNow = 1_700_000_000;
  const staleAt = fixedNow - 3 * 3600;
  fake.stored["relevo.alerted"] = {};
  quotaAlerts(
    {
      work: { updated: staleAt, h5: { pct: 96, resets: fixedNow + 3600 }, d7: { pct: 20 } },
      personal: { updated: staleAt, h5: { pct: 20 }, d7: { pct: 10 } },
    },
    { now: fixedNow },
  );
  assert.equal(fake.notices.length, 1);
  assert.match(fake.notices[0].title, /\(5h, read 3h ago\)/);
  assert.match(fake.notices[0].body, /read 3h ago/);
});
