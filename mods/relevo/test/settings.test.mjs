import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, readdir, stat, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as example from "../config.example.js";
import { WRITE_SCRIPT, configuredAccountDialog, configuredQuotaPolling, configuredQuotaStrategy, newer, renderConfig, validate, slug, parseList } from "../lib/settings.js";
import { summarizeDiagnostics } from "../lib/diagnostics.js";
import { QUOTA_NOTICE_CHECKED, QUOTA_NOTICE_FILE, STATUSLINE_DOCS_URL } from "../lib/quota-notice.js";
import { fake, resetFake } from "./fake/herdr.mjs";
import { click, fakeCx, find, flush, text } from "./fake/ui.mjs";

const { Settings } = await import("../settings.js");
const { resetAlertsForTest } = await import("../alerts.js");

beforeEach(resetFake);

const plain = (m) => JSON.parse(JSON.stringify({ ...m }));

async function roundTrip(config) {
  const dir = await mkdtemp(join(tmpdir(), "relevo-settings-"));
  try {
    const file = join(dir, "config.mjs");
    await writeFile(file, renderConfig(config));
    return plain(await import(pathToFileURL(file).href));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("renderConfig: the example's values import back unchanged", async () => {
  assert.deepEqual(await roundTrip(plain(example)), plain(example));
});

test("renderConfig: odd strings survive and long entries wrap under 130 columns", async () => {
  const c = plain(example);
  c.ACCOUNTS[0].launcher = `say "hi" \\ 'there' $HOME \`x\` ${"z".repeat(140)}`;
  c.ACCOUNTS[1].label = "Trabajo — ñandú";
  c.CONTEXTS[1].orgs = Array.from({ length: 30 }, (_, i) => `org-${i}`);
  c.FALLBACK = Array.from({ length: 2 }, () => "personal");
  assert.deepEqual(await roundTrip(c), c);
  const lines = renderConfig(plain(example)).split("\n");
  assert.ok(lines.every((l) => l.length <= 130));
  assert.equal(lines.filter((l) => l.startsWith("export const ")).length, 16);
});

test("renderConfig: what Settings doesn't edit is written back, with its note", async () => {
  const c = { ...plain(example), RUN_MUST_FIX: "minor", RUN_CODEX_MODEL: "gpt-x", REPO_RUNS: { "acme/api": { branchPattern: "feat/{slug}", setupCommand: "npm ci" } }, MY_LIST: ["a", "b"], MY_MAP: { a: 1 }, MY_FLAG: false };
  assert.deepEqual(await roundTrip({ ...c, helper: () => 1, MISSING: undefined }), c);
  const text = renderConfig(c);
  assert.match(text, /\/\/ A run's reviewer sends the work back only for findings at this level or above[^\n]*\nexport const RUN_MUST_FIX = "minor";/);
  assert.match(text, /\/\/ Optional model for a run's Codex agent \(unset: Codex's own default\)\.\nexport const RUN_CODEX_MODEL = "gpt-x";/);
  assert.match(text, /owner\/repo[^\n]*\n\/\/ setupCommand and acceptCommand only apply to "owner\/repo" or exact absolute-path keys/);
});

test("validate: the example is valid", () => {
  assert.deepEqual(validate(plain(example)), []);
});

const broken = (edit) => {
  const c = plain(example);
  edit(c);
  return validate(c).map((e) => e.at);
};

test("validate: catches each rule", () => {
  assert.ok(broken((c) => { c.ACCOUNTS = []; }).includes("accounts"));
  for (const field of ["key", "label", "letter", "launcher", "claudeDir", "bg", "fg"]) {
    assert.ok(broken((c) => { c.ACCOUNTS[1][field] = ""; }).includes(`accounts.1.${field}`), field);
  }
  assert.ok(broken((c) => { c.ACCOUNTS[1].key = "personal"; }).includes("accounts.1.key"));
  assert.ok(broken((c) => { c.ACCOUNTS[1].key = "codex"; }).includes("accounts.1.key"));
  assert.ok(broken((c) => { c.ACCOUNTS[1].key = "a/b"; }).includes("accounts.1.key"));
  assert.ok(broken((c) => { c.ACCOUNTS[0].bg = "green"; }).includes("accounts.0.bg"));
  assert.ok(broken((c) => { c.ACCOUNTS[0].fg = "#12345"; }).includes("accounts.0.fg"));
  assert.ok(broken((c) => { c.ACCOUNTS[0].letter = "ABC"; }).includes("accounts.0.letter"));
  assert.ok(broken((c) => { c.REPLIES = ["Continue", "Continue"]; }).includes("replies"));
  assert.ok(broken((c) => { c.CODEX.launcher = " "; }).includes("codex.launcher"));
  assert.ok(broken((c) => { c.CONTEXTS = []; }).includes("contexts"));
  assert.ok(broken((c) => { c.CONTEXTS[1].label = ""; }).includes("contexts.1.label"));
  assert.ok(broken((c) => { c.CONTEXTS[1].key = "personal"; }).includes("contexts.1.label"));
  assert.ok(broken((c) => { c.CONTEXTS[0].orgs = ["acme"]; }).includes("contexts.0.orgs"));
  assert.ok(broken((c) => { c.CONTEXTS[1].account = "nobody"; }).includes("contexts.1.account"));
  assert.ok(broken((c) => { c.FALLBACK = ["personal", "nobody"]; }).includes("fallback"));
  assert.ok(broken((c) => { c.FALLBACK = ["personal", "personal"]; }).includes("fallback"));
  assert.ok(broken((c) => { c.REPOS_ROOT = ""; }).includes("reposRoot"));
  assert.ok(broken((c) => { c.REPOS_ROOT = "/home/me/code"; }).includes("reposRoot"));
  assert.ok(broken((c) => { c.REPOS_ROOT = "~/code"; }).includes("reposRoot"));
  assert.ok(broken((c) => { c.BACKUPS_ROOT = "/tmp/x"; }).includes("backupsRoot"));
  assert.ok(!broken((c) => { delete c.BACKUPS_ROOT; }).includes("backupsRoot"));
  assert.ok(broken((c) => { c.SKILLS.fix = ""; }).includes("skills.fix"));
  assert.ok(broken((c) => { delete c.SKILLS.comments; }).includes("skills"));
  assert.ok(broken((c) => { c.REVIEW_OWNERS = ["@me", "a b"]; }).includes("reviewOwners"));
  assert.ok(!broken((c) => { c.REVIEW_OWNERS = []; }).includes("reviewOwners"));
  assert.ok(broken((c) => { c.QUOTA_POLLING = "auto"; }).includes("quotaPolling"));
  assert.ok(!broken((c) => { delete c.QUOTA_POLLING; }).includes("quotaPolling"));
  assert.ok(!broken((c) => { c.QUOTA_POLLING = null; }).includes("quotaPolling"));
  assert.ok(!broken((c) => { c.QUOTA_POLLING = "passive"; }).includes("quotaPolling"));
  assert.ok(!broken((c) => { c.QUOTA_POLLING = "direct"; }).includes("quotaPolling"));
  assert.ok(!broken((c) => { c.FIX_AGENT_LABELS = []; }).includes("fixAgentLabels"));
  assert.ok(broken((c) => { c.FIX_AGENT_LABELS = "claude-pr-steward-watching"; }).includes("fixAgentLabels"));
  assert.ok(broken((c) => { c.FIX_AGENT_LABELS = ["  "]; }).includes("fixAgentLabels"));
  assert.ok(broken((c) => { c.QUOTA_STRATEGY = "random"; }).includes("quotaStrategy"));
  assert.ok(!broken((c) => { delete c.QUOTA_STRATEGY; }).includes("quotaStrategy"));
  assert.ok(!broken((c) => { c.QUOTA_STRATEGY = null; }).includes("quotaStrategy"));
  assert.ok(!broken((c) => { c.QUOTA_STRATEGY = "least-used"; }).includes("quotaStrategy"));
  assert.ok(!broken((c) => { c.QUOTA_STRATEGY = "expiring-first"; }).includes("quotaStrategy"));
  assert.ok(!broken((c) => { c.QUOTA_STRATEGY = "wait-for-reset"; }).includes("quotaStrategy"));
  assert.ok(broken((c) => { c.ALERTS_VIA = "growl"; }).includes("alertsVia"));
  assert.ok(!broken((c) => { delete c.ALERTS_VIA; }).includes("alertsVia"));
  assert.ok(!broken((c) => { c.ALERTS_VIA = "terminal-notifier"; }).includes("alertsVia"));
  assert.ok(broken((c) => { c.HANDOFF_ACCOUNT_DIALOG = "always"; }).includes("handoffAccountDialog"));
  assert.ok(!broken((c) => { delete c.HANDOFF_ACCOUNT_DIALOG; }).includes("handoffAccountDialog"));
  assert.ok(!broken((c) => { c.HANDOFF_ACCOUNT_DIALOG = null; }).includes("handoffAccountDialog"));
  assert.ok(!broken((c) => { c.HANDOFF_ACCOUNT_DIALOG = "ask"; }).includes("handoffAccountDialog"));
  assert.ok(!broken((c) => { c.HANDOFF_ACCOUNT_DIALOG = "skip"; }).includes("handoffAccountDialog"));
  // CODEX_ACCOUNTS validation: unique keys, unique normalized homes, safe/TOML-clean homes, launcher-vs-home mismatch, empty when USE_CODEX !== false, contexts[].codexAccount.
  assert.ok(broken((c) => { c.CODEX_ACCOUNTS = []; c.USE_CODEX = true; }).includes("codex"));
  assert.deepEqual(broken((c) => { c.CODEX_ACCOUNTS = []; c.USE_CODEX = false; }), []);
  assert.ok(broken((c) => {
    delete c.CODEX;
    c.CODEX_ACCOUNTS = [
      { key: "cx-a", label: "A", letter: "A", launcher: "codex", home: ".codex" },
      { key: "cx-b", label: "B", letter: "B", launcher: "codex", home: "~/.codex/" },
    ];
  }).includes("codex.1.home"));
  assert.ok(broken((c) => {
    delete c.CODEX;
    c.CODEX_ACCOUNTS = [{ key: "personal", label: "Dup", letter: "D", launcher: "codex", home: ".codex" }];
  }).includes("codex.0.key"));
  for (const badHome of ["/etc/codex", "../outside", 'a"b', "a\\b", ".codex(work)", ".codex[1]", ".codex*"]) {
    assert.ok(broken((c) => {
      delete c.CODEX;
      c.CODEX_ACCOUNTS = [{ key: "cx-bad", label: "Bad", letter: "B", launcher: "codex", home: badHome }];
    }).includes("codex.0.home"), badHome);
  }
  assert.ok(broken((c) => {
    delete c.CODEX;
    c.CODEX_ACCOUNTS = [{ key: "cx-m", label: "Mismatch", letter: "M", launcher: "CODEX_HOME=$HOME/.codex-a codex", home: ".codex-b" }];
  }).includes("codex.0.home"));
  assert.ok(broken((c) => { c.CONTEXTS[1].codexAccount = "no-such-codex"; }).includes("contexts.1.codexAccount"));
  assert.deepEqual(broken((c) => {
    delete c.CODEX;
    c.CODEX_ACCOUNTS = [
      { key: "cx-p", label: "Personal", letter: "P", launcher: "codex", home: ".codex" },
      { key: "cx-w", label: "Work", letter: "W", launcher: "codex -p work", home: ".codex-work" },
    ];
    c.CONTEXTS[1].codexAccount = "cx-w";
  }), []);
});

test("slug and parseList", () => {
  assert.equal(slug("  Client Work — Ñu! "), "client-work-nu");
  assert.deepEqual(parseList(" a, b,, c ,"), ["a", "b", "c"]);
});

test("WRITE_SCRIPT: replaces the file in one rename, text passed as argv", async () => {
  const dir = await mkdtemp(join(tmpdir(), "relevo-write-"));
  try {
    const file = join(dir, "config.js"), text = "x $(touch pwned) `y` \"z\" %s\n";
    await writeFile(file, "old");
    execFileSync("sh", ["-c", WRITE_SCRIPT, "sh", file, text]);
    assert.equal(await readFile(file, "utf8"), text);
    assert.deepEqual(await readdir(dir), ["config.js"]);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("WRITE_SCRIPT: writes the panels before the config, and the config even when they can't be", async () => {
  const dir = await mkdtemp(join(tmpdir(), "relevo-write-"));
  try {
    const file = join(dir, "config.js"), panels = join(dir, "install", "panels.json");
    execFileSync("sh", ["-c", WRITE_SCRIPT, "sh", file, "one", panels, "on"]);
    assert.deepEqual([await readFile(file, "utf8"), await readFile(panels, "utf8")], ["one", "on"]);
    execFileSync("sh", ["-c", WRITE_SCRIPT, "sh", file, "two", dir, "on"]);
    assert.equal(await readFile(file, "utf8"), "two");
    assert.throws(() => execFileSync("sh", ["-c", WRITE_SCRIPT, "sh", dir, "three", panels, "off"], { stdio: "ignore" }));
    assert.equal(await readFile(panels, "utf8"), "off", "first, before the config is tried");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("newer: compares x.y.z numerically, and anything else is never newer", () => {
  assert.equal(newer("0.15.10", "0.15.9"), true);
  assert.equal(newer("v1.0.0", "0.99.99"), true);
  assert.equal(newer("0.15.2", "0.15.2"), false);
  assert.equal(newer("0.15.1", "0.15.2"), false);
  assert.equal(newer(null, "0.15.2"), false);
  assert.equal(newer("0.16.0-rc.1", "0.15.2"), false);
});

test("renderConfig: unset QUOTA_POLLING is omitted while explicit passive or direct is written", async () => {
  assert.equal(configuredQuotaPolling({}), null);
  assert.equal(configuredQuotaPolling({ QUOTA_POLLING: undefined }), null);
  assert.equal(configuredQuotaPolling({ QUOTA_POLLING: null }), null);
  assert.equal(configuredQuotaPolling({ QUOTA_POLLING: "passive" }), "passive");
  assert.equal(configuredQuotaPolling({ QUOTA_POLLING: "direct" }), "direct");

  const unset = plain(example);
  delete unset.QUOTA_POLLING;
  const unsetText = renderConfig(unset);
  assert.equal(unsetText.includes("QUOTA_POLLING"), false);
  const unsetImported = await roundTrip(unset);
  assert.equal("QUOTA_POLLING" in unsetImported, false);

  const nullMode = { ...unset, QUOTA_POLLING: null };
  assert.equal(renderConfig(nullMode).includes("QUOTA_POLLING"), false);

  for (const mode of ["passive", "direct"]) {
    const chosen = { ...unset, QUOTA_POLLING: mode };
    const rendered = renderConfig(chosen);
    assert.match(rendered, new RegExp(`export const QUOTA_POLLING = "${mode}";`));
    assert.equal((await roundTrip(chosen)).QUOTA_POLLING, mode);
  }
});

test("Settings UI: unset QUOTA_POLLING shows neither option selected with notice and omits it on unrelated save", async () => {
  const unset = plain(example);
  delete unset.QUOTA_POLLING;
  let written = null;
  fake.exec = (cmd, args) => {
    if (cmd === "sh" && args[1] === WRITE_SCRIPT) written = args[4];
    return { code: 0, stdout: "", stderr: "" };
  };

  const s = new Settings(), cx = fakeCx();
  s.init({ config: unset }, cx);
  assert.equal(s.quotaPolling, null);

  const initial = s.render();
  assert.equal(find(initial, "settings-quota-polling-passive").fill, null);
  assert.equal(find(initial, "settings-quota-polling-direct").fill, null);
  assert.equal(
    text(find(initial, "settings-quota-polling-notice")),
    "Relevo now uses Passive mode by default (statusline snapshots, no login reads). Choose Passive or Direct to save your preference.",
  );

  // Edit an unrelated setting and save without picking a quota mode.
  s.backupsRoot.set_value("custom-backups");
  click(find(initial, "settings-save"), cx);
  await flush();
  assert.ok(written, "config.js was written");
  assert.match(written, /export const BACKUPS_ROOT = "custom-backups";/);
  assert.equal(written.includes("QUOTA_POLLING"), false);
  s.close();
});

test("Settings UI: Alerts chooses terminal-notifier, says when it is missing, and stays unset until chosen", async () => {
  for (const installed of [true, false]) {
    resetFake();
    const unset = plain(example);
    delete unset.ALERTS_VIA;
    let written = null;
    fake.exec = (cmd, args) => {
      if (cmd === "sh" && args[1] === WRITE_SCRIPT) written = args[4];
      const stdout = args.join(" ").includes("command -v terminal-notifier") && installed ? "/opt/bin/terminal-notifier\n\n" : "";
      return { code: 0, stdout, stderr: "" };
    };
    const s = new Settings(), cx = fakeCx();
    s.init({ config: unset }, cx);
    await flush();
    assert.equal(find(s.render(), "settings-alerts-missing"), null);
    click(find(s.render(), "settings-save"), cx);
    await flush();
    assert.equal(written.includes("ALERTS_VIA"), false);
    s.saving = false;
    click(find(s.render(), "settings-alerts-via-terminal-notifier"), cx);
    const missing = find(s.render(), "settings-alerts-missing");
    assert.equal(missing && text(missing), installed ? null : "terminal-notifier is not installed: alerts still show, but a click on one doesn't open the agent.");
    click(find(s.render(), "settings-save"), cx);
    await flush();
    assert.match(written, /export const ALERTS_VIA = "terminal-notifier";/);
    s.close();
    resetAlertsForTest();
  }
  resetFake();
  fake.window = { platform: "linux", active: true };
  const s = new Settings();
  s.init({ config: plain(example) }, fakeCx());
  assert.equal(find(s.render(), "settings-alerts"), null, "neither program exists outside macOS");
  s.close();
});

test("Settings UI: Save starts its only program at once, and holds Esc and Cancel until it ends", async () => {
  let end, writes = 0;
  fake.exec = (cmd, args) => {
    if (cmd !== "sh" || args[1] !== WRITE_SCRIPT) return { code: 0, stdout: "", stderr: "" };
    writes += 1;
    return new Promise((resolve) => { end = () => resolve({ code: 1, stdout: "", stderr: "disk full" }); });
  };
  const s = new Settings(), cx = fakeCx();
  s.init({ config: plain(example) }, cx);
  const esc = () => { let kept = false; s.key({ key: "escape", modifiers: {} }, { ...cx, stop_propagation: () => { kept = true; } }); return kept; };
  assert.equal(esc(), false, "Herdr closes it");
  s.key({ key: "s", modifiers: { platform: true } }, { ...cx, spawn: () => {} });
  assert.equal(writes, 1, "started even if the view's tasks never run");
  assert.equal(esc(), true);
  assert.equal(find(s.render(), "settings-cancel").isDisabled, true);
  s.saving = false;
  s.save(cx);
  await flush();
  end();
  await flush();
  assert.deepEqual([esc(), s.errors[0].message], [false, "disk full"]);
  s.close();
});

test("Settings UI: choosing Passive saves in one click, while choosing Direct requires explicit click confirmation", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  // Choosing Passive from unset saves immediately.
  resetFake();
  const unset = plain(example);
  delete unset.QUOTA_POLLING;
  let written = null;
  fake.exec = (cmd, args) => {
    if (cmd === "sh" && args[1] === WRITE_SCRIPT) written = args;
    return { code: 0, stdout: "", stderr: "" };
  };
  const sp = new Settings(), cxp = fakeCx();
  sp.init({ config: unset }, cxp);
  const beforeP = sp.render();
  assert.ok(find(beforeP, "settings-quota-polling-notice"));
  click(find(beforeP, "settings-quota-polling-passive"), cxp);
  assert.equal(sp.quotaPolling, "passive");
  const afterP = sp.render();
  assert.equal(find(afterP, "settings-quota-polling-passive").fill, "#selected");
  assert.equal(find(afterP, "settings-quota-polling-direct").fill, null);
  assert.equal(find(afterP, "settings-quota-polling-notice"), null);
  assert.equal(find(afterP, "settings-quota-direct-warning"), null);
  click(find(afterP, "settings-save"), cxp);
  await flush();
  assert.ok(written, "config.js was written");
  assert.match(written[4], /export const QUOTA_POLLING = "passive";/);
  assert.equal(written.includes(`/home/test/.config/herdr-app/${QUOTA_NOTICE_FILE}`), false);
  sp.close();

  // Choosing Direct from unset shows warning, arms on first Save, ignores keyboard confirm, and writes quota-notice.json on click.
  resetFake();
  written = null;
  fake.exec = (cmd, args) => {
    if (cmd === "sh" && args[1] === WRITE_SCRIPT) written = args;
    return { code: 0, stdout: "", stderr: "" };
  };
  const s = new Settings(), cx = fakeCx();
  s.init({ config: unset }, cx);
  click(find(s.render(), "settings-quota-polling-direct"), cx);
  assert.equal(s.quotaPolling, "direct");
  const directView = s.render();
  assert.equal(find(directView, "settings-quota-polling-direct").fill, "#selected");
  assert.equal(find(directView, "settings-quota-polling-notice"), null);
  assert.ok(find(directView, "settings-quota-direct-warning"), "disclosure banner shown when Direct selected");
  assert.match(text(find(directView, "settings-quota-direct-warning")), /OAuth token from macOS Keychain \(and/);
  fake.window = { ...fake.window, platform: "linux" };
  assert.match(text(find(s.render(), "settings-quota-direct-warning")), /OAuth token from its \.credentials\.json \(and/);
  fake.window = { ...fake.window, platform: "macos" };
  assert.equal(text(find(directView, "settings-save")), "Save");

  // First click arms confirmation without writing.
  click(find(directView, "settings-save"), cx);
  await flush();
  assert.equal(written, null);
  const armed = s.render();
  assert.equal(text(find(armed, "settings-save")), "Confirm Direct & Save");

  // The second half of a double click doesn't confirm.
  t.mock.timers.tick(300);
  click(find(armed, "settings-save"), cx);
  await flush();
  assert.equal(written, null);
  t.mock.timers.tick(1000);

  // Keyboard Cmd+S and Enter submit twice must NOT complete Direct confirmation.
  const cmdS = () => s.key({ key: "s", modifiers: { platform: true } }, cx);
  cmdS();
  cmdS();
  s.backupsRoot.emit?.("submit", {}, cx);
  s.save(cx);
  s.save(cx);
  await flush();
  assert.equal(written, null, "keyboard save never completes Direct confirmation");

  // Switching back to Passive cancels confirmation and saves in 1 click.
  click(find(armed, "settings-quota-polling-passive"), cx);
  assert.equal(s.confirmingDirect, false);
  assert.equal(text(find(s.render(), "settings-save")), "Save");

  // Switch back to Direct, arm via Cmd+S, then click Confirm Direct & Save.
  click(find(s.render(), "settings-quota-polling-direct"), cx);
  cmdS();
  assert.equal(s.confirmingDirect, true);
  t.mock.timers.tick(1000);
  assert.equal(written, null);
  click(find(s.render(), "settings-save"), cx);
  await flush();
  assert.ok(written, "clicking Confirm Direct & Save writes config.js");
  assert.match(written[4], /export const QUOTA_POLLING = "direct";/);
  const noticeIdx = written.indexOf(`/home/test/.config/herdr-app/${QUOTA_NOTICE_FILE}`);
  assert.ok(noticeIdx >= 5, "quota-notice.json passed as sidecar");
  const rec = JSON.parse(written[noticeIdx + 1]);
  assert.equal(rec.directConfirmed, true);
  assert.equal(rec.directNoticeShown, true);
  assert.equal(rec.migratedNoticeShown, true);
  assert.equal(fake.stored[QUOTA_NOTICE_CHECKED], "direct");
  s.close();
});

test("Settings UI: existing Direct config shows disclosure, saves unrelated changes in one click, and does not stamp directConfirmed", async () => {
  const existingDirect = { ...plain(example), QUOTA_POLLING: "direct" };
  let written = null;
  fake.exec = (cmd, args) => {
    if (cmd === "sh" && args[1] === WRITE_SCRIPT) written = args;
    return { code: 0, stdout: "", stderr: "" };
  };
  const s = new Settings(), cx = fakeCx();
  s.init({ config: existingDirect }, cx);
  const view = s.render();
  assert.ok(find(view, "settings-quota-direct-warning"), "disclosure still shown for existing Direct config");
  assert.equal(text(find(view, "settings-save")), "Save");

  s.backupsRoot.set_value("my-backups");
  click(find(view, "settings-save"), cx);
  await flush();
  assert.ok(written, "saves in one click");
  assert.match(written[4], /export const BACKUPS_ROOT = "my-backups";/);
  assert.equal(written.includes(`/home/test/.config/herdr-app/${QUOTA_NOTICE_FILE}`), false);
  s.close();
});

test("Settings UI: missing statusline snapshots show setup notice with link in Passive/unset mode and hide in Direct or when ready", async () => {
  const unset = plain(example);
  delete unset.QUOTA_POLLING;
  const s = new Settings(), cx = fakeCx();
  s.init({ config: unset }, cx);
  await flush();
  const view = s.render();
  const notice = find(view, "settings-quota-statusline-notice");
  assert.ok(notice, "statusline notice shown when snapshots missing");
  assert.match(text(notice), /Personal/);
  const stepsBtn = find(view, "settings-statusline-steps");
  assert.ok(stepsBtn, "Setup steps button rendered");
  click(stepsBtn, cx);
  assert.ok(fake.execs.some((line) => line === `open ${STATUSLINE_DOCS_URL}`));

  // Switching to Direct hides the statusline notice.
  click(find(view, "settings-quota-polling-direct"), cx);
  assert.equal(find(s.render(), "settings-quota-statusline-notice"), null);
  s.close();

  // When all Claude accounts have valid snapshots, the notice is hidden in Passive mode too.
  resetFake();
  const snap = JSON.stringify({ updated: Math.floor(Date.now() / 1000) - 60, rate_limits: { five_hour: { used_percentage: 20 } } });
  fake.files["/home/test/.cache/herdr-relevo/quota-personal.json"] = snap;
  fake.files["/home/test/.cache/herdr-relevo/quota-work.json"] = snap;
  const s2 = new Settings(), cx2 = fakeCx();
  s2.init({ config: plain(example) }, cx2);
  await flush();
  assert.equal(find(s2.render(), "settings-quota-statusline-notice"), null);
  s2.close();
});

test("WRITE_SCRIPT: records the notice only after the config is saved, with or without panels", async () => {
  const dir = await mkdtemp(join(tmpdir(), "relevo-write-notice-"));
  const cfg = join(dir, "config.js"), panels = join(dir, "install", "panels.json"), notice = join(dir, "install", "quota-notice.json");
  const write = (...args) => execFileSync("sh", ["-c", WRITE_SCRIPT, "sh", ...args], { stdio: "ignore" });
  const read = (...files) => Promise.all(files.map((f) => readFile(f, "utf8")));
  try {
    write(cfg, "cfg-1", panels, "pan-1", notice, "not-1");
    assert.deepEqual(await read(cfg, panels, notice), ["cfg-1", "pan-1", "not-1"]);
    write(cfg, "cfg-2", "", "", notice, "not-2");
    assert.deepEqual(await read(cfg, panels, notice), ["cfg-2", "pan-1", "not-2"]);
    write(cfg, "cfg-3", "", "", dir, "bad");
    assert.deepEqual(await read(cfg), ["cfg-3"]);
    assert.throws(() => write(dir, "cfg-4", panels, "pan-4", notice, "not-4"));
    assert.deepEqual(await read(notice), ["not-2"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Settings UI: a Direct save that fails leaves the startup notice free to show", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const unset = plain(example);
  delete unset.QUOTA_POLLING;
  fake.stored[QUOTA_NOTICE_CHECKED] = "unset";
  fake.exec = (cmd, args) => (cmd === "sh" && args[1] === WRITE_SCRIPT ? { code: 1, stdout: "", stderr: "config.js is a symlink or a folder" } : { code: 0, stdout: "", stderr: "" });
  const s = new Settings(), cx = fakeCx();
  s.init({ config: unset }, cx);
  click(find(s.render(), "settings-quota-polling-direct"), cx);
  click(find(s.render(), "settings-save"), cx);
  t.mock.timers.tick(1000);
  click(find(s.render(), "settings-save"), cx);
  await flush();
  assert.match(s.errors[0].message, /symlink/);
  assert.equal(fake.stored[QUOTA_NOTICE_CHECKED], "unset");
  s.close();
});

test("summarizeDiagnostics warns on passive quotas when statusline is not ready even if live === total", () => {
  const accounts = [{ key: "personal" }, { key: "work" }];
  const quotas = { personal: { h5: { pct: 10 } }, work: { h5: { pct: 20 } } };
  const missing = summarizeDiagnostics({
    accounts, quotas, quotaMode: "passive",
    statusline: { ready: false, missing: ["Personal"], unverified: [] },
  }).find((r) => r.id === "quotas");
  assert.equal(missing.status, "warn");
  assert.match(missing.detail, /statusline not set up/);

  const waiting = summarizeDiagnostics({
    accounts, quotas, quotaMode: "passive",
    statusline: { ready: false, missing: [], unverified: ["Work"] },
  }).find((r) => r.id === "quotas");
  assert.equal(waiting.status, "warn");
  assert.match(waiting.detail, /waiting for statusline snapshot/);

  const ok = summarizeDiagnostics({
    accounts, quotas, quotaMode: "passive",
    statusline: { ready: true, missing: [], unverified: [] },
  }).find((r) => r.id === "quotas");
  assert.equal(ok.status, "ok");
  assert.doesNotMatch(ok.detail, /statusline/);
});

test("Settings UI: hand-edited invalid QUOTA_POLLING normalizes to unset and unrelated overlay props do not override config", () => {
  resetFake();
  const edited = { ...plain(example), QUOTA_POLLING: "auto" };
  const s = new Settings(), cx = fakeCx();
  s.init({ config: edited }, cx);
  assert.equal(s.quotaPolling, null);
  assert.ok(find(s.render(), "settings-quota-polling-notice"));
  s.close();

  const s2 = new Settings(), cx2 = fakeCx();
  s2.init({ config: "unrelated-prop" }, cx2);
  assert.ok(s2.accounts.length > 0, "falls back to real config when overlay prop is not a config shape");
  s2.close();
});

test("Settings UI: a hand-edited FIX_AGENT_LABELS that is not a list blocks the save and is shown", async () => {
  let written = null;
  fake.exec = (cmd, args) => {
    if (cmd === "sh" && args[1] === WRITE_SCRIPT) written = args[4];
    return { code: 0, stdout: "", stderr: "" };
  };
  const s = new Settings(), cx = fakeCx();
  s.init({ config: { ...plain(example), FIX_AGENT_LABELS: "my-bot-watching" } }, cx);
  click(find(s.render(), "settings-save"), cx);
  await flush();
  assert.equal(written, null);
  assert.match(text(find(s.render(), "settings-reviews-error-0")), /Fix agent labels/);
  s.close();
});

test("renderConfig: unset QUOTA_STRATEGY is omitted while least-used, expiring-first, and wait-for-reset round-trip", async () => {
  assert.equal(configuredQuotaStrategy({}), null);
  assert.equal(configuredQuotaStrategy({ QUOTA_STRATEGY: null }), null);
  assert.equal(configuredQuotaStrategy({ QUOTA_STRATEGY: "bogus" }), null);
  assert.equal(configuredQuotaStrategy({ QUOTA_STRATEGY: "least-used" }), "least-used");
  assert.equal(configuredQuotaStrategy({ QUOTA_STRATEGY: "expiring-first" }), "expiring-first");
  assert.equal(configuredQuotaStrategy({ QUOTA_STRATEGY: "wait-for-reset" }), "wait-for-reset");

  const unset = plain(example);
  delete unset.QUOTA_STRATEGY;
  assert.equal(renderConfig(unset).includes("QUOTA_STRATEGY"), false);
  assert.equal("QUOTA_STRATEGY" in (await roundTrip(unset)), false);

  for (const strategy of ["least-used", "expiring-first", "wait-for-reset"]) {
    const chosen = { ...unset, QUOTA_STRATEGY: strategy };
    const rendered = renderConfig(chosen);
    assert.match(rendered, new RegExp(`export const QUOTA_STRATEGY = "${strategy}";`));
    assert.equal((await roundTrip(chosen)).QUOTA_STRATEGY, strategy);
  }
});

test("Settings UI: Quota routing toggle preserves unset on unrelated save and persists explicit choice", async () => {
  const unset = plain(example);
  delete unset.QUOTA_STRATEGY;
  let written = null;
  fake.exec = (cmd, args) => {
    if (cmd === "sh" && args[1] === WRITE_SCRIPT) written = args[4];
    return { code: 0, stdout: "", stderr: "" };
  };

  const s = new Settings(), cx = fakeCx();
  s.init({ config: unset }, cx);
  assert.equal(s.quotaStrategy, null);
  const initial = s.render();
  assert.equal(find(initial, "settings-quota-strategy-least-used").fill, "#selected");
  assert.equal(find(initial, "settings-quota-strategy-expiring-first").fill, null);

  s.backupsRoot.set_value("custom-backups");
  click(find(initial, "settings-save"), cx);
  await flush();
  assert.ok(written);
  assert.equal(written.includes("QUOTA_STRATEGY"), false);
  s.close();

  resetFake();
  written = null;
  fake.exec = (cmd, args) => {
    if (cmd === "sh" && args[1] === WRITE_SCRIPT) written = args[4];
    return { code: 0, stdout: "", stderr: "" };
  };
  const s2 = new Settings(), cx2 = fakeCx();
  s2.init({ config: unset }, cx2);
  click(find(s2.render(), "settings-quota-strategy-expiring-first"), cx2);
  assert.equal(s2.quotaStrategy, "expiring-first");
  const after = s2.render();
  assert.equal(find(after, "settings-quota-strategy-expiring-first").fill, "#selected");
  assert.equal(find(after, "settings-quota-strategy-least-used").fill, null);
  click(find(after, "settings-save"), cx2);
  await flush();
  assert.match(written, /export const QUOTA_STRATEGY = "expiring-first";/);
  s2.close();

  resetFake();
  written = null;
  fake.exec = (cmd, args) => {
    if (cmd === "sh" && args[1] === WRITE_SCRIPT) written = args[4];
    return { code: 0, stdout: "", stderr: "" };
  };
  const s3 = new Settings(), cx3 = fakeCx();
  s3.init({ config: unset }, cx3);
  click(find(s3.render(), "settings-quota-strategy-wait-for-reset"), cx3);
  assert.equal(s3.quotaStrategy, "wait-for-reset");
  const afterWait = s3.render();
  assert.equal(find(afterWait, "settings-quota-strategy-wait-for-reset").fill, "#selected");
  assert.equal(find(afterWait, "settings-quota-strategy-least-used").fill, null);
  click(find(afterWait, "settings-save"), cx3);
  await flush();
  assert.match(written, /export const QUOTA_STRATEGY = "wait-for-reset";/);
  s3.close();
});

test("renderConfig: unset HANDOFF_ACCOUNT_DIALOG is omitted while ask and skip round-trip under 130 cols", async () => {
  assert.equal(configuredAccountDialog({}), null);
  assert.equal(configuredAccountDialog({ HANDOFF_ACCOUNT_DIALOG: null }), null);
  assert.equal(configuredAccountDialog({ HANDOFF_ACCOUNT_DIALOG: "bogus" }), null);
  assert.equal(configuredAccountDialog({ HANDOFF_ACCOUNT_DIALOG: "ask" }), "ask");
  assert.equal(configuredAccountDialog({ HANDOFF_ACCOUNT_DIALOG: "skip" }), "skip");

  const unset = plain(example);
  delete unset.HANDOFF_ACCOUNT_DIALOG;
  assert.equal(renderConfig(unset).includes("HANDOFF_ACCOUNT_DIALOG"), false);
  assert.equal("HANDOFF_ACCOUNT_DIALOG" in (await roundTrip(unset)), false);

  for (const mode of ["ask", "skip"]) {
    const chosen = { ...unset, HANDOFF_ACCOUNT_DIALOG: mode };
    const rendered = renderConfig(chosen);
    assert.ok(rendered.split("\n").every((l) => l.length <= 130), `rendered ${mode} exceeds 130 cols`);
    assert.match(rendered, new RegExp(`export const HANDOFF_ACCOUNT_DIALOG = "${mode}";`));
    assert.equal((await roundTrip(chosen)).HANDOFF_ACCOUNT_DIALOG, mode);
  }
});

test("Settings UI: Account prompt preserves unset on unrelated save and persists ask or skip", async () => {
  const unset = plain(example);
  delete unset.HANDOFF_ACCOUNT_DIALOG;
  let written = null;
  fake.exec = (cmd, args) => {
    if (cmd === "sh" && args[1] === WRITE_SCRIPT) written = args[4];
    return { code: 0, stdout: "", stderr: "" };
  };

  const s = new Settings(), cx = fakeCx();
  s.init({ config: unset }, cx);
  assert.equal(s.handoffAccountDialog, null);
  const initial = s.render();
  assert.equal(find(initial, "settings-account-dialog-ask").fill, null);
  assert.equal(find(initial, "settings-account-dialog-skip").fill, null);

  s.backupsRoot.set_value("custom-backups");
  click(find(initial, "settings-save"), cx);
  await flush();
  assert.ok(written);
  assert.equal(written.includes("HANDOFF_ACCOUNT_DIALOG"), false);
  s.close();

  for (const mode of ["ask", "skip"]) {
    resetFake();
    written = null;
    fake.exec = (cmd, args) => {
      if (cmd === "sh" && args[1] === WRITE_SCRIPT) written = args[4];
      return { code: 0, stdout: "", stderr: "" };
    };
    const s2 = new Settings(), cx2 = fakeCx();
    s2.init({ config: unset }, cx2);
    click(find(s2.render(), `settings-account-dialog-${mode}`), cx2);
    assert.equal(s2.handoffAccountDialog, mode);
    const after = s2.render();
    const other = mode === "ask" ? "skip" : "ask";
    assert.equal(find(after, `settings-account-dialog-${mode}`).fill, "#selected");
    assert.equal(find(after, `settings-account-dialog-${other}`).fill, null);
    click(find(after, "settings-save"), cx2);
    await flush();
    assert.match(written, new RegExp(`export const HANDOFF_ACCOUNT_DIALOG = "${mode}";`));
    s2.close();
  }
});

test("Settings UI: switching to expiring-first shows a one-time notice, hidden when already configured", () => {
  for (const initialStrategy of [undefined, "least-used"]) {
    resetFake();
    const cfg = plain(example);
    if (initialStrategy === undefined) delete cfg.QUOTA_STRATEGY;
    else cfg.QUOTA_STRATEGY = initialStrategy;
    const s = new Settings(), cx = fakeCx();
    s.init({ config: cfg }, cx);
    assert.equal(find(s.render(), "settings-quota-strategy-notice"), null);
    click(find(s.render(), "settings-quota-strategy-expiring-first"), cx);
    assert.ok(find(s.render(), "settings-quota-strategy-notice"));
    click(find(s.render(), "settings-quota-strategy-least-used"), cx);
    assert.equal(find(s.render(), "settings-quota-strategy-notice"), null);
    s.close();
  }

  resetFake();
  const already = { ...plain(example), QUOTA_STRATEGY: "expiring-first" };
  const s = new Settings(), cx = fakeCx();
  s.init({ config: already }, cx);
  assert.equal(find(s.render(), "settings-quota-strategy-notice"), null);
  s.close();
});

test("Settings UI: a deep review row keeps a model per provider, and an empty one stays empty", () => {
  const cfg = {
    ...plain(example),
    OTHER_CLIS: [{ key: "agy", label: "Antigravity", letter: "A", launcher: "agy", bg: "#8aadf4", fg: "#1e2030", provider: "agy" }],
    DEEP_REVIEW: [
      { account: "repo", model: "opus", effort: "high" },
      { account: "repo", model: "", effort: "high" },
    ],
  };
  const s = new Settings(), cx = fakeCx();
  s.init({ config: cfg }, cx);
  const [row, blank] = s.deep;
  const pick = (r, account) => {
    click(find(s.render(), `sd-account-${r.id}-${account}`), cx);
    assert.equal(r.account, account);
    return r.inputs.model.value();
  };

  assert.equal(pick(row, "agy"), "gemini-4-neon-high", "never another provider's model");
  row.inputs.model.set_value("gemini-4-argon-high");
  assert.equal(pick(row, "codex"), "");
  assert.equal(pick(row, "repo"), "opus", "Claude's comes back");
  assert.equal(pick(row, "agy"), "gemini-4-argon-high", "Antigravity's too");

  pick(row, "work");
  row.inputs.model.set_value("claude-opus-5-5");
  assert.equal(pick(row, "personal"), "claude-opus-5-5", "same provider");
  pick(row, "codex");
  assert.equal(pick(row, "repo"), "claude-opus-5-5");

  for (const account of ["agy", "codex", "work"]) assert.equal(pick(blank, account), "", account);
  s.close();
});

test("Settings UI: an account prompt chosen while Direct waits for its confirmation is saved with it", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const unset = plain(example);
  delete unset.HANDOFF_ACCOUNT_DIALOG;
  delete unset.QUOTA_POLLING;
  let written = null;
  fake.exec = (cmd, args) => {
    if (cmd === "sh" && args[1] === WRITE_SCRIPT) written = args[4];
    return { code: 0, stdout: "", stderr: "" };
  };
  const s = new Settings(), cx = fakeCx();
  s.init({ config: unset }, cx);
  click(find(s.render(), "settings-quota-polling-direct"), cx);
  click(find(s.render(), "settings-save"), cx);
  click(find(s.render(), "settings-account-dialog-skip"), cx);
  assert.equal(text(find(s.render(), "settings-save")), "Confirm Direct & Save");
  assert.equal(written, null);
  t.mock.timers.tick(1500);
  click(find(s.render(), "settings-save"), cx);
  await flush();
  assert.match(written, /^export const QUOTA_POLLING = "direct";$/m);
  assert.match(written, /^export const HANDOFF_ACCOUNT_DIALOG = "skip";$/m);
  s.close();
});

test("Settings UI: legacy single-CODEX refuses invalid or conflicting home and highlights matching field", async () => {
  let written = null;
  fake.exec = (cmd, args) => {
    if (cmd === "sh" && args[1] === WRITE_SCRIPT) written = args[4];
    return { code: 0, stdout: "", stderr: "" };
  };
  const s = new Settings(), cx = fakeCx();
  s.init({ config: plain(example) }, cx);
  // 1. Typing an invalid absolute home blocks save instead of silently dropping home.
  s.codexAccounts[0].inputs.home.set_value("/etc/codex");
  click(find(s.render(), "settings-save"), cx);
  await flush();
  assert.equal(written, null, "invalid home must block save");
  assert.ok(s.errors.some((e) => e.at === "codex.0.home"), `expected codex.0.home error, got ${JSON.stringify(s.errors)}`);
  assert.equal(find(s.render(), `scx-home-${s.codexAccounts[0].id}`).stroke, "#blocked");

  // 2. Launcher CODEX_HOME contradicting ".codex" home blocks save too.
  s.codexAccounts[0].inputs.launcher.set_value("CODEX_HOME=$HOME/.codex-work codex");
  s.codexAccounts[0].inputs.home.set_value(".codex");
  click(find(s.render(), "settings-save"), cx);
  await flush();
  assert.equal(written, null, "conflicting home must block save");
  assert.ok(s.errors.some((e) => e.at === "codex.home"), `expected codex.home error, got ${JSON.stringify(s.errors)}`);
  assert.equal(find(s.render(), `scx-home-${s.codexAccounts[0].id}`).stroke, "#blocked");
  s.close();
});

test("renderConfig: missing CODEX with empty CODEX_ACCOUNTS emits valid CODEX with chip colors", async () => {
  const c = plain(example);
  delete c.CODEX;
  c.CODEX_ACCOUNTS = [];
  c.USE_CODEX = false;
  const imported = await roundTrip(c);
  assert.equal(imported.CODEX.bg, "#4fd6be");
  assert.equal(imported.CODEX.fg, "#1e2030");
  assert.deepEqual(validate(imported), []);
});
