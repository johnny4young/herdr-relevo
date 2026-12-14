import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, readdir, stat, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as example from "../config.example.js";
import { WRITE_SCRIPT, configuredQuotaPolling, newer, renderConfig, validate, slug, parseList } from "../lib/settings.js";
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
  assert.equal(lines.filter((l) => l.startsWith("export const ")).length, 14);
});

test("renderConfig: what Settings doesn't edit is written back, with its note", async () => {
  const c = { ...plain(example), RUN_MUST_FIX: "minor", RUN_CODEX_MODEL: "gpt-x", FIX_AGENT_LABELS: ["claude-pr-steward-watching", "auto-bot"], MY_LIST: ["a", "b"], MY_MAP: { a: 1 }, MY_FLAG: false };
  assert.deepEqual(await roundTrip({ ...c, helper: () => 1, MISSING: undefined }), c);
  const text = renderConfig(c);
  assert.match(text, /\/\/ A run's reviewer sends the work back only for findings at this level or above[^\n]*\nexport const RUN_MUST_FIX = "minor";/);
  assert.match(text, /\/\/ The model a run's Codex agent uses\.\nexport const RUN_CODEX_MODEL = "gpt-x";/);
  assert.match(text, /\/\/ Optional PR labels watched by automated agents[^\n]*\nexport const FIX_AGENT_LABELS = \["claude-pr-steward-watching", "auto-bot"\];/);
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
  assert.ok(!broken((c) => { c.FIX_AGENT_LABELS = ["claude-pr-steward-watching"]; }).includes("fixAgentLabels"));
  assert.ok(broken((c) => { c.FIX_AGENT_LABELS = "claude-pr-steward-watching"; }).includes("fixAgentLabels"));
  assert.ok(broken((c) => { c.FIX_AGENT_LABELS = ["  "]; }).includes("fixAgentLabels"));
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

test("Settings UI: hand-edited invalid QUOTA_POLLING normalizes to unset and unrelated overlay props do not override config", async () => {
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

  // Hand-edited invalid FIX_AGENT_LABELS is caught by validate() directly but does not silently block saving unrelated Settings edits.
  const badLabels = { ...plain(example), FIX_AGENT_LABELS: "claude-pr-steward-watching" };
  assert.ok(validate(badLabels).some((e) => e.at === "fixAgentLabels"));
  let wroteBad = null;
  fake.exec = (cmd, args) => {
    if (cmd === "sh" && args[1] === WRITE_SCRIPT) wroteBad = args[4];
    return { code: 0, stdout: "", stderr: "" };
  };
  const s3 = new Settings(), cx3 = fakeCx();
  s3.init({ config: badLabels }, cx3);
  click(find(s3.render(), "settings-save"), cx3);
  await flush();
  assert.ok(wroteBad, "unrelated Settings save is not silently blocked by a hand-edited FIX_AGENT_LABELS");
  s3.close();
});
