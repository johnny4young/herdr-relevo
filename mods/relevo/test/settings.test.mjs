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
import { ACCOUNT_DIALOG_SHARED } from "../lib/handoff.js";
import { fake, resetFake } from "./fake/herdr.mjs";
import { click, fakeCx, find, flush, text } from "./fake/ui.mjs";

const { Settings } = await import("../settings.js");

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
  assert.equal(lines.filter((l) => l.startsWith("export const ")).length, 15);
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
  assert.ok(broken((c) => { c.HANDOFF_ACCOUNT_DIALOG = "always"; }).includes("handoffAccountDialog"));
  assert.ok(!broken((c) => { delete c.HANDOFF_ACCOUNT_DIALOG; }).includes("handoffAccountDialog"));
  assert.ok(!broken((c) => { c.HANDOFF_ACCOUNT_DIALOG = null; }).includes("handoffAccountDialog"));
  assert.ok(!broken((c) => { c.HANDOFF_ACCOUNT_DIALOG = "ask"; }).includes("handoffAccountDialog"));
  assert.ok(!broken((c) => { c.HANDOFF_ACCOUNT_DIALOG = "skip"; }).includes("handoffAccountDialog"));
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
    "Relevo currently reads local credentials to get the quota. Choose Passive or Direct.",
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

test("Settings UI: choosing Passive or Direct selects it, clears the notice, and persists it on save", async () => {
  for (const mode of ["passive", "direct"]) {
    resetFake();
    const unset = plain(example);
    delete unset.QUOTA_POLLING;
    let written = null;
    fake.exec = (cmd, args) => {
      if (cmd === "sh" && args[1] === WRITE_SCRIPT) written = args[4];
      return { code: 0, stdout: "", stderr: "" };
    };

    const s = new Settings(), cx = fakeCx();
    s.init({ config: unset }, cx);
    const before = s.render();
    assert.ok(find(before, "settings-quota-polling-notice"));

    click(find(before, `settings-quota-polling-${mode}`), cx);
    assert.equal(s.quotaPolling, mode);

    const after = s.render();
    const other = mode === "passive" ? "direct" : "passive";
    assert.equal(find(after, `settings-quota-polling-${mode}`).fill, "#selected");
    assert.equal(find(after, `settings-quota-polling-${other}`).fill, null);
    assert.equal(find(after, "settings-quota-polling-notice"), null);

    click(find(after, "settings-save"), cx);
    await flush();
    assert.ok(written, "config.js was written");
    assert.match(written, new RegExp(`export const QUOTA_POLLING = "${mode}";`));
    s.close();
  }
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

test("renderConfig: unset QUOTA_STRATEGY is omitted while least-used and expiring-first round-trip", async () => {
  assert.equal(configuredQuotaStrategy({}), null);
  assert.equal(configuredQuotaStrategy({ QUOTA_STRATEGY: null }), null);
  assert.equal(configuredQuotaStrategy({ QUOTA_STRATEGY: "bogus" }), null);
  assert.equal(configuredQuotaStrategy({ QUOTA_STRATEGY: "least-used" }), "least-used");
  assert.equal(configuredQuotaStrategy({ QUOTA_STRATEGY: "expiring-first" }), "expiring-first");

  const unset = plain(example);
  delete unset.QUOTA_STRATEGY;
  assert.equal(renderConfig(unset).includes("QUOTA_STRATEGY"), false);
  assert.equal("QUOTA_STRATEGY" in (await roundTrip(unset)), false);

  for (const strategy of ["least-used", "expiring-first"]) {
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

test("Settings UI: pre-reload ACCOUNT_DIALOG_SHARED overrides stale config.js", () => {
  fake.stored[ACCOUNT_DIALOG_SHARED] = "ask";
  const s = new Settings(), cx = fakeCx();
  s.init({ config: { ...plain(example), HANDOFF_ACCOUNT_DIALOG: "skip" } }, cx);
  assert.equal(s.handoffAccountDialog, "ask");
  assert.equal(find(s.render(), "settings-account-dialog-ask").fill, "#selected");
  assert.equal(find(s.render(), "settings-account-dialog-skip").fill, null);
  s.close();
});

test("Settings UI: ACCOUNT_DIALOG_SHARED updates only after WRITE_SCRIPT succeeds, never leaks on failure or view close", async () => {
  // 1. Failed write while open: shared state is never mutated and never receives undefined.
  const unset = plain(example);
  delete unset.HANDOFF_ACCOUNT_DIALOG;
  let resolveWrite;
  fake.exec = (cmd, args) => {
    if (cmd === "sh" && args[1] === WRITE_SCRIPT) return new Promise((resolve) => { resolveWrite = resolve; });
    return { code: 0, stdout: "", stderr: "" };
  };
  const s = new Settings(), cx = fakeCx();
  s.init({ config: unset }, cx);
  click(find(s.render(), "settings-account-dialog-skip"), cx);
  click(find(s.render(), "settings-save"), cx);
  assert.equal(fake.stored[ACCOUNT_DIALOG_SHARED], undefined, "not mutated while WRITE_SCRIPT is in flight");
  assert.equal(fake.sharedWrites.includes(ACCOUNT_DIALOG_SHARED), false);
  resolveWrite({ code: 1, stdout: "", stderr: "permission denied" });
  await flush();
  assert.equal(fake.stored[ACCOUNT_DIALOG_SHARED], undefined);
  assert.equal(fake.sharedWrites.includes(ACCOUNT_DIALOG_SHARED), false, "never writes undefined to setShared");
  s.close();

  // 2. View closes before a failing write finishes: shared state still does not leak "skip".
  resetFake();
  let resolveClosed;
  fake.exec = (cmd, args) => {
    if (cmd === "sh" && args[1] === WRITE_SCRIPT) return new Promise((resolve) => { resolveClosed = resolve; });
    return { code: 0, stdout: "", stderr: "" };
  };
  const s2 = new Settings(), cx2 = fakeCx();
  s2.init({ config: unset }, cx2);
  click(find(s2.render(), "settings-account-dialog-skip"), cx2);
  click(find(s2.render(), "settings-save"), cx2);
  s2.close();
  cx2.dispose();
  resolveClosed({ code: 1, stdout: "", stderr: "disk full" });
  await flush();
  assert.equal(fake.stored[ACCOUNT_DIALOG_SHARED], undefined, "closing before failed write does not leak skip");

  // 3. Successful write updates ACCOUNT_DIALOG_SHARED immediately for pre-reload views.
  resetFake();
  fake.exec = () => ({ code: 0, stdout: "", stderr: "" });
  const s3 = new Settings(), cx3 = fakeCx();
  s3.init({ config: { ...plain(example), HANDOFF_ACCOUNT_DIALOG: "skip" } }, cx3);
  click(find(s3.render(), "settings-account-dialog-ask"), cx3);
  click(find(s3.render(), "settings-save"), cx3);
  await flush();
  assert.equal(fake.stored[ACCOUNT_DIALOG_SHARED], "ask");
  s3.close();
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
