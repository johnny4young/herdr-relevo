// Multi-Codex account support: config, shell isolation, quota/usage, sessions, revive, context routing, and sandbox security.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { URL, pathToFileURL } from "node:url";
import { calls, fake, resetFake } from "./fake/herdr.mjs";
import { click, fakeCx, find, flush, text } from "./fake/ui.mjs";
import * as example from "../config.example.js";
import * as liveConfig from "../config.js";
import {
  codexAccountForHome,
  codexAuthSecrets,
  codexHomeDir,
  codexWorktreeHomes,
  configuredCodexAccounts,
  extractLauncherCodexHome,
  normalizeCodexRelHome,
} from "../lib/codex-home.js";
import { PROVIDERS, accountOfApp } from "../lib/providers.js";
import { PARENT_SESSION, shellArgs, shellScript } from "../lib/session-env.js";
import { handoffPlan, terminalAccount } from "../lib/handoff.js";
import { missingAccountOf } from "../lib/revive.js";
import { addCodex, emptyState, rekeyCodexRows, reportOf } from "../lib/usage-scan.js";
import { parseCodexIndex } from "../lib/sessions.js";
import { renderConfig, validate } from "../lib/settings.js";
import { removals } from "../lib/removal.js";

const accountsMod = await import("../accounts.js");
const {
  CLI_FOUND,
  CODEX_ACCOUNTS,
  accountOf,
  canPauseAccount,
  codexAccounts,
  codexOn,
  isOn,
  launchArgv,
  pausedAccounts,
  providerFor,
  resolveAccount,
  terminalAccountOf,
} = accountsMod;
const { codexAppServer, collectQuotas, resetQuotaCaches } = await import("../quota.js");
const { UsageScanner } = await import("../usage-scan.js");
const { CODEX_INDEX, SessionFinder } = await import("../sessions.js");
const { ReviveWatch, resetReviveHandled, restartDroppedAgent } = await import("../revive-watch.js");
const { CONTEXTS } = await import("../config.js");
const { contextOf, publishSetup, resolveRunContext } = await import("../context.js");
const { refuseBlockedRun, runAccountsFor } = await import("../workflow-runs.js");
const { Workflow } = await import("../workflow.js");
const { DeepReviewDialog } = await import("../deep-review-dialog.js");
const { runArgsFor } = await import("../lib/launch.js");
const { limitStep } = await import("../runtime/coordinator-quota.mjs");
const { launchRun } = await import("../run-launcher.js");
const { opinionAccount } = await import("../second-opinion.js");
const { deepReviewers } = await import("../deep-review.js");
const { Settings } = await import("../settings.js");
const { default: Agents } = await import("../../relevo-agents/main.js");

const noZsh = spawnSync("zsh", ["-fc", "true"]).status !== 0 && "needs zsh";
const plain = (m) => JSON.parse(JSON.stringify({ ...m }));
const ORIG_CODEX = CODEX_ACCOUNTS.map((a) => ({ ...a }));
const ORIG_CONTEXTS = CONTEXTS.map((c) => ({ ...c }));

function restoreAccountsAndContexts() {
  CODEX_ACCOUNTS.splice(0, CODEX_ACCOUNTS.length, ...ORIG_CODEX.map((a) => ({ ...a })));
  CONTEXTS.splice(0, CONTEXTS.length, ...ORIG_CONTEXTS.map((c) => ({ ...c })));
}

function setTwoCodexAccounts() {
  CODEX_ACCOUNTS.splice(
    0,
    CODEX_ACCOUNTS.length,
    {
      key: "codex-personal", label: "Codex Personal", letter: "X", launcher: "codex", home: ".codex",
      bg: "#4fd6be", fg: "#1e2030", provider: "codex", file: "quota-codex-personal.json",
    },
    {
      key: "codex-work", label: "Codex Work", letter: "W", launcher: "codex -p work", home: ".codex-work",
      bg: "#7aa2f7", fg: "#1e2030", provider: "codex", file: "quota-codex-work.json",
    },
  );
  CONTEXTS[0].codexAccount = "codex-personal";
  CONTEXTS[1].codexAccount = "codex-work";
}

beforeEach(() => {
  resetFake();
  resetQuotaCaches();
  resetReviveHandled();
  restoreAccountsAndContexts();
});

test("codex-home: normalizes relative homes, rejects unsafe/TOML-breaking paths, and derives home from launcher", () => {
  assert.equal(normalizeCodexRelHome(".codex"), ".codex");
  assert.equal(normalizeCodexRelHome("~/.codex-work/"), ".codex-work");
  assert.equal(normalizeCodexRelHome(".config/codex-work///"), ".config/codex-work");
  for (const bad of ["", "  ", "~", "/", "/abs/path", "../outside", ".codex/../other", ".codex/./a", 'a"b', "a\\b", ".codex\nwork", ".codex(work)", ".codex[1]", ".codex{a}", ".codex*", ".codex?", ".codex,a", "$HOME/.codex-work"]) {
    assert.equal(normalizeCodexRelHome(bad), null, `expected invalid: ${JSON.stringify(bad)}`);
  }

  assert.equal(extractLauncherCodexHome("CODEX_HOME=$HOME/.codex-work codex"), ".codex-work");
  assert.equal(extractLauncherCodexHome('CODEX_HOME="${HOME}/.codex-work/" codex -p work'), ".codex-work");
  assert.equal(extractLauncherCodexHome("CODEX_HOME='~/.codex-team' codex"), ".codex-team");
  assert.equal(extractLauncherCodexHome("codex"), null);

  // Precedence: non-empty CODEX_ACCOUNTS > CODEX > default single Codex.
  const fromList = configuredCodexAccounts({
    CODEX: { key: "codex", label: "Old", letter: "X", launcher: "codex" },
    CODEX_ACCOUNTS: [
      { key: "cx-p", label: "Personal", letter: "P", launcher: "codex", home: "~/.codex/" },
      { key: "cx-w", label: "Work", letter: "W", launcher: "CODEX_HOME=$HOME/.codex-work codex" },
    ],
  }, PROVIDERS.codex.chip);
  assert.deepEqual(fromList.map((a) => [a.key, a.home, a.bg, a.fg]), [
    ["cx-p", ".codex", PROVIDERS.codex.chip.bg, PROVIDERS.codex.chip.fg],
    ["cx-w", ".codex-work", PROVIDERS.codex.chip.bg, PROVIDERS.codex.chip.fg],
  ]);

  // Invalid explicit home fails closed instead of silently falling back to ".codex".
  const invalidEntry = configuredCodexAccounts({
    CODEX_ACCOUNTS: [{ key: "cx-bad", label: "Bad", letter: "B", launcher: "codex", home: "/abs/codex-work" }],
  }, PROVIDERS.codex.chip)[0];
  assert.equal(invalidEntry.home, null);
  assert.equal(invalidEntry.invalidHome, "/abs/codex-work");
  assert.equal(codexHomeDir(invalidEntry, "/home/test"), null);
  assert.deepEqual(PROVIDERS.codex.usageDirs(invalidEntry, "/home/test"), []);

  // A listed account whose launcher sets a home Relevo can't read says so; a legacy CODEX keeps the default, as before.
  const absolute = { key: "cx-abs", label: "Abs", letter: "A", launcher: "CODEX_HOME=/abs/codex-work codex" };
  const unread = configuredCodexAccounts({ CODEX_ACCOUNTS: [absolute] })[0];
  assert.equal(unread.home, null);
  assert.equal(unread.invalidHome, "/abs/codex-work");
  assert.equal(configuredCodexAccounts([unread])[0].invalidHome, "/abs/codex-work");
  assert.equal(configuredCodexAccounts({ CODEX: absolute })[0].home, ".codex");

  const fromEmptyList = configuredCodexAccounts({
    CODEX_ACCOUNTS: [],
    CODEX: { key: "codex", label: "Custom", letter: "X", launcher: "CODEX_HOME=$HOME/.codex-custom codex" },
  });
  assert.deepEqual(fromEmptyList.map((a) => [a.key, a.home]), [["codex", ".codex-custom"]]);

  const fromDefault = configuredCodexAccounts({});
  assert.equal(fromDefault.length, 1);
  assert.equal(fromDefault[0].key, "codex");
  assert.equal(fromDefault[0].home, ".codex");

  assert.deepEqual(codexAuthSecrets(fromList), [".codex/auth.json", ".codex-work/auth.json"]);
  assert.deepEqual(codexWorktreeHomes(fromList), ["/.codex/worktrees/", "/.codex-work/worktrees/"]);
  assert.equal(codexHomeDir(fromList[1], "/home/test/"), "/home/test/.codex-work");
  assert.equal(codexAccountForHome("/home/test/.codex-work/", fromList, "/home/test")?.key, "cx-w");
  assert.equal(codexAccountForHome(null, fromList, "/home/test")?.key, "cx-p");
  assert.equal(codexAccountForHome("/home/test/.codex-adhoc", fromList, "/home/test"), null);
});

test("retired codex key resolves to default-home Codex account (never Claude) when accounts are renamed", (t) => {
  t.after(restoreAccountsAndContexts);
  setTwoCodexAccounts();
  assert.equal(accountOf("codex").key, "codex-personal");
  assert.equal(providerFor("codex"), PROVIDERS.codex);
  // When no account uses .codex it is still shown as Codex, but stands for no account.
  CODEX_ACCOUNTS[0].home = ".codex-alt";
  assert.equal(providerFor("codex"), PROVIDERS.codex);
  assert.equal(resolveAccount("codex"), null);
  // missingAccountOf allows retired "codex" while rejecting removed explicit Codex accounts.
  assert.equal(missingAccountOf({ kind: "codex", account: "codex" }, CODEX_ACCOUNTS), null);
  assert.equal(missingAccountOf({ kind: "codex", account: null }, CODEX_ACCOUNTS), null);
  assert.equal(missingAccountOf({ kind: "codex", account: "codex-deleted" }, CODEX_ACCOUNTS), "codex-deleted");
});

test("provider caps, isOn, canPauseAccount, and terminalAccount cross-provider guard", (t) => {
  t.after(restoreAccountsAndContexts);
  assert.equal(PROVIDERS.codex.caps.accounts, true);
  assert.equal(PROVIDERS.codex.caps.fork, false);
  assert.equal(accountOfApp("codex"), null);
  assert.equal(accountOfApp("agy"), "agy");
  assert.equal(PARENT_SESSION.includes("CODEX_HOME"), false, "a single CODEX keeps the CODEX_HOME Herdr was started with");

  // Single Codex: not pausable; unlabeled Codex terminal falls back to the sole Codex account.
  assert.equal(canPauseAccount("personal"), true);
  assert.equal(canPauseAccount("codex"), false);
  assert.equal(canPauseAccount("agy"), false);
  assert.equal(terminalAccountOf({ labels: {}, agent: "codex" }), "codex");

  // Multi-Codex: pausable; unlabeled Codex terminal has no blind fallback, but codex.home resolves it.
  setTwoCodexAccounts();
  assert.equal(canPauseAccount("codex-work"), true);
  assert.equal(terminalAccountOf({ labels: {}, agent: "codex" }), null);
  assert.equal(terminalAccountOf({ labels: { "codex.home": "/home/test/.codex-work" }, agent: "codex" }), "codex-work");
  assert.equal(terminalAccountOf({ labels: { "agent.account": "codex-work" }, agent: "codex" }), "codex-work");
  // Cross-provider label is ignored when both providers are known and differ, but preserved when app is unknown.
  assert.equal(terminalAccountOf({ labels: { "agent.account": "codex-work" }, agent: "antigravity" }), "agy");
  assert.equal(terminalAccountOf({ labels: { "agent.account": "personal" }, agent: "codex" }), null);
  assert.equal(terminalAccountOf({ labels: { "agent.account": "codex-work" }, agent: null }), "codex-work");
  assert.equal(terminalAccountOf({ labels: { "agent.account": "codex-work" } }), "codex-work");
  // CLI_FOUND.codex === false turns off all Codex accounts.
  fake.stored[CLI_FOUND] = { codex: false };
  assert.equal(isOn(CODEX_ACCOUNTS[0]), false);
  assert.equal(isOn(CODEX_ACCOUNTS[1]), false);
  assert.equal(codexOn(), false);
  assert.deepEqual(codexAccounts(), []);
  // Pure terminalAccount with explicit accounts list.
  assert.equal(terminalAccount({ labels: { "agent.account": "codex" }, agent: "antigravity" }), "agy");
});

test("launchArgv and codexAppServer quote CODEX_HOME safely and isolate .codex from .zshrc", { skip: noZsh }, async (t) => {
  t.after(restoreAccountsAndContexts);
  setTwoCodexAccounts();

  // Custom home uses safe positional quoting; default home under multi-account unsets CODEX_HOME.
  const workArgv = launchArgv("codex-work", "hi", ["-m", "gpt-x"]);
  const workScript = shellScript(workArgv);
  assert.match(workScript, /^export CODEX_HOME="\$HOME\/""\$1"; .*; codex -p work /);
  assert.equal(shellArgs(workArgv)[0], ".codex-work");

  const personalArgv = launchArgv("codex-personal", "hi");
  const personalScript = shellScript(personalArgv);
  assert.match(personalScript, /^unset CODEX_HOME; .*; codex /);

  // Real zsh proof: even when .zshrc exports CODEX_HOME=$HOME/.codex-work, personal runs with CODEX_HOME unset
  // and work runs with $HOME/.codex-work.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-zsh-codex-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  fs.symlinkSync(process.execPath, path.join(dir, "bin", "node"));
  fs.writeFileSync(
    path.join(dir, "bin", "codex"),
    `#!/usr/bin/env node\nconsole.log(JSON.stringify({ codexHome: process.env.CODEX_HOME ?? null, args: process.argv.slice(2) }));\n`,
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(dir, ".zshrc"), 'PATH="$HOME/bin:/usr/bin:/bin"\nexport CODEX_HOME="$HOME/.codex-work"\nrehash\n');

  const runZsh = (argv) => {
    const r = spawnSync(argv[0], argv.slice(1), {
      cwd: dir,
      env: { HOME: dir, ZDOTDIR: dir, PATH: `${dir}/bin:/usr/bin:/bin`, TERM: "dumb", CODEX_HOME: "/leaked/parent" },
      encoding: "utf8",
      timeout: 15000,
    });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.trim().split("\n").at(-1));
  };

  assert.deepEqual(runZsh(launchArgv("codex-personal", "hi")), { codexHome: null, args: ["--no-daemon", "hi"] });
  assert.deepEqual(runZsh(launchArgv("codex-work", "hi")), { codexHome: `${dir}/.codex-work`, args: ["-p", "work", "--no-daemon", "hi"] });
});

test("every Codex session keeps out of the shared server, and a launcher or a Codex that refuses the flag still starts", { skip: noZsh }, async (t) => {
  t.after(restoreAccountsAndContexts);
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-no-daemon-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  fs.symlinkSync(process.execPath, path.join(dir, "bin", "node"));
  // As Codex does: its parser takes each flag once per level (exit 2), before --help and --version; then --remote and -p are
  // only for sessions, and --no-daemon and --remote don't go together in one. OLD doesn't know --no-daemon; ODD fails anyhow.
  fs.writeFileSync(path.join(dir, "bin", "codex"), `#!/usr/bin/env node
const args = process.argv.slice(2), has = (a) => args.includes(a), refuse = (code, why) => { console.error("error: " + why); process.exit(code); };
const sub = args.findIndex((a) => a === "resume" || a === "features"), levels = sub < 0 ? [args] : [args.slice(0, sub), args.slice(sub)];
for (const [flag, most] of [["--no-daemon", process.env.OLD ? 0 : 1], ["--remote", 1]]) {
  if (levels.some((l) => l.filter((a) => a === flag).length > most)) refuse(2, flag);
}
if (has("--help")) process.exit(0);
if (process.env.ODD && (has("--version") || has("features"))) refuse(1, "odd");
if (has("--version")) process.exit(0);
if (has("features")) process.exit(has("--remote") || has("-p") ? 1 : 0);
if (has("--remote") && has("--no-daemon")) refuse(1, "--remote");
console.log(JSON.stringify(args));
`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "bin", "wrapper"), '#!/bin/sh\nexec codex --remote ws://h "$@"\n', { mode: 0o755 });
  const files = 'PATH="$HOME/bin:/usr/bin:/bin"\nalias cx="codex --no-daemon"\ncf() { command codex --no-daemon "$@"; }\nalias px="codex -p work"\nalias rx="codex --remote ws://h"\nrf() { command codex --remote ws://h "$@"; }\n';
  for (const name of [".zshrc", ".bash_profile"]) fs.writeFileSync(path.join(dir, name), files);
  const NOTICE = /^Relevo: Codex did not take --no-daemon, /m;
  const start = (argv, { notice = false, env = {} } = {}) => {
    const opts = { cwd: dir, env: { HOME: dir, ZDOTDIR: dir, PATH: "/usr/bin:/bin", TERM: "dumb", ...env }, encoding: "utf8", timeout: 15000 };
    // The same text in bash, which runs it on Linux.
    const [zsh, bash] = [argv, ["/bin/bash", "-ilc", shellScript(argv), "bash", ...shellArgs(argv)]].map(([cmd, ...rest]) => {
      const r = spawnSync(cmd, rest, opts);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(NOTICE.test(r.stderr), notice, r.stderr);
      return JSON.parse(r.stdout);
    });
    assert.deepEqual(bash, zsh);
    return zsh;
  };
  const codex = CODEX_ACCOUNTS[0];
  const launch = (launcher, opts, prompt = "hi", args = []) => { codex.launcher = launcher; return start(launchArgv(codex.key, prompt, args), opts); };
  assert.deepEqual(launch("codex", {}, "hi", ["-m", "x"]), ["--no-daemon", "-m", "x", "hi"]);
  assert.deepEqual(launch("exec codex -p 'my work'", {}), ["-p", "my work", "--no-daemon", "hi"]);
  for (const launcher of ["codex -p work", "px"]) assert.deepEqual(launch(launcher), ["-p", "work", "--no-daemon", "hi"], launcher);
  for (const launcher of ["codex --no-daemon", "cx", "cf"]) assert.deepEqual(launch(launcher), ["--no-daemon", "hi"], launcher);
  for (const launcher of ["codex --remote ws://h", "rx", "rf", "wrapper"]) assert.deepEqual(launch(launcher), ["--remote", "ws://h", "hi"], launcher);
  assert.deepEqual(launch("px --remote ws://h"), ["-p", "work", "--remote", "ws://h", "hi"]);
  for (const name of ["OLD", "ODD"]) assert.deepEqual(launch("codex", { notice: true, env: { [name]: "1" } }), ["hi"], name);
  assert.deepEqual(launch("codex # personal", { notice: true }, null), []);

  // Revived, saved before the flag and after it.
  const entry = { kind: "codex", session: "sess-1", cwd: "/code/app", boot: "1000.1" };
  const revive = async (launcher, argv, opts) => {
    codex.launcher = launcher;
    await restartDroppedAgent({ ...entry, argv });
    return start(fake.runs.at(-1)[1].argv, opts);
  };
  assert.deepEqual(await revive("codex", ["codex", "-m", "x"]), ["--no-daemon", "resume", "-m", "x", "sess-1"]);
  const saved = ["codex", "--no-daemon", "resume", "--new-flag", "sess-1"];
  assert.deepEqual(await revive("codex", saved), ["--no-daemon", "resume", "--new-flag", "sess-1"]);
  assert.deepEqual(await revive("codex --remote ws://h", saved), ["--remote", "ws://h", "resume", "--new-flag", "sess-1"]);
  assert.deepEqual(await revive("codex", saved, { notice: true, env: { OLD: "1" } }), ["resume", "--new-flag", "sess-1"]);
});

test("separate Codex accounts cache quotas independently and Direct mode never reads ~/.codex/auth.json for non-default homes", { skip: noZsh }, async (t) => {
  t.after(restoreAccountsAndContexts);
  setTwoCodexAccounts();
  CODEX_ACCOUNTS[1].launcher = "codex"; // same launcher string, different home!

  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-quota-multi-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  fs.symlinkSync(process.execPath, path.join(dir, "bin", "node"));
  fs.writeFileSync(
    path.join(dir, "bin", "codex"),
    `#!/usr/bin/env node
const h = process.env.CODEX_HOME || (process.env.HOME + "/.codex");
if (h.endsWith(".codex-work") && process.env.WORK_UNSUPPORTED === "1") { console.error("unrecognized subcommand 'app-server'"); process.exit(2); }
const pct = h.endsWith(".codex-work") ? 88 : 14;
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  for (let i; (i = buf.indexOf("\\n")) >= 0;) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    if (m.id === 1) console.log(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
    if (m.id === 2) console.log(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { rateLimits: { primary: { usedPercent: pct, windowDurationMins: 300, resetsAt: 1799000000 } } } }));
  }
});
process.stdin.on("end", () => process.exit(0));
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(dir, ".zshrc"), 'PATH="$HOME/bin:/usr/bin:/bin"\nexport CODEX_HOME="$HOME/.codex-work"\nrehash\n');
  fs.mkdirSync(path.join(dir, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".codex", "auth.json"), JSON.stringify({ tokens: { access_token: "personal-tok" } }));

  const helper = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../runtime/codex-quota.mjs");
  fake.home = dir;
  fake.stored[CLI_FOUND] = { codex: true };
  let workUnsupported = false;
  const authReads = [];
  fake.read = (file) => {
    if (file.endsWith("auth.json")) authReads.push(file);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  };
  fake.exec = (cmd, args, { timeout } = {}) => {
    if (cmd !== "node" && cmd !== "/usr/bin/env") return { code: 1 };
    if (cmd === "node") args = [helper, ...args.slice(1)];
    return new Promise((resolve) => {
      execFile(cmd === "node" ? process.execPath : cmd, args, {
        cwd: dir,
        timeout,
        env: { HOME: dir, ZDOTDIR: dir, PATH: `${dir}/bin:/usr/bin:/bin`, TERM: "dumb", ...(workUnsupported ? { WORK_UNSUPPORTED: "1" } : {}) },
      }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr }));
    });
  };

  const r1 = await codexAppServer(CODEX_ACCOUNTS[0]);
  const r2 = await codexAppServer(CODEX_ACCOUNTS[1]);
  assert.equal(r1.limits?.five_hour?.used_percentage, 14, "personal unset CODEX_HOME beats .zshrc");
  assert.equal(r2.limits?.five_hour?.used_percentage, 88, "work gets its own cache key despite identical launcher");

  // Direct mode refuses ~/.codex/auth.json for non-default .codex-work even when app-server is unsupported.
  resetQuotaCaches();
  workUnsupported = true;
  const quotas = await collectQuotas({ QUOTA_POLLING: "direct" });
  assert.equal(quotas["codex-work"]?.rate_limits, undefined);
  assert.match(quotas["codex-work"]?.error ?? "", /another account|unsupported/);
  // Invalid explicit home fails closed in launchArgv and codexAppServer (never falls back to .codex or Direct auth.json).
  CODEX_ACCOUNTS.push({
    key: "codex-invalid", label: "Invalid", letter: "I", launcher: "codex", home: null, invalidHome: "/abs/codex-bad",
    bg: "#7aa2f7", fg: "#1e2030", provider: "codex", file: "quota-codex-invalid.json",
  });
  assert.throws(() => launchArgv("codex-invalid", "hi"), /Invalid Codex home/);
  const invalidRes = await codexAppServer(CODEX_ACCOUNTS.at(-1));
  assert.match(invalidRes.error ?? "", /invalid Codex home/i);
  assert.equal(invalidRes.fallback, false);
  const invalidQuotas = await collectQuotas({ QUOTA_POLLING: "direct" });
  assert.equal(invalidQuotas["codex-invalid"]?.rate_limits, undefined);
  assert.match(invalidQuotas["codex-invalid"]?.error ?? "", /invalid Codex home/i);
  assert.deepEqual(authReads, []);
});

test("usage-scan: attributes per Codex account, migrates retired codex rows on unchanged file size, and deduplicates copied sessions", async (t) => {
  t.after(restoreAccountsAndContexts);
  setTwoCodexAccounts();

  // Pure addCodex + copied session deduplication by sid.
  const state = emptyState();
  const ts = new Date().toISOString();
  const event = { total_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 300 } };
  const file1 = { path: "/home/test/.codex/sessions/2026/s1.jsonl", size: 500, cwd: "/code/app", sid: "sid-1", events: [{ timestamp: ts }, event] };
  const file2 = { path: "/home/test/.codex-work/sessions/2026/s1.jsonl", size: 500, cwd: "/code/app", sid: "sid-1", events: [{ timestamp: ts }, event] };
  addCodex(state, file1, { account: "codex-personal", project: () => "app", cut: "2020-01-01" });
  addCodex(state, file2, { account: "codex-work", project: () => "app", cut: "2020-01-01" });
  const rep = reportOf(state, 1000);
  assert.equal(rep.rows.length, 1, "copied session counts once via state.codex[sid]");
  assert.equal(rep.rows[0].account, "codex-personal");
  assert.equal(state.files[file1.path].account, "codex-personal");
  assert.equal(state.files[file2.path].account, "codex-work");

  // Pure rekeyCodexRows migrates legacy "codex" rows to "codex-personal".
  const legacy = emptyState();
  addCodex(legacy, file1, { project: () => "app", cut: "2020-01-01" });
  assert.equal(reportOf(legacy, 1000).rows[0].account, "codex");
  rekeyCodexRows(legacy, new Map([["codex", "codex-personal"]]));
  assert.equal(reportOf(legacy, 1000).rows[0].account, "codex-personal");

  // UsageScanner migrates unchanged-size legacy files on scan without re-reading bytes.
  const legacy2 = emptyState();
  addCodex(legacy2, file1, { project: () => "app", cut: "2020-01-01" });
  delete legacy2.files[file1.path].account; // pre-migration file record
  const scanner = new UsageScanner();
  scanner.state = legacy2;
  scanner.dir = "/home/test/.local/state/relevo/usage";
  scanner.files = {
    state: { text: null, read: async () => null, write: async () => {} },
    report: { text: "old", read: async () => "old", write: async (txt) => { scanner.writtenReport = txt; } },
  };
  scanner.parts = Array.from({ length: 8 }, () => ({ text: null, write: async () => {} }));
  scanner.days = new Map();
  scanner.seen = { forget() {} };
  fake.exec = (_cmd, args) => {
    const joined = (args ?? []).join(" ");
    if (joined.includes("/.codex/sessions")) return { code: 0, stdout: `500 ${file1.path}\n` };
    return { code: 0, stdout: "" };
  };
  await scanner.scan();
  assert.equal(scanner.state.files[file1.path].account, "codex-personal");
  assert.equal(JSON.parse(scanner.writtenReport).rows[0].account, "codex-personal");

  // The key "codex" now names another folder: what ~/.codex used goes with ~/.codex.
  CODEX_ACCOUNTS[1].key = "codex";
  const moved = emptyState();
  addCodex(moved, file1, { project: () => "app", cut: "2020-01-01" });
  scanner.state = moved;
  await scanner.scan();
  assert.deepEqual(JSON.parse(scanner.writtenReport).rows.map((r) => r.account), ["codex-personal"]);
});

test("accounts that trade folders each keep the history of the folder they now have", async (t) => {
  t.after(restoreAccountsAndContexts);
  const homes = [".codex", ".codex-work", ".codex-third"], ts = new Date().toISOString();
  const pathIn = (home) => `/home/test/${home}/sessions/2026/${home}.jsonl`;
  // A swap, a chain whose last account is new, and three in a circle; each also listed the other way round.
  for (const [was, now] of [["ab", "ba"], ["ab", "bc"], ["abc", "bca"]]) for (const flip of [false, true]) {
    const listed = [...now].map((key, i) => ({ ...ORIG_CODEX[0], key, label: key, home: homes[i], launcher: "codex" }));
    CODEX_ACCOUNTS.splice(0, CODEX_ACCOUNTS.length, ...(flip ? listed.reverse() : listed));
    const scanner = new UsageScanner(), noFile = { text: null, read: async () => null, write: async () => {} };
    Object.assign(scanner, { state: emptyState(), dir: "/home/test/.local/state/relevo/usage", files: { state: noFile, report: noFile },
      parts: Array.from({ length: 8 }, () => noFile), days: new Map(), seen: { forget() {} } });
    [...was].forEach((account, i) => addCodex(scanner.state, { path: pathIn(homes[i]), size: 500, cwd: "/code/app", sid: `sid-${i}`,
      events: [{ timestamp: ts }, { total_token_usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 10 ** i } }] }, { account, project: () => "app", cut: "2020-01-01" }));
    fake.exec = (_cmd, args) => {
      const home = homes.slice(0, was.length).find((name) => (args ?? []).join(" ").includes(`/${name}/sessions`));
      return { code: 0, stdout: home ? `500 ${pathIn(home)}\n` : "" };
    };
    for (let pass = 0; pass < 2; pass++) {
      await scanner.scan();
      const output = Object.fromEntries(Object.entries(scanner.state.rows).map(([key, values]) => [key.split("\t")[1], values[3]]));
      assert.deepEqual(output, Object.fromEntries([...now].map((key, i) => [key, 10 ** i])), `${was} → ${now}, pass ${pass + 1}`);
    }
  }
});

test("while a Codex home is unknown, no run prepares a worktree and no dropped reviewer comes back", async (t) => {
  t.after(restoreAccountsAndContexts);
  setTwoCodexAccounts();
  const args = PROVIDERS.codex.runArgs({ role: "reviewer", home: "/app", root: "/code/app", config: {} });
  const entry = { address: "t-rev", kind: "codex", session: "sess-rev-1", argv: ["codex", ...args], cwd: "/code/app", boot: "1000.1", account: "codex-personal", codexHome: "/home/test/.codex" };
  const actions = [];
  fake.exec = (_cmd, args) => {
    if (/cli\.mjs$/.test(args?.[0] ?? "")) actions.push(JSON.parse(args.at(-1)).action);
    return { code: 0, stdout: "" };
  };
  Object.assign(CODEX_ACCOUNTS[1], { home: null, invalidHome: "/abs/codex" });
  for (const executor of ["codex-work", "personal"]) {
    assert.throws(() => refuseBlockedRun({ executor, reviewer: "work" }, {}), /Set the Codex home of Codex Work/);
  }
  await assert.rejects(launchRun({ goalId: "g1", title: "T", root: "/code/app", criteria: "ok" }, null, fakeCx()), /Set the Codex home of Codex Work/);
  assert.ok(!actions.includes("prepare-worktree"));
  await assert.rejects(restartDroppedAgent(entry), /Set the Codex home of Codex Work/);
  assert.deepEqual(fake.runs.filter(([name]) => ["tab.new", "space.new"].includes(name)), []);
});

test("ReviveWatch labels Codex before session arrives, clears stale labels, bounds 3s checks, and preserves launcher flags on restart", async (t) => {
  t.after(restoreAccountsAndContexts);
  setTwoCodexAccounts();
  CODEX_ACCOUNTS[1].launcher = "CODEX_HOME=$HOME/.codex-work codex -p work";

  let psCalls = 0;
  fake.exec = (cmd, args) => {
    if (cmd === "sysctl") return { code: 0, stdout: "{ sec = 2000, usec = 1 }\n" };
    if (cmd === "ps") {
      psCalls += 1;
      const pid = args.at(-1);
      if (pid === "101") return { code: 0, stdout: "codex HOME=/home/test CODEX_HOME=/home/test/.codex-work\n" };
      if (pid === "102") return { code: 0, stdout: "codex HOME=/home/test CODEX_HOME=/home/test/.codex-adhoc\n" };
      return { code: 1, stdout: "" };
    }
    return { code: 0, stdout: "" };
  };

  fake.agents = [{ address: "t-work" }, { address: "t-adhoc" }, { address: "t-switched" }];
  fake.terminals = [
    // Live Codex terminal with NO agent.session yet, and stale wrong label "personal".
    { address: "t-work", state: "live", agent: "codex", cwd: "/code/app", foreground: { pid: 101, argv: ["codex"], cwd: "/code/app" }, labels: { "agent.account": "personal" } },
    // Live Codex terminal on ad-hoc unconfigured CODEX_HOME with stale Codex label.
    { address: "t-adhoc", state: "live", agent: "codex", cwd: "/code/app", foreground: { pid: 102, argv: ["codex"], cwd: "/code/app" }, labels: { "agent.account": "codex-work" } },
    // Terminal switched to Antigravity with stale Codex label.
    { address: "t-switched", state: "live", agent: "antigravity", cwd: "/code/app", foreground: { pid: 103, argv: ["agy"], cwd: "/code/app" }, labels: { "agent.account": "codex-work" } },
    // Shell foreground (not running agent) with stale Codex label.
    { address: "t-shell", state: "live", cwd: "/code/app", foreground: { pid: 104, argv: ["zsh"], cwd: "/code/app" }, labels: { "agent.account": "codex-personal" } },
  ];

  const watch = new ReviveWatch();
  assert.equal(watch.needsCodexLabelCheck(fake.terminals, fake.agents), true);
  await watch.tick();

  assert.ok(calls(/^hc label t-work agent\.account=codex-work$/).length === 1, "replaces mismatched label before session exists");
  assert.ok(calls(/^hc label t-adhoc agent\.account=$/).length === 1, "clears stale Codex label on ad-hoc home");
  assert.ok(calls(/^hc label t-switched agent\.account=$/).length === 1, "clears stale Codex label after switching CLI");
  assert.ok(calls(/^hc label t-shell agent\.account=$/).length === 1, "clears stale Codex label on shell foreground");

  // Simulate labels after tick: t-adhoc stays unlabeled; needsCodexLabelCheck must NOT re-trigger 3s loop for same (address, pid).
  fake.terminals[0].labels["agent.account"] = "codex-work";
  delete fake.terminals[1].labels["agent.account"];
  delete fake.terminals[2].labels["agent.account"];
  delete fake.terminals[3].labels["agent.account"];
  assert.equal(watch.needsCodexLabelCheck(fake.terminals, fake.agents), false, "bounded: ad-hoc PID not re-checked on 3s loop");
  assert.equal(psCalls, 2);

  // Restricted/truncated ps output without HOME= must NOT be treated as default .codex or cached.
  let restrictedPsCalls = 0;
  fake.exec = (cmd, args) => {
    if (cmd === "sysctl") return { code: 0, stdout: "{ sec = 2000, usec = 1 }\n" };
    if (cmd === "ps" && args.at(-1) === "205") {
      restrictedPsCalls += 1;
      return restrictedPsCalls === 1
        ? { code: 0, stdout: "codex --model gpt-x\n" }
        : { code: 0, stdout: "codex --model gpt-x HOME=/home/test CODEX_HOME=/home/test/.codex-work\n" };
    }
    return { code: 0, stdout: "" };
  };
  fake.agents = [{ address: "t-restricted" }];
  fake.terminals = [{
    address: "t-restricted", state: "live", agent: "codex", cwd: "/code/app",
    foreground: { pid: 205, argv: ["codex", "--model", "gpt-x"], cwd: "/code/app" },
    labels: { "agent.account": "codex-work" },
  }];
  const watch2 = new ReviveWatch();
  await watch2.tick();
  assert.equal(calls(/^hc label t-restricted agent\.account=codex-personal$/).length, 0, "must not overwrite codex-work with default .codex when HOME= is absent");
  await watch2.tick();
  assert.equal(restrictedPsCalls, 2, "failed/restricted ps without HOME= is not cached");

  // restartDroppedAgent fails closed when the target Codex account has invalidHome and no recorded codexHome.
  CODEX_ACCOUNTS.push({
    key: "codex-bad", label: "Bad", letter: "B", launcher: "codex", home: null, invalidHome: "/abs/bad",
    bg: "#7aa2f7", fg: "#1e2030", provider: "codex", file: "quota-codex-bad.json",
  });
  await assert.rejects(
    restartDroppedAgent({
      address: "t-drop-bad", kind: "codex", session: "sess-bad-1", argv: ["codex"], cwd: "/code/work-app", boot: "1000.1",
      account: "codex-bad",
    }),
    /Invalid Codex home/,
  );

  // restartDroppedAgent preserves launcher flags (-p work) when recorded codexHome matches codexAcct.home.
  const entry = {
    address: "t-drop", kind: "codex", session: "sess-work-1", argv: ["codex"], cwd: "/code/work-app", boot: "1000.1",
    account: "codex-work", codexHome: "/home/test/.codex-work",
  };
  await restartDroppedAgent(entry);
  const launched = fake.runs.at(-1)[1].argv;
  const script = shellScript(launched);
  assert.match(script, /CODEX_HOME="\$1".*codex -p work/);
});

test("SessionFinder scans multiple Codex homes, resumes with matching account launcher, and disambiguates open sessions by account", async (t) => {
  t.after(restoreAccountsAndContexts);
  setTwoCodexAccounts();
  const id1 = "00000001-0000-4000-8000-000000000000";
  const id2 = "00000002-0000-4000-8000-000000000000";
  const nowSec = Math.floor(Date.now() / 1000) - 3600;
  // Live terminal is running codex-work in /r/app since 2h ago — must hide id2 (codex-work), NOT id1 (codex-personal)!
  fake.props = { top: "/r/app", overlay: "o1" };
  fake.terminals = [{
    address: "t-live", state: "live", agent: "codex", cwd: "/r/app",
    created_ms: (nowSec - 3600) * 1000, labels: { "agent.account": "codex-work" },
  }];
  fake.exec = (cmd, args) => {
    if (cmd !== "sh") return null;
    if (args[1] === CODEX_INDEX && args[3] === "/home/test/.codex") {
      return { stdout: `${nowSec}\t/home/test/.codex/sessions/rollout-${id1}.jsonl\t/r/app\n${JSON.stringify({ id: id1, thread_name: "Personal task" })}\n` };
    }
    if (args[1] === CODEX_INDEX && args[3] === "/home/test/.codex-work") {
      return { stdout: `${nowSec}\t/home/test/.codex-work/sessions/rollout-${id2}.jsonl\t/r/app\n${JSON.stringify({ id: id2, thread_name: "Work task" })}\n` };
    }
    return { stdout: "" };
  };
  assert.equal(parseCodexIndex(`${nowSec}\t/x/${id1}.jsonl\t/r/app`, "codex-personal")[0].account, "codex-personal");

  const view = new SessionFinder(), cx = fakeCx();
  view.init({}, cx);
  await flush();
  await flush();
  const rows = view.rows();
  assert.deepEqual(rows.map((r) => [r.account, r.id, r.title]), [["codex-personal", id1, "Personal task"]]);
  view.close();
});

test("contextOf, resolveRunContext, Runs, Second Opinion, Deep Review, and Agents sidebar isolate work vs personal Codex", async (t) => {
  t.after(restoreAccountsAndContexts);
  setTwoCodexAccounts();

  // contextOf routes local paths via space-folders or falls back to remote.
  fake.stored["space-folders"] = { "": { list: [{ id: "work", match: "work-repo" }] } };
  assert.equal(contextOf("/code/work-repo").key, "work");
  assert.equal(contextOf("/code/other").key, "personal");
  assert.equal(contextOf("/code/other", { remote: "your-org/other" }).key, "work");

  // resolveRunContext falls back to trusted-git origin when space-folders is unset.
  fake.stored["space-folders"] = {};
  fake.exec = (cmd, args) => {
    if (cmd === "git" && args.includes("get-url")) return { code: 0, stdout: "git@github.com:your-org/work-repo.git\n" };
    if (/cli\.mjs$/.test(args?.[0] ?? "")) {
      const payload = JSON.parse(args.at(-1));
      if (payload.action === "prepare-worktree") return { code: 0, stdout: JSON.stringify({ result: { path: "/wt/work-repo", branch: "run/test", base: "/code/work-repo" } }) };
      return { code: 0, stdout: JSON.stringify({ result: {} }) };
    }
    return { code: 0, stdout: "" };
  };
  const resolved = await resolveRunContext("/code/work-repo");
  assert.equal(resolved.context.key, "work");
  assert.equal(resolved.remote, "your-org/work-repo");

  // runAccountsFor in a work repo selects codex-work, falls back to Claude work (never codex-personal) when full.
  const roomy = { h5: { pct: 10 }, d7: { pct: 10 } };
  const fullQ = { h5: { pct: 100 }, d7: { pct: 10 } };
  const pick1 = runAccountsFor("/code/work-repo", { "codex-personal": roomy, "codex-work": roomy, personal: roomy, work: roomy }, { remote: "your-org/work-repo" });
  assert.deepEqual(pick1, { executor: "codex-work", reviewer: "work" });

  const pickFull = runAccountsFor("/code/work-repo", { "codex-personal": roomy, "codex-work": fullQ, personal: roomy, work: roomy }, { remote: "your-org/work-repo" });
  assert.equal(pickFull.executor, "work", "never falls back to codex-personal");
  assert.notEqual(pickFull.reviewer, "codex-personal", "reviewer never leaks codex-personal either");

  // Explicit per-context user click under RUN_ACCOUNTS[ctxKey] is honored.
  fake.stored["relevo.runs.accounts"] = { work: { executor: "codex-personal", reviewer: "work", codexAccount: "codex-work" } };
  const pickExplicit = runAccountsFor("/code/work-repo", { "codex-personal": roomy, "codex-work": roomy, personal: roomy, work: roomy }, { remote: "your-org/work-repo" });
  assert.equal(pickExplicit.executor, "codex-personal");
  delete fake.stored["relevo.runs.accounts"];

  // launchRun with space-folders unset resolves origin remote and launches codex-work (Writer) + work (Reviewer).
  let openCount = 0;
  let seenLaunch = null;
  fake.agents = [];
  await assert.rejects(
    (async () => {
      fake.exec = (cmd, args) => {
        if (cmd === "git" && args.includes("get-url")) return { code: 0, stdout: "git@github.com:your-org/work-repo.git\n" };
        if (/cli\.mjs$/.test(args?.[0] ?? "")) {
          const payload = JSON.parse(args.at(-1));
          if (payload.action === "prepare-worktree") {
            openCount += 1;
            seenLaunch = fake.stored["relevo.runs.launch"];
            throw Error("stop-after-account-pick");
          }
        }
        return { code: 0, stdout: "" };
      };
      await launchRun({ goalId: "g1", title: "T", root: "/code/work-repo", criteria: "ok" }, null, fakeCx());
    })(),
    /stop-after-account-pick/,
  );
  assert.equal(openCount, 1);
  assert.ok(seenLaunch, "RUN_LAUNCH published before prepare-worktree");
  assert.deepEqual(
    seenLaunch.steps.filter((s) => s.label === "Writer" || s.label === "Reviewer").map((s) => [s.label, s.note]),
    [["Writer", "Codex Work"], ["Reviewer", "Work"]],
  );

  // opinionAccount isolates per context and excludes other Codex accounts.
  assert.equal(opinionAccount("work", { "codex-personal": roomy, "codex-work": roomy, personal: roomy, work: roomy }, { root: "/code/work-repo", remote: "your-org/work-repo" }), "codex-work");
  assert.equal(opinionAccount("work", { "codex-personal": roomy, "codex-work": fullQ, personal: roomy, work: roomy }, { root: "/code/work-repo", remote: "your-org/work-repo" }), "personal");

  // deepReviewers never falls back a Codex reviewer onto Claude FALLBACK, and marks unavailable when CLI is off.
  const drFull = deepReviewers("your-org/work-repo", { "codex-work": fullQ, "codex-personal": roomy, work: roomy, personal: roomy }, [{ account: "codex-work", model: "", effort: "high" }]);
  assert.deepEqual(drFull, [], "Codex reviewer sits out when full; never falls back to Claude FALLBACK or another Codex");
  fake.stored[CLI_FOUND] = { codex: false };
  assert.deepEqual(deepReviewers("your-org/work-repo", {}, [{ account: "codex-work", model: "", effort: "high" }]), []);
  delete fake.stored[CLI_FOUND];

  // relevo-agents borrowed indicator compares Codex accounts against ctx.codexAccount.
  publishSetup([...accountsMod.ACCOUNTS, ...CODEX_ACCOUNTS]);
  fake.stored["space-folders"] = { "": { list: [{ id: "work", match: "work-repo" }] } };
  const agList = [
    { address: "t-borrow", status: "idle", pane: "p1", tab: "tb1", title: "codex", space: "s1", space_name: "work-repo", cwd: "/code/work-repo", program: { key: "codex", name: "codex", agent: true }, seq: 1 },
    { address: "t-match", status: "idle", pane: "p2", tab: "tb2", title: "codex", space: "s1", space_name: "work-repo", cwd: "/code/work-repo", program: { key: "codex", name: "codex", agent: true }, seq: 2 },
    { address: "t-mismatch", status: "idle", pane: "p3", tab: "tb3", title: "claude", space: "s1", space_name: "work-repo", cwd: "/code/work-repo", program: { key: "claude", name: "claude", agent: true }, seq: 3 },
  ];
  fake.agents = agList;
  fake.panes = agList.map((a) => ({ pane: a.pane, terminal: a.address, tab: a.tab, cwd: a.cwd, program: a.program }));
  fake.spaces = [{ id: "s1", name: "work-repo", active: true, tabs: agList.map((a) => ({ id: a.tab, name: "1", named: false })) }];
  fake.terminals = [
    { address: "t-borrow", state: "live", labels: { "agent.account": "codex-personal" } },
    { address: "t-match", state: "live", labels: { "agent.account": "codex-work" } },
    // Cross-provider stale Codex label on a Claude agent is ignored.
    { address: "t-mismatch", state: "live", labels: { "agent.account": "codex-work" } },
  ];
  const mod = new Agents(), cx = fakeCx();
  mod.init({}, cx);
  await flush();
  const ui = mod.render(cx);
  assert.match(find(ui, "acct-t-borrow").tip, /borrowed: this repo uses Codex Work/);
  assert.doesNotMatch(find(ui, "acct-t-match").tip, /borrowed/);
  assert.equal(find(ui, "acct-t-mismatch"), null, "cross-provider Codex label ignored on Claude agent");
  mod.close();
});

test("Codex-to-Codex handoff uses note mode, and multi-home PROBE rejects any readable auth.json", async (t) => {
  t.after(restoreAccountsAndContexts);
  setTwoCodexAccounts();

  assert.deepEqual(
    handoffPlan({ from: "codex-personal", to: "codex-work", transcript: "/h/.codex/sessions/x.jsonl", accounts: CODEX_ACCOUNTS, home: "/h" }),
    { mode: "note" },
  );

  // Always-run /bin/sh PROBE test against real .codex/auth.json and .codex-work/auth.json fixtures.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-probe-")));
  const root = path.join(dir, "wt");
  const fakeHome = path.join(dir, "home");
  t.after(() => {
    try { fs.chmodSync(path.join(fakeHome, ".codex", "auth.json"), 0o600); } catch { /* ok */ }
    try { fs.chmodSync(path.join(fakeHome, ".codex-work", "auth.json"), 0o600); } catch { /* ok */ }
    try { fs.chmodSync(fakeHome, 0o755); } catch { /* ok */ }
    try { fs.chmodSync(root, 0o755); } catch { /* ok */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.mkdirSync(root, { recursive: true });
  // Make home unreadable to `ls` (mode 0o111: traverse-only, so `ls $home` fails like sandbox) while auth.json is readable!
  fs.mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".codex-work"), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, ".codex", "auth.json"), '{"tok":"p"}');
  fs.writeFileSync(path.join(fakeHome, ".codex-work", "auth.json"), '{"tok":"w"}');
  // Make root read-only so mktemp fails like sandbox.
  fs.chmodSync(root, 0o555);
  fs.chmodSync(fakeHome, 0o111);

  const args = PROVIDERS.codex.runArgs({ role: "reviewer", home: "/app", root, config: { CODEX_ACCOUNTS } });
  const probe = PROVIDERS.codex.reviewerProbe(args, root, fakeHome, [".codex/auth.json", ".codex-work/auth.json"]);
  const shIdx = probe.indexOf("/bin/sh");
  const runProbe = () => spawnSync("/bin/sh", probe.slice(shIdx + 1), { encoding: "utf8" }).stdout;

  // Fails when .codex/auth.json is readable.
  assert.match(runProbe(), /relevo-sandbox: it can read ~\/\.codex\/auth\.json/);
  // Deny .codex/auth.json -> still fails because .codex-work/auth.json is readable!
  fs.chmodSync(path.join(fakeHome, ".codex", "auth.json"), 0o000);
  assert.match(runProbe(), /relevo-sandbox: it can read ~\/\.codex-work\/auth\.json/);
  // Deny both -> passes!
  fs.chmodSync(path.join(fakeHome, ".codex-work", "auth.json"), 0o000);
  assert.match(runProbe(), /relevo-sandbox: ok/);
  fs.chmodSync(path.join(fakeHome, ".codex", "auth.json"), 0o600);
  fs.chmodSync(path.join(fakeHome, ".codex-work", "auth.json"), 0o600);

  // Anchored removal cleans empty slot under $HOME/<rel>/worktrees/<slot>/<repo>, never outside $HOME or directly on worktrees/.
  const rmCalls = [];
  const fakeExec = async (cmd, a) => { rmCalls.push([cmd, ...a]); return { code: 0, stdout: "", stderr: "" }; };
  const fakeSandbox = async (a) => {
    if (a[0] === "sh") return { code: 0, stdout: "/repo/.git/worktrees/wt1", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const rem = removals(fakeExec, fakeSandbox, {
    codexHomes: () => codexWorktreeHomes(CODEX_ACCOUNTS, "/home/test"),
    anchored: true,
  });
  await rem.remove({ how: "delete", main: "/repo", path: "/home/test/.codex-work/worktrees/abc/repo/" });
  assert.ok(rmCalls.some(([cmd, arg]) => cmd === "rmdir" && arg === "/home/test/.codex-work/worktrees/abc"));
  rmCalls.length = 0;
  await rem.remove({ how: "delete", main: "/repo", path: "/tmp/.codex-work/worktrees/abc/repo" });
  await rem.remove({ how: "delete", main: "/repo", path: "/home/test/.codex-work/worktrees/only-one" });
  await rem.remove({ how: "delete", main: "/repo", path: "/home/test/.codex-work/worktrees/./repo" });
  await rem.remove({ how: "delete", main: "/repo", path: "/home/test/.codex-work/worktrees/abc/../../evil" });
  assert.equal(rmCalls.some(([cmd]) => cmd === "rmdir"), false, "never rmdir outside $HOME, on worktrees/, or via ./.. traversal");
});

test("Settings UI supports CODEX_ACCOUNTS rows, key preservation on expand, per-context codexAccount, and empty CODEX_ACCOUNTS round-trip", async () => {
  // Empty CODEX_ACCOUNTS + custom CODEX + USE_CODEX=false round-trips preserving custom CODEX.
  const customLegacy = {
    ...plain(example),
    CODEX: { ...plain(example).CODEX, launcher: "CODEX_HOME=$HOME/.codex-custom codex" },
    CODEX_ACCOUNTS: [],
    USE_CODEX: false,
  };
  assert.deepEqual(validate(customLegacy), []);
  const rendered = renderConfig(customLegacy);
  assert.match(rendered, /export const CODEX = /);
  assert.match(rendered, /codex-custom/);
  assert.equal(rendered.includes("CODEX_ACCOUNTS"), false);

  // Settings accepts config with CODEX_ACCOUNTS only (no CODEX).
  const multiCfg = plain(example);
  delete multiCfg.CODEX;
  multiCfg.CODEX_ACCOUNTS = [
    { key: "codex-personal", label: "Personal", letter: "X", launcher: "codex", home: ".codex", bg: "#4fd6be", fg: "#1e2030" },
    { key: "codex-work", label: "Work", letter: "W", launcher: "codex -p work", home: ".codex-work", bg: "#7aa2f7", fg: "#1e2030" },
  ];
  multiCfg.CONTEXTS[1].codexAccount = "codex-work";

  const s = new Settings(), cx = fakeCx();
  s.init({ config: multiCfg }, cx);
  assert.equal(s.codexAccounts.length, 2);
  const view = s.render();
  assert.ok(find(view, "settings-add-codex"), "add Codex account button rendered");
  assert.ok(find(view, `sc-codex-${s.contexts[1].id}`), "per-context codexAccount picker rendered");
  assert.equal(s.collect().CONTEXTS[1].codexAccount, "codex-work");
  assert.equal(s.collect().CODEX_ACCOUNTS.length, 2);
  s.close();

  // Expanding a legacy CODEX config preserves its original key ("codex").
  const s2 = new Settings(), cx2 = fakeCx();
  s2.init({ config: plain(example) }, cx2);
  click(find(s2.render(), "settings-add-codex"), cx2);
  assert.equal(s2.codexAccounts.length, 2);
  s2.codexAccounts[1].inputs.label.set_value("Codex Work");
  s2.codexAccounts[1].inputs.home.set_value(".codex-work");
  const collected = s2.collect();
  assert.equal(collected.CODEX_ACCOUNTS[0].key, "codex", "original key preserved on expand");
  assert.equal(collected.CODEX_ACCOUNTS[1].key, "codex-work");
  s2.close();

  // Round-trip import of multiCfg.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relevo-multi-cfg-"));
  try {
    const file = path.join(dir, "config.mjs");
    fs.writeFileSync(file, renderConfig(multiCfg));
    const imported = plain(await import(pathToFileURL(file).href));
    assert.deepEqual(imported.CODEX_ACCOUNTS, multiCfg.CODEX_ACCOUNTS);
    assert.equal("CODEX" in imported, false);
    assert.equal(imported.CONTEXTS[1].codexAccount, "codex-work");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.ok(liveConfig.CODEX);
});

const ROOMY = { h5: { pct: 10 }, d7: { pct: 10 } };
const RUNS = "relevo.runs.accounts";
const allRoomy = { "codex-personal": ROOMY, "codex-work": ROOMY, personal: ROOMY, work: ROOMY };
const originIs = (url) => { fake.exec = (cmd, args) => ({ code: cmd === "git" && args.includes("get-url") && url ? 0 : 1, stdout: url ? `${url}\n` : "" }); };

test("a repository's origin decides its context; a folder name, then its owner folder, only without one", async (t) => {
  t.after(restoreAccountsAndContexts);
  setTwoCodexAccounts();
  fake.stored["space-folders"] = { "": { list: [{ id: "work", match: "api, web" }] } };
  originIs("git@github.com:me/api.git");
  assert.equal((await resolveRunContext("/code/personal/api")).context.key, CONTEXTS[0].key);
  assert.equal(contextOf("/code/personal/api", { remote: "me/api" }).key, CONTEXTS[0].key);
  originIs(null);
  assert.equal((await resolveRunContext("/code/x/api")).context.key, "work");
  assert.equal((await resolveRunContext("/code/your-org/other")).context.key, "work");
  assert.equal(contextOf("/code/your-org/other").key, "work");
});

test("a click in the run form keeps one role, for the context the origin names, and yields to a Codex account set later", async (t) => {
  t.after(restoreAccountsAndContexts);
  setTwoCodexAccounts();
  let answer;
  fake.exec = (cmd, args) => (cmd === "git" && args.includes("get-url") ? new Promise((resolve) => { answer = () => resolve({ code: 0, stdout: "git@github.com:your-org/app.git\n" }); }) : { code: 1, stdout: "" });
  fake.stored["relevo.runs.mode"] = "worktree";
  fake.props = { goalId: "g", overlay: "o" };
  const v = new Workflow(), cx = fakeCx();
  v.init({}, cx);
  await flush();
  v.form.root.set_value("/code/app");
  v.quotas = allRoomy;
  v.taskSetupOpen = true;
  click(find(v.render(), "workflow-reviewer-account-personal"), cx);
  await flush();
  assert.equal(fake.stored[RUNS], undefined, "nothing is saved before the origin is read");
  answer();
  await flush();
  assert.deepEqual(fake.stored[RUNS], { work: { reviewer: "personal", codexAccount: "codex-work" } });
  assert.deepEqual(v.runAccounts(), { executor: "codex-work", reviewer: "personal" });
  v.close();

  const pick = () => runAccountsFor("/code/app", allRoomy, { remote: "your-org/app" });
  // Saved before the context had a Codex account, or with the other role's automatic pick.
  for (const saved of [{ work: { executor: "codex-personal", reviewer: "work" } }, { work: { executor: "codex-personal", codexAccount: null } }, { executor: "codex-personal" }]) {
    fake.stored[RUNS] = saved;
    assert.equal(pick().executor, "codex-work", JSON.stringify(saved));
  }
  // A reviewer picked by hand isn't taken by the automatic writer.
  fake.stored[RUNS] = { work: { reviewer: "codex-work", codexAccount: "codex-work" } };
  assert.equal(pick().reviewer, "codex-work");
});

test("a run without the context's Codex account never takes another one", (t) => {
  t.after(restoreAccountsAndContexts);
  setTwoCodexAccounts();
  CODEX_ACCOUNTS[1].on = false;
  const claude = accountsMod.ACCOUNTS.splice(1);
  t.after(() => accountsMod.ACCOUNTS.push(...claude));
  const picked = runAccountsFor("/code/app", allRoomy, { remote: "your-org/app" });
  assert.deepEqual(picked, { executor: "personal", reviewer: undefined });
  assert.throws(() => refuseBlockedRun(picked, {}), /can be the reviewer/);
});

test("a key no account has any more starts nothing, and a reviewer waits for every Codex home to be known", (t) => {
  t.after(restoreAccountsAndContexts);
  setTwoCodexAccounts();
  const opts = { home: "/app", userHome: "/home/test", root: "/wt" };
  assert.equal(resolveAccount("codex-old"), null);
  assert.throws(() => launchArgv("codex-old", "hi"), /"codex-old" is not set up/);
  assert.throws(() => runArgsFor("codex-old", "reviewer", opts), /"codex-old" is not set up/);
  CODEX_ACCOUNTS[0].home = ".codex-alt";
  assert.throws(() => launchArgv("codex", "hi"), /"codex" is not set up/);
  Object.assign(CODEX_ACCOUNTS[1], { home: null, invalidHome: "/abs/codex" });
  assert.throws(() => runArgsFor("personal", "reviewer", opts), /Set the Codex home of Codex Work/);
  assert.ok(runArgsFor("personal", "executor", opts));
});

test("a Deep review that names the old codex key keeps its reviewer after a rename", (t) => {
  t.after(restoreAccountsAndContexts);
  setTwoCodexAccounts();
  const setup = [{ account: "codex", model: "", effort: "high" }];
  assert.deepEqual(deepReviewers("me/app", allRoomy, setup).map((r) => r.key), ["codex-personal"]);
  assert.deepEqual(deepReviewers("me/app", allRoomy, [{ account: "codex-old", model: "", effort: "high" }]), []);
  fake.stored["relevo.deep.last"] = setup;
  fake.props = { pr: { repo: "me/app", number: 1 }, folder: "/code/app", overlay: "o" };
  const d = new DeepReviewDialog();
  d.init({}, fakeCx());
  assert.deepEqual(d.setup().map((r) => r.account), ["codex-personal"]);
  d.close();
});

test("a second opinion on a Codex agent of no known account still goes to another provider first", (t) => {
  t.after(restoreAccountsAndContexts);
  setTwoCodexAccounts();
  assert.equal(providerFor(opinionAccount(null, allRoomy, { app: "codex" })), PROVIDERS.claude);
});

test("a dropped Codex session goes on only with the account of its folder", async (t) => {
  t.after(restoreAccountsAndContexts);
  setTwoCodexAccounts();
  CODEX_ACCOUNTS.reverse();
  const entry = { kind: "codex", session: "sess-old-1", argv: ["codex"], cwd: "/code/app", boot: "1000.1" };
  const script = () => shellScript(fake.runs.at(-1)[1].argv);
  assert.equal((await restartDroppedAgent({ ...entry, address: "t-old" })).status, "restarted");
  assert.match(script(), /^unset CODEX_HOME; .*; codex \$relevo_flag "\$@"$/, "a record from before the list ran on ~/.codex");
  const runs = fake.runs.length;
  for (const over of [{ codexHome: "/home/test/.codex-gone" }, { account: "codex-work", codexHome: "/home/test/.codex-gone" }]) {
    const r = await restartDroppedAgent({ ...entry, address: "t-gone", ...over });
    assert.equal(r.status, "skipped");
    assert.match(r.warning, /No Codex account uses \/home\/test\/\.codex-gone/);
  }
  CODEX_ACCOUNTS.find((a) => a.home === ".codex").home = ".codex-alt";
  assert.equal((await restartDroppedAgent({ ...entry, address: "t-none" })).status, "skipped");
  assert.equal(fake.runs.length, runs, "nothing opened");
});

test("a session's folder is recorded as it is when no account has it, and a new process is looked at once", async (t) => {
  t.after(restoreAccountsAndContexts);
  setTwoCodexAccounts();
  let env = "HOME=/home/test CODEX_HOME=/abs/codex";
  fake.exec = (cmd) => (cmd === "sysctl" ? { code: 0, stdout: "{ sec = 2000, usec = 1 }\n" } : { code: 0, stdout: cmd === "ps" ? `codex ${env}\n` : "" });
  fake.agents = [{ address: "t1" }];
  const term = (pid, labels) => [{ address: "t1", state: "live", agent: "codex", cwd: "/code/app", foreground: { pid, argv: ["codex"], cwd: "/code/app" }, labels: { "agent.session": "sess-abc-1", ...labels } }];
  const recorded = () => calls(/relevo\.resume=/).map((c) => JSON.parse(/relevo\.resume=(.*)$/.exec(c)[1]));
  const watch = new ReviveWatch();
  fake.terminals = term(301, {});
  await watch.tick();
  assert.equal(recorded().at(-1).codexHome, "/abs/codex");
  // Its environment can't be read: nothing is recorded, or a restart would take it for ~/.codex.
  env = "";
  fake.terminals = term(302, {});
  const before = recorded().length;
  await watch.tick();
  assert.equal(recorded().length, before);
  // The label is the last process's.
  fake.terminals = term(303, { "agent.account": "codex-work" });
  assert.equal(watch.needsCodexLabelCheck(), true);
  await watch.tick();
  assert.equal(watch.needsCodexLabelCheck(), false);
});

test("a launcher's own CODEX_HOME has to be the home of its account", () => {
  const cfg = (launcher, home) => ({ ...plain(example), CODEX: undefined, CODEX_ACCOUNTS: [{ key: "cx", label: "Cx", letter: "C", launcher, ...(home ? { home } : {}) }] });
  const errors = (launcher, home) => validate(cfg(launcher, home), { userHome: "/home/test" }).map((e) => e.at);
  const abs = "CODEX_HOME=/home/test/.codex-work codex";
  assert.deepEqual(errors(abs, ".codex-work"), []);
  for (const [launcher, home] of [[abs, null], [abs, ".codex"], [abs, ".codex-b"], ["CODEX_HOME=/other/.codex-work codex", ".codex-work"], ["CODEX_HOME=$WORK codex", ".codex"], ["CODEX_HOME=$WORK codex", null]]) {
    assert.deepEqual(errors(launcher, home), ["codex.0.home"], `${launcher} · ${home}`);
  }
  assert.deepEqual(errors("CODEX_HOME=$WORK codex", ".codex-work"), [], "only the person can say where a variable goes");
  // The same for a config.js written by hand, and nothing new for a single CODEX.
  const homeOf = (launcher, home) => { const [a] = configuredCodexAccounts(cfg(launcher, home)); return a.home ?? a.invalidHome; };
  assert.equal(homeOf(abs, ".codex-work"), ".codex-work");
  assert.equal(homeOf(abs, ".codex-b"), "/home/test/.codex-work");
  assert.equal(homeOf("CODEX_HOME=$HOME/.codex-work codex", ".codex-b"), ".codex-work");
  assert.equal(configuredCodexAccounts(cfg("CODEX_HOME=$HOME/.codex-work codex", ".codex-b"))[0].home, null);
  assert.deepEqual(validate({ ...plain(example), CODEX: { ...plain(example).CODEX, launcher: abs } }, { userHome: "/home/test" }), []);
});

test("a pause left on what is now the only Codex account doesn't count", (t) => {
  t.after(restoreAccountsAndContexts);
  fake.stored["relevo.quota.paused"] = ["codex", "work"];
  assert.deepEqual([...pausedAccounts()], ["work"]);
  setTwoCodexAccounts();
  fake.stored["relevo.quota.paused"] = ["codex-work"];
  assert.deepEqual([...pausedAccounts()], ["codex-work"]);
});

test("a run's limit is read from the quota of its terminal's own Codex account", (t) => {
  t.after(restoreAccountsAndContexts);
  setTwoCodexAccounts();
  const userHome = fs.mkdtempSync(path.join(os.tmpdir(), "relevo-limit-")), now = Date.now(), resets = Math.floor(now / 1000) + 3600;
  t.after(() => fs.rmSync(userHome, { recursive: true, force: true }));
  fs.mkdirSync(path.join(userHome, ".cache/herdr-relevo"), { recursive: true });
  fs.writeFileSync(path.join(userHome, ".cache/herdr-relevo/quota-codex-work.json"), JSON.stringify({ updated: now / 1000, rate_limits: { five_hour: { used_percentage: 100, resets_at: resets } } }));
  const actor = { state: "live", status: { app: "codex", state: "idle" }, labels: { "agent.stop": "rate_limit", "codex.home": `${userHome}/.codex-work` } };
  assert.deepEqual(limitStep({ state: "running" }, { role: "executor", at: new Date(now).toISOString() }, { state: "known", actor }, { now, userHome }), { kind: "wait", resetsAt: resets * 1000 });
});
