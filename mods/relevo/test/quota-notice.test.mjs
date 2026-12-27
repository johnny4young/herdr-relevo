import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, statSync, rmSync, existsSync, symlinkSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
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
const { ACCOUNTS, withRoom } = await import("../accounts.js");
const { AccountStatus } = await import("../account-status.js");
const { quotaAlerts } = await import("../alerts.js");
const { Handoff } = await import("../handoff.js");
const { DeepReviewDialog } = await import("../deep-review-dialog.js");
const { Sidebar } = await import("../sidebar.js");

const NOTICE_PATH = `/home/test/.config/herdr-app/${QUOTA_NOTICE_FILE}`;
const README_PATH = fileURLToPath(new URL("../../../README.md", import.meta.url));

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

test("zero/missing updated timestamps render cleanly and Sidebar stale tooltip omits usage endpoint claim", () => {
  const now = 1_700_000_000;
  assert.equal(readAge(0, now), "read time unknown");
  assert.equal(readAge(undefined, now), "read time unknown");
  assert.equal(readAge(now - 3600, now), "read 1h ago");
  assert.equal(quotaFreshness({ updated: 0, h5: { pct: 30 } }, now), "stale");
  assert.equal(staleQuotaAge({ updated: 0, h5: { pct: 30 } }, now), null);
  assert.equal(staleQuotaAge({ updated: now - 3600, h5: { pct: 30 } }, now), "read 1h ago");
  assert.equal(staleQuotaAge({ updated: now - 60, h5: { pct: 30 } }, now), null);

  const s = new Sidebar();
  s.width = 268;
  s.loaded = true;
  const acct = ACCOUNTS[0];
  s.quota = {
    [acct.key]: { updated: Math.floor(Date.now() / 1000) - 7200, h5: { pct: 40 }, d7: { pct: 20 } },
    [ACCOUNTS[1].key]: { updated: 0, h5: { pct: 10 }, d7: { pct: 10 } },
  };
  const tree = s.render();
  const staleTip = find(tree, `account-name-${acct.key}`).tip;
  assert.match(staleTip, /no newer reading since/);
  assert.doesNotMatch(staleTip, /usage endpoint did not answer/);
  const zeroTip = find(tree, `account-name-${ACCOUNTS[1].key}`).tip;
  assert.match(zeroTip, /Last updated unknown; no newer reading since/);
  assert.doesNotMatch(zeroTip, /\d{4,}d ago/);
  const card = s.accountCard({ dim: "#dim", foreground: "#fg", muted: "#m", raised: "#r", border: "#b" }, ACCOUNTS[1], s.quota[ACCOUNTS[1].key]);
  assert.match(card.map(text).join(" "), /Read time unknown/);
});

test("stale quota reading age propagates to all routing surfaces and stays omitted for fresh or synthetic readings", async () => {
  const now = Math.floor(Date.now() / 1000);
  const staleAt = now - 2 * 3600;
  const freshAt = now - 60;

  // quotaRisk + rankAlternates
  const staleFull = { updated: staleAt, h5: { pct: 95, resets: now + 3600 }, d7: { pct: 30 } };
  const staleRoomy = { updated: staleAt, h5: { pct: 20 }, d7: { pct: 15 } };
  const freshRoomy = { updated: freshAt, h5: { pct: 20 }, d7: { pct: 15 } };
  const syntheticRoomy = { h5: { pct: 20 }, d7: { pct: 15 } };

  const rStale = quotaRisk(staleFull, { now });
  assert.equal(rStale.stale, true);
  assert.equal(rStale.age, "read 2h ago");
  assert.equal(rStale.reason, "is at 95% (5h, read 2h ago)");

  const rFresh = quotaRisk({ ...staleFull, updated: freshAt }, { now });
  assert.equal(rFresh.stale, undefined);
  assert.equal(rFresh.reason, "is at 95% (5h)");

  const rSynth = quotaRisk({ h5: { pct: 95 }, d7: { pct: 30 } }, { now });
  assert.equal(rSynth.stale, undefined);
  assert.equal(rSynth.reason, "is at 95% (5h)");

  const alts = rankAlternates("a", ["a", "b", "c", "d"], { a: staleFull, b: staleRoomy, c: freshRoomy, d: syntheticRoomy }, { now });
  const altB = alts.find((x) => x.key === "b");
  const altC = alts.find((x) => x.key === "c");
  const altD = alts.find((x) => x.key === "d");
  assert.equal(altB.stale, true);
  assert.equal(altB.age, "read 2h ago");
  assert.equal(altB.updated, staleAt);
  assert.equal(altC.stale, undefined);
  assert.equal(altC.age, undefined);
  assert.equal(altD.updated, undefined);
  assert.equal(altD.age, undefined);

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
  dr.close();

  // Sidebar.best toast
  fake.notices.length = 0;
  const sb = new Sidebar();
  sb.quota = { work: staleFull, personal: staleRoomy };
  sb.best("/work/app");
  assert.match(fake.notices.at(-1).body, /read 2h ago/);
});

test("README statusline snapshot script handles all edge cases cleanly", () => {
  const readme = readFileSync(README_PATH, "utf8");
  const idx = readme.indexOf("### Claude statusline snapshots");
  assert.ok(idx !== -1, "README.md has ### Claude statusline snapshots section");
  const after = readme.slice(idx);
  const match = /```sh\n([\s\S]*?)```/.exec(after);
  assert.ok(match, "README.md has a fenced ```sh script block under ### Claude statusline snapshots");
  const script = match[1];

  const homeDir = mkdtempSync(join(tmpdir(), "relevo-sl-home-"));
  const scriptFile = join(homeDir, "relevo-statusline.sh");
  writeFileSync(scriptFile, script, { mode: 0o700 });
  const snapPath = join(homeDir, ".cache", "herdr-relevo", "quota-personal.json");
  const runScript = (args, input = "") => spawnSync("sh", [scriptFile, ...args], {
    input,
    encoding: "utf8",
    env: { ...process.env, HOME: homeDir },
  });

  try {
    // 1. Missing $1 account key exits non-zero with usage on stderr and writes nothing.
    const r1 = runScript([], JSON.stringify({ rate_limits: { five_hour: { used_percentage: 10, resets_at: 2000 } } }));
    assert.notEqual(r1.status, 0);
    assert.match(r1.stderr, /usage/i);
    assert.equal(existsSync(snapPath), false);

    // 2. First write on fresh HOME creates dir + valid 0600 snapshot with Unix-second updated.
    const r2 = runScript(["personal"], JSON.stringify({
      rate_limits: {
        five_hour: { used_percentage: 25, resets_at: 2000 },
        seven_day: { used_percentage: 40, resets_at: 9000 },
      },
    }));
    assert.equal(r2.status, 0, r2.stderr);
    assert.equal(statSync(snapPath).mode & 0o777, 0o600);
    const snap2 = JSON.parse(readFileSync(snapPath, "utf8"));
    assert.ok(Number.isInteger(snap2.updated) && snap2.updated > 1_700_000_000 && snap2.updated < 3_000_000_000);
    assert.equal(snap2.rate_limits.five_hour.used_percentage, 25);
    assert.equal(snap2.rate_limits.seven_day.used_percentage, 40);

    // 3. Corrupt existing snapshot JSON recovers and overwrites with valid snapshot.
    writeFileSync(snapPath, "{not valid json", { mode: 0o600 });
    const r3 = runScript(["personal"], JSON.stringify({
      rate_limits: {
        five_hour: { used_percentage: 30, resets_at: 2000 },
        seven_day: { used_percentage: 40, resets_at: 9000 },
      },
    }));
    assert.equal(r3.status, 0, r3.stderr);
    const snap3 = JSON.parse(readFileSync(snapPath, "utf8"));
    assert.equal(snap3.rate_limits.five_hour.used_percentage, 30);

    // Pin updated to an older timestamp so we can detect unintended rewrites.
    const pinnedAt = 1_700_000_100;
    writeFileSync(snapPath, JSON.stringify({ updated: pinnedAt, rate_limits: snap3.rate_limits }), { mode: 0o600 });

    // 4. Unchanged rate_limits is a no-op preserving updated.
    const r4 = runScript(["personal"], JSON.stringify({ rate_limits: snap3.rate_limits }));
    assert.equal(r4.status, 0, r4.stderr);
    assert.equal(JSON.parse(readFileSync(snapPath, "utf8")).updated, pinnedAt);

    // 5. Same resets_at with lower used_percentage is a no-op preserving higher value & updated.
    const r5 = runScript(["personal"], JSON.stringify({
      rate_limits: {
        five_hour: { used_percentage: 12, resets_at: 2000 },
        seven_day: { used_percentage: 10, resets_at: 9000 },
      },
    }));
    assert.equal(r5.status, 0, r5.stderr);
    const snap5 = JSON.parse(readFileSync(snapPath, "utf8"));
    assert.equal(snap5.updated, pinnedAt);
    assert.equal(snap5.rate_limits.five_hour.used_percentage, 30);

    // 6. Older resets_at is a no-op preserving newer stored window & updated.
    const r6 = runScript(["personal"], JSON.stringify({
      rate_limits: {
        five_hour: { used_percentage: 99, resets_at: 1500 },
        seven_day: { used_percentage: 99, resets_at: 8000 },
      },
    }));
    assert.equal(r6.status, 0, r6.stderr);
    const snap6 = JSON.parse(readFileSync(snapPath, "utf8"));
    assert.equal(snap6.updated, pinnedAt);
    assert.equal(snap6.rate_limits.five_hour.resets_at, 2000);

    // 7. Later resets_at with lower used_percentage writes new window & refreshes updated.
    const r7 = runScript(["personal"], JSON.stringify({
      rate_limits: {
        five_hour: { used_percentage: 5, resets_at: 5000 },
        seven_day: { used_percentage: 40, resets_at: 9000 },
      },
    }));
    assert.equal(r7.status, 0, r7.stderr);
    const snap7 = JSON.parse(readFileSync(snapPath, "utf8"));
    assert.ok(snap7.updated > pinnedAt);
    assert.equal(snap7.rate_limits.five_hour.used_percentage, 5);
    assert.equal(snap7.rate_limits.five_hour.resets_at, 5000);

    // 8. One window absent in incoming JSON keeps stored window while updating present window if newer.
    const r8 = runScript(["personal"], JSON.stringify({
      rate_limits: { five_hour: { used_percentage: 15, resets_at: 5000 } },
    }));
    assert.equal(r8.status, 0, r8.stderr);
    const snap8 = JSON.parse(readFileSync(snapPath, "utf8"));
    assert.equal(snap8.rate_limits.five_hour.used_percentage, 15);
    assert.equal(snap8.rate_limits.seven_day.used_percentage, 40);
    assert.equal(snap8.rate_limits.seven_day.resets_at, 9000);

    // 9. Missing/empty rate_limits is a no-op preserving existing snapshot.
    const pinnedAfter8 = snap8.updated;
    const r9 = runScript(["personal"], JSON.stringify({ model: "opus", rate_limits: {} }));
    assert.equal(r9.status, 0, r9.stderr);
    const snap9 = JSON.parse(readFileSync(snapPath, "utf8"));
    assert.equal(snap9.updated, pinnedAfter8);
    assert.equal(snap9.rate_limits.five_hour.used_percentage, 15);

    // 10. Cache dir created under umask 077 (0700), not world-readable 0755.
    assert.equal(statSync(join(homeDir, ".cache", "herdr-relevo")).mode & 0o777, 0o700);

    // 11. Valid JSON prefix + trailing garbage recovers cleanly instead of wedging forever.
    writeFileSync(snapPath, '{"rate_limits":{"five_hour":{"used_percentage":10}}}GARBAGE', { mode: 0o600 });
    const r11 = runScript(["personal"], JSON.stringify({
      rate_limits: { five_hour: { used_percentage: 22, resets_at: 6000 } },
    }));
    assert.equal(r11.status, 0, r11.stderr);
    const snap11 = JSON.parse(readFileSync(snapPath, "utf8"));
    assert.equal(snap11.rate_limits.five_hour.used_percentage, 22);

    // 12. Two concatenated JSON objects recover cleanly instead of failing --argjson.
    writeFileSync(snapPath, "{}\n{}\n", { mode: 0o600 });
    const r12 = runScript(["personal"], JSON.stringify({
      rate_limits: { five_hour: { used_percentage: 33, resets_at: 7000 } },
    }));
    assert.equal(r12.status, 0, r12.stderr);
    const snap12 = JSON.parse(readFileSync(snapPath, "utf8"));
    assert.equal(snap12.rate_limits.five_hour.used_percentage, 33);

    // 13. Invalid account key (path traversal / spaces / dots) is rejected without writing.
    for (const badKey of ["../escape", "a/b", "my account", "bad.key"]) {
      const rBad = runScript([badKey], JSON.stringify({ rate_limits: { five_hour: { used_percentage: 10, resets_at: 2000 } } }));
      assert.notEqual(rBad.status, 0, `expected failure for key ${badKey}`);
    }

    // 14. Symlink to a directory at snapshot path is refused without dropping temp files inside target dir.
    const targetDir = join(homeDir, "victim-dir");
    mkdirSync(targetDir, { mode: 0o700 });
    const linkPath = join(homeDir, ".cache", "herdr-relevo", "quota-symlinked.json");
    symlinkSync(targetDir, linkPath);
    const rSym = runScript(["symlinked"], JSON.stringify({
      rate_limits: { five_hour: { used_percentage: 44, resets_at: 8000 } },
    }));
    assert.notEqual(rSym.status, 0, "must refuse symlink to directory");
    assert.deepEqual(readdirSync(targetDir), [], "target directory must stay untouched");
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

test("AccountStatus statusItem and itemWidth omit stale duration badge when updated is 0", () => {
  const view = new AccountStatus();
  view.detail = false;
  view.width = 600;
  const acct = ACCOUNTS[0];
  view.quota = { [acct.key]: { updated: 0, h5: { pct: 40 }, d7: { pct: 20 } } };
  const tree = view.render();
  assert.equal(find(tree, `account-status-${acct.key}-age`), null, "updated: 0 must not render ~56-year age badge");
  const wZero = view.itemWidth(acct, { current: acct, narrow: false, roomy: true });
  view.quota = { [acct.key]: { updated: Math.floor(Date.now() / 1000) - 7200, h5: { pct: 40 }, d7: { pct: 20 } } };
  const wStale = view.itemWidth(acct, { current: acct, narrow: false, roomy: true });
  assert.ok(wZero < wStale, "itemWidth should not budget PART.age when updated is 0");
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
