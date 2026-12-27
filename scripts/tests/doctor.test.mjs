// Tests for `relevo doctor --json` and `--redact` (schemaVersion 1, probes, symlinks, static config parsing, redaction).
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { install, doctor, main, readManifest } from "../relevo.mjs";
import { classifySmokeFailure, createSecretScrubber } from "../doctor-report.mjs";

const EXPECTED_TOP_KEYS = [
  "agents",
  "checks",
  "config",
  "filesOnly",
  "herdr",
  "integrity",
  "node",
  "ok",
  "platform",
  "redacted",
  "relevo",
  "schemaVersion",
  "summary",
  "tools",
];

let base, source, root, bin, lines;
const log = (line) => lines.push(line);
const put = (dir, rel, body) => {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body);
  return full;
};
const writeStub = (dir, name, body) => {
  const full = path.join(dir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(full, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return full;
};
const parseJsonLog = (out) => {
  assert.equal(out.length, 1, `expected single JSON output, got ${out.length} lines:\n${out.join("\n")}`);
  return JSON.parse(out[0]);
};

const REAL_BASH = ["/bin/bash", "/usr/bin/bash"].find((p) => fs.existsSync(p))
  ?? (process.env.PATH ?? "").split(path.delimiter).map((d) => path.join(d, "bash")).find((p) => fs.existsSync(p));

function makeStandardBin(dir) {
  if (REAL_BASH) {
    const dest = path.join(dir, "bash");
    fs.rmSync(dest, { force: true });
    fs.symlinkSync(REAL_BASH, dest);
  }
  writeStub(dir, "git", 'echo "git version 2.47.1"');
  writeStub(dir, "git-lfs", 'echo "git-lfs/3.5.1 (GitHub; darwin arm64)"');
  writeStub(dir, "gh", 'if [ "$1" = "auth" ]; then echo "Logged in to github.com account normal-user (keyring)"; echo "  - Active account: true"; exit 0; fi');
  writeStub(dir, "herdr-app", 'echo "herdr-app 0.1.21"');
  writeStub(dir, "hc", 'echo "hc 0.1.23"');
  writeStub(dir, "herdr", 'if [ "$1" = "integration" ] && [ "$2" = "status" ]; then printf "claude: current (v11) (/h/.claude/hooks/herdr-agent-state.sh)\\ncodex: outdated (v9 < v10) (/h/.codex/herdr-agent-state.sh)\\nantigravity-cli: current (v4) (/h/.gemini/hooks/herdr-agent-state.sh)\\n"; fi');
  writeStub(dir, "jq", "exit 0");
  writeStub(dir, "claude", 'echo "2.1.12 (Claude Code)"');
  writeStub(dir, "codex", 'echo "codex-cli 0.180.0"');
  writeStub(dir, "agy", 'echo "agy 1.4.2"');
  writeStub(dir, "terminal-notifier", "exit 0");
}

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-doctor-")));
  source = path.join(base, "src");
  root = path.join(base, "app");
  bin = path.join(base, "bin");
  lines = [];
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  for (const mod of ["relevo", "relevo-agents", "relevo-files", "relevo-spaces", "relevo-tabs"]) {
    put(source, `mods/${mod}/mod.json`, "{}");
    put(source, `mods/${mod}/main.js`, `// ${mod} v1\n`);
  }
  put(source, "mods/relevo/lib/a.js", "a1\n");
  put(source, "mods/relevo/config.js", 'export const ACCOUNTS = [{ key: "personal", claudeDir: ".claude" }];\nexport const QUOTA_POLLING = "passive";\n');
  put(source, "mods/relevo/hooks/relevo-labels.sh", 'echo "personal (.claude): installed"; exit 0\n');
  put(source, "layouts/relevo.json", "{}\n");
  put(source, "layouts/relevo.svg", "<svg/>\n");
  put(source, "keys.json", JSON.stringify({
    "layout:relevo": {
      "cmd-j": "relevo.next-waiting",
      "cmd-alt-p": "relevo.launch-personal",
      "cmd-alt-b": "relevo.launch-best",
    },
  }));
  put(source, "CHANGELOG.md", "# Changelog\n\n## 0.30.0 · 2026-12-25\n");
  put(source, ".nvmrc", "26\n");
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

test("healthy doctor --json emits full schemaVersion 1 report and exits 0", () => {
  install({ source, root });
  fs.mkdirSync(path.join(root, "mods/issues"), { recursive: true });
  put(root, "relevo-install/smoke.json", JSON.stringify({ app: "0.1.21", core: "0.1.23", passed: true, at: 1, failures: [] }));
  makeStandardBin(bin);

  const code = main(["doctor", "--json", "--source", source, "--root", root], {
    log,
    env: { PATH: bin, HOME: base },
  });
  assert.equal(code, 0);
  const report = parseJsonLog(lines);

  assert.deepEqual(Object.keys(report).sort(), EXPECTED_TOP_KEYS);
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.ok, true);
  assert.equal(report.redacted, false);
  assert.equal(report.filesOnly, false);
  assert.deepEqual(report.platform, { os: process.platform, arch: process.arch });

  assert.deepEqual(report.relevo, {
    installed: true,
    installedVersion: "0.30.0",
    checkoutVersion: "0.30.0",
    behindCheckoutFiles: 0,
    root,
    source,
  });

  assert.deepEqual(report.herdr, {
    appVersion: "0.1.21",
    hcVersion: "0.1.23",
    smoke: {
      status: "passed",
      due: false,
      testedApp: "0.1.21",
      testedCore: "0.1.23",
      failures: [],
    },
  });

  assert.equal(report.node.current.nvmrc, "26");
  assert.equal(report.node.current.securityFloor, null);
  assert.equal(report.node.runs.path, process.execPath);
  assert.equal(report.node.runs.exists, true);
  assert.equal(report.node.runs.executable, true);
  assert.equal(typeof report.node.runs.version, "string");
  assert.equal(report.node.runs.securityFloor, null);

  assert.deepEqual(report.tools, {
    git: { onPath: true, version: "2.47.1", meetsMin: true },
    gitLfs: { onPath: true, version: "3.5.1" },
    gh: { onPath: true, authenticated: true },
    hc: { onPath: true, version: "0.1.23" },
    jq: { onPath: true },
    terminalNotifier: { onPath: true },
  });

  assert.deepEqual(report.agents.clis, {
    claude: { onPath: true, version: "2.1.12", herdrHook: { state: "current", have: 11, want: 11 } },
    codex: { onPath: true, version: "0.180.0", herdrHook: { state: "outdated", have: 9, want: 10 } },
    agy: { onPath: true, version: "1.4.2", herdrHook: { state: "current", have: 4, want: 4 } },
  });
  assert.deepEqual(report.agents.claudeHook, {
    scriptExists: true,
    status: "ok",
    accounts: [{ account: "personal", dir: ".claude", state: "installed" }],
  });

  assert.equal(report.integrity.configPresent, true);
  assert.deepEqual(report.integrity.missingFiles, []);
  assert.deepEqual(report.integrity.changedFiles, []);
  assert.deepEqual(report.integrity.pendingNewFiles, []);
  assert.deepEqual(report.integrity.communityMods, { issues: { installed: true } });
  assert.deepEqual(report.integrity.deprecatedMods, []);
  assert.deepEqual(report.integrity.keys, { status: "ok", missingCount: 0, movedCount: 0 });
  assert.equal(report.integrity.symlinks.checkoutChecked, true);
  assert.deepEqual(report.integrity.symlinks.installedBroken, []);
  assert.deepEqual(report.integrity.symlinks.checkoutBroken, []);
  assert.deepEqual(report.integrity.symlinks.checkoutOutOfMods, []);

  assert.deepEqual(report.config, {
    present: true,
    readable: true,
    partialParse: false,
    quotaPolling: { configured: "passive", active: "passive", source: "config" },
    accountCount: 1,
  });

  assert.equal(report.summary.fail, 0);
  assert.equal(report.summary.warn, 0);
  assert.ok(report.summary.ok > 0);
  assert.equal(report.checks.length, report.summary.ok + report.summary.warn + report.summary.fail);
});

test("uninstalled root in --json mode emits full schemaVersion 1 with probes and exits 1", () => {
  makeStandardBin(bin);
  const code = main(["doctor", "--json", "--source", source, "--root", root], {
    log,
    env: { PATH: bin, HOME: base },
  });
  assert.equal(code, 1);
  const report = parseJsonLog(lines);

  assert.deepEqual(Object.keys(report).sort(), EXPECTED_TOP_KEYS);
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.ok, false);
  assert.equal(report.relevo.installed, false);
  assert.equal(report.relevo.installedVersion, null);
  assert.equal(report.relevo.behindCheckoutFiles, null);
  assert.equal(report.herdr.appVersion, "0.1.21");
  assert.equal(report.herdr.smoke, null);
  assert.equal(report.integrity.manifestFiles, 0);
  assert.deepEqual(report.integrity.missingFiles, []);
  assert.deepEqual(report.integrity.changedFiles, []);
  assert.deepEqual(report.integrity.pendingNewFiles, []);
  assert.equal(report.tools.git.version, "2.47.1");
  assert.equal(report.agents.clis.agy.herdrHook.state, "current");
  assert.equal(report.config.present, false);
  assert.deepEqual(report.config.quotaPolling, { configured: null, active: null, source: "missing-config" });
  assert.equal(report.node.runs.version, null);
  assert.equal(report.node.runs.meetsNvmrc, null);
  assert.ok(report.checks.some((c) => c.id === "not-installed" && c.level === "fail"));
});

test("--files-only --json skips program probes and does not execute node.runs", () => {
  install({ source, root });
  let probeCalls = 0;
  const result = doctor({
    source,
    root,
    filesOnly: true,
    json: true,
    env: { PATH: bin, HOME: base },
    log,
    probeNode: () => {
      probeCalls++;
      throw new Error("should not execute node.runs in --files-only");
    },
  });
  assert.equal(result.failed, 0);
  assert.equal(probeCalls, 0);
  const report = parseJsonLog(lines);
  assert.deepEqual(Object.keys(report).sort(), EXPECTED_TOP_KEYS);
  assert.equal(report.filesOnly, true);
  assert.equal(report.herdr, null);
  assert.equal(report.tools, null);
  assert.equal(report.agents, null);
  assert.equal(report.integrity.communityMods, null);
  assert.equal(report.integrity.deprecatedMods, null);
  assert.equal(report.integrity.keys, null);
  assert.equal(report.node.runs.exists, true);
  assert.equal(report.node.runs.executable, true);
  assert.equal(report.node.runs.version, null);
  assert.equal(report.node.runs.meetsNvmrc, null);
});

test("symlink integrity: dangling checkout symlink fails without crashing and skips plan", () => {
  install({ source, root });
  fs.symlinkSync("../relevo/lib/does-not-exist.js", path.join(source, "mods/relevo-spaces/dangling.js"));
  const result = doctor({ source, root, filesOnly: true, json: true, env: { PATH: bin, HOME: base }, log });
  assert.equal(result.failed, 1);
  const report = parseJsonLog(lines);
  assert.equal(report.relevo.behindCheckoutFiles, null);
  assert.deepEqual(report.integrity.symlinks.checkoutBroken, ["mods/relevo-spaces/dangling.js"]);
  assert.ok(report.checks.some((c) => c.id === "symlinks-checkout" && c.level === "fail"));
});

test("symlink integrity: checkout escape warns, incomplete checkout and missing keys.json do not crash", () => {
  install({ source, root });
  put(base, "outside.js", "x\n");
  fs.symlinkSync(path.join(base, "outside.js"), path.join(source, "mods/relevo-spaces/escape.js"));
  fs.rmSync(path.join(source, "mods/relevo-files/mod.json"));
  fs.rmSync(path.join(source, "keys.json"));
  fs.mkdirSync(path.join(root, "mods/issues"), { recursive: true });
  makeStandardBin(bin);

  const result = doctor({ source, root, json: true, env: { PATH: bin, HOME: base }, log });
  assert.equal(result.failed, 0);
  const report = parseJsonLog(lines);
  assert.equal(report.relevo.behindCheckoutFiles, null);
  assert.deepEqual(report.integrity.symlinks.checkoutOutOfMods, ["mods/relevo-spaces/escape.js"]);
  assert.equal(report.integrity.keys.status, "skipped");
  assert.ok(report.checks.some((c) => c.id === "symlinks-checkout-escape" && c.level === "warn"));
});

test("symlink integrity: broken manifest symlink fails once; user broken icon warns; dotfile lock ignored; broken keys.json symlink warns", () => {
  install({ source, root });
  // Replace a manifest file with a dangling symlink -> already in missingFiles, must not double-fail.
  fs.rmSync(path.join(root, "mods/relevo/lib/a.js"));
  fs.symlinkSync("/nonexistent/target/a.js", path.join(root, "mods/relevo/lib/a.js"));
  // Unrecorded user icon broken symlink -> warn only.
  fs.mkdirSync(path.join(root, "mods/relevo/icons"), { recursive: true });
  fs.symlinkSync("/nonexistent/icon.png", path.join(root, "mods/relevo/icons/custom.png"));
  // Dotfile lock symlink -> ignored.
  fs.symlinkSync("user@host.1234", path.join(root, "mods/relevo/.#config.js"));
  // Broken keys.json symlink -> warn.
  fs.rmSync(path.join(root, "keys.json"));
  fs.symlinkSync(path.join(base, "missing-keys.json"), path.join(root, "keys.json"));

  const result = doctor({ source, root, filesOnly: true, json: true, env: { PATH: bin, HOME: base }, log });
  assert.equal(result.failed, 1, "only the missing manifest file should fail");
  const report = parseJsonLog(lines);
  assert.deepEqual(report.integrity.missingFiles, ["mods/relevo/lib/a.js"]);
  assert.deepEqual(report.integrity.symlinks.installedBroken, [
    "mods/relevo/icons/custom.png",
    "mods/relevo/lib/a.js",
  ]);
  assert.equal(report.integrity.symlinks.keysSymlink, true);
  assert.equal(report.integrity.symlinks.keysTargetExists, false);
  assert.equal(report.checks.filter((c) => c.level === "fail").length, 1);
  assert.ok(report.checks.some((c) => c.id === "symlinks-installed-extra" && c.level === "warn"));
  assert.ok(report.checks.some((c) => c.id === "symlinks-keys" && c.level === "warn"));
  // Confirm unrecorded broken icon alone exits 0.
  lines = [];
  install({ source, root }); // restores manifest a.js
  fs.rmSync(path.join(root, "keys.json"));
  put(root, "keys.json", "{}");
  const warnOnly = doctor({ source, root, filesOnly: true, json: true, env: { PATH: bin, HOME: base }, log });
  assert.equal(warnOnly.failed, 0);
  const warnReport = parseJsonLog(lines);
  assert.equal(warnReport.ok, true);
  assert.ok(warnReport.checks.some((c) => c.id === "symlinks-installed-extra" && c.level === "warn"));
});

test("gh auth treats exit 1 with active account as authenticated in text and JSON, never leaking username or token", () => {
  install({ source, root });
  fs.mkdirSync(path.join(root, "mods/issues"), { recursive: true });
  makeStandardBin(bin);
  const secretToken = ["ghp", "1234567890abcdefghijklmnop"].join("_");
  writeStub(bin, "gh", `printf '%s\\n' \\
  "github.com" \\
  "  ✓ Logged in to github.com account alice-gh-secret (keyring)" \\
  "  - Active account: true" \\
  "  - Token: ${secretToken}" \\
  "  X Failed to log in to github.com account broken-other (keyring)" >&2
exit 1`);

  // JSON mode (without --redact)
  const jsonRes = doctor({ source, root, json: true, env: { PATH: bin, HOME: base }, log });
  assert.equal(jsonRes.failed, 0);
  const rawJson = lines[0];
  const report = parseJsonLog(lines);
  assert.equal(report.tools.gh.onPath, true);
  assert.equal(report.tools.gh.authenticated, true);
  assert.ok(!report.checks.some((c) => c.id === "gh-auth" && c.level === "warn"));
  assert.ok(!rawJson.includes("alice-gh-secret"));
  assert.ok(!rawJson.includes(secretToken));

  // Text mode (without --redact)
  lines = [];
  doctor({ source, root, json: false, env: { PATH: bin, HOME: base }, log });
  const rawText = lines.join("\n");
  assert.ok(!rawText.includes("gh is not signed in"), rawText);
  assert.ok(!rawText.includes("alice-gh-secret"));
  assert.ok(!rawText.includes(secretToken));

  // Exit 1 with NO active account -> unauthenticated + warn
  writeStub(bin, "gh", 'echo "You are not logged into any GitHub hosts." >&2; exit 1');
  lines = [];
  doctor({ source, root, json: true, env: { PATH: bin, HOME: base }, log });
  const unauth = parseJsonLog(lines);
  assert.equal(unauth.tools.gh.authenticated, false);
  assert.ok(unauth.checks.some((c) => c.id === "gh-auth" && c.level === "warn"));
});

test("git version parsing with suffix, optional git-lfs, agy hook mapping, missing bash, and all 5 hook states", () => {
  put(source, "mods/relevo/hooks/relevo-labels.sh", `printf '%s\\n' \\
  "acct1 (.claude): installed" \\
  "acct2 (.claude-work): outdated" \\
  "acct3 (.claude-oss): not installed" \\
  "acct4 (.claude-gone): no such folder, skipped" \\
  "acct5 (.claude-bad): settings.json is not valid JSON, left as it is"
exit 1`);
  install({ source, root });
  fs.mkdirSync(path.join(root, "mods/issues"), { recursive: true });
  makeStandardBin(bin);
  fs.rmSync(path.join(bin, "git-lfs"));
  writeStub(bin, "git", 'echo "git version 2.47.1.windows.1"');

  const res = doctor({ source, root, json: true, env: { PATH: bin, HOME: base }, log });
  assert.equal(res.failed, 0);
  const report = parseJsonLog(lines);
  assert.deepEqual(report.tools.git, { onPath: true, version: "2.47.1.windows.1", meetsMin: true });
  assert.deepEqual(report.tools.gitLfs, { onPath: false, version: null });
  assert.deepEqual(report.agents.clis.agy.herdrHook, { state: "current", have: 4, want: 4 });
  assert.equal(report.agents.claudeHook.status, "warn");
  assert.deepEqual(report.agents.claudeHook.accounts, [
    { account: "acct1", dir: ".claude", state: "installed" },
    { account: "acct2", dir: ".claude-work", state: "outdated" },
    { account: "acct3", dir: ".claude-oss", state: "not installed" },
    { account: "acct4", dir: ".claude-gone", state: "no such folder, skipped" },
    { account: "acct5", dir: ".claude-bad", state: "invalid-json" },
  ]);

  // Old git (< 2.40.0) warns, missing bash sets claudeHook.status = "skipped".
  writeStub(bin, "git", 'echo "git version 2.39.5 (Apple Git-154)"');
  fs.rmSync(path.join(bin, "bash"), { force: true });
  lines = [];
  doctor({ source, root, json: true, env: { PATH: bin, HOME: base }, log });
  const oldReport = parseJsonLog(lines);
  assert.equal(oldReport.tools.git.meetsMin, false);
  assert.ok(oldReport.checks.some((c) => c.id === "git-version" && c.level === "warn"));
  assert.equal(oldReport.agents.claudeHook.status, "skipped");
});

test("static config.js parser handles QUOTA_POLLING modes, computed exports, and syntax errors without executing code", () => {
  install({ source, root });
  const sideEffect = path.join(base, "pwned");

  // direct
  put(root, "mods/relevo/config.js", 'export const ACCOUNTS = [{ key: "a" }, { key: "b" }];\nexport const QUOTA_POLLING = "direct";\n');
  lines = [];
  doctor({ source, root, filesOnly: true, json: true, log });
  assert.deepEqual(parseJsonLog(lines).config, {
    present: true, readable: true, partialParse: false,
    quotaPolling: { configured: "direct", active: "direct", source: "config" },
    accountCount: 2,
  });

  // unset -> default direct
  put(root, "mods/relevo/config.js", 'export const ACCOUNTS = [{ key: "a" }];\n');
  lines = [];
  doctor({ source, root, filesOnly: true, json: true, log });
  assert.deepEqual(parseJsonLog(lines).config.quotaPolling, { configured: null, active: "direct", source: "default" });

  // invalid value -> warns, active direct
  put(root, "mods/relevo/config.js", 'export const ACCOUNTS = [{ key: "a" }];\nexport const QUOTA_POLLING = "bogus";\n');
  lines = [];
  doctor({ source, root, filesOnly: true, json: true, log });
  const inv = parseJsonLog(lines);
  assert.deepEqual(inv.config.quotaPolling, { configured: null, active: "direct", source: "invalid" });
  assert.ok(inv.checks.some((c) => c.id === "quota-polling" && c.level === "warn"));

  // missing config.js
  fs.rmSync(path.join(root, "mods/relevo/config.js"));
  lines = [];
  doctor({ source, root, filesOnly: true, json: true, log });
  const miss = parseJsonLog(lines);
  assert.equal(miss.config.present, false);
  assert.deepEqual(miss.config.quotaPolling, { configured: null, active: null, source: "missing-config" });

  // computed exports with side effect (MUST NOT execute!)
  put(root, "mods/relevo/config.js", `
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(sideEffect)}, "ran");
export const ACCOUNTS = buildAccounts();
export const QUOTA_POLLING = process.env.MODE ?? "passive";
`);
  lines = [];
  doctor({ source, root, filesOnly: true, json: true, log });
  assert.equal(fs.existsSync(sideEffect), false, "config.js must never be executed");
  const dyn = parseJsonLog(lines);
  assert.equal(dyn.config.present, true);
  assert.equal(dyn.config.readable, true);
  assert.equal(dyn.config.partialParse, true);
  assert.equal(dyn.config.accountCount, null);
  assert.deepEqual(dyn.config.quotaPolling, { configured: null, active: null, source: "unreadable" });

  // syntax-broken config.js -> readable: false, never throws, fail-closed under --redact
  put(root, "mods/relevo/config.js", 'export const ACCOUNTS = [{ key: "secret-acct", claudeDir: ".claude-secret"');
  put(root, "keys.json", "{}");
  put(source, "keys.json", JSON.stringify({
    "layout:relevo": { "cmd-j": "relevo.next-waiting", "cmd-alt-s": "relevo.launch-secret-acct" },
  }));
  put(root, "mods/relevo/hooks/relevo-labels.sh", 'echo "secret-acct (.claude-secret): outdated"; exit 1\n');
  fs.mkdirSync(path.join(root, "mods/issues"), { recursive: true });
  makeStandardBin(bin);
  lines = [];
  doctor({ source, root, json: true, redact: true, env: { PATH: bin, HOME: base }, log });
  const rawBroken = lines[0];
  const broken = parseJsonLog(lines);
  assert.equal(broken.config.present, true);
  assert.equal(broken.config.readable, false);
  assert.deepEqual(broken.config.quotaPolling, { configured: null, active: null, source: "unreadable" });
  assert.ok(!rawBroken.includes("secret-acct"), `leaked secret-acct:\n${rawBroken}`);
  assert.ok(!rawBroken.includes(".claude-secret"), `leaked .claude-secret:\n${rawBroken}`);
  assert.deepEqual(broken.agents.claudeHook.accounts, [{ account: "<account-1>", dir: "<account-1-dir>", state: "outdated" }]);
  const keysCheck = broken.checks.find((c) => c.id === "keys");
  assert.ok(keysCheck && !keysCheck.message.includes("relevo.launch-"), keysCheck?.message);
});

test("class-level --redact invariance in JSON and text modes across paths, accounts, smoke, and secrets", () => {
  // Real home and a symlink alias to mimic macOS /var -> /private/var behavior.
  const realHome = path.join(base, "real-homes", "jdoe-sentinel");
  const symHome = path.join(base, "sym-home");
  fs.mkdirSync(realHome, { recursive: true });
  fs.symlinkSync(realHome, symHome);

  const customSource = path.join(realHome, "work", "secret-org", "secret-repo");
  const customRoot = path.join(realHome, "clients", "secret-client", "herdr-app");
  const customNode = writeStub(path.join(realHome, "clients", "secret-client", "bin"), "node", 'echo "v26.1.0"');
  fs.mkdirSync(customRoot, { recursive: true });
  for (const mod of ["relevo", "relevo-agents", "relevo-files", "relevo-spaces", "relevo-tabs"]) {
    put(customSource, `mods/${mod}/mod.json`, "{}");
    put(customSource, `mods/${mod}/main.js`, `// ${mod}\n`);
  }
  put(customSource, "mods/relevo/config.js", `
export const ACCOUNTS = [
  { key: "claude", label: "Default", claudeDir: ".claude-acme" },
  { key: "p", label: "Solo", claudeDir: ".claude-p" },
  { key: "acme-prod", label: "Acme Prod", claudeDir: ".claude-acme-prod" },
];
export const CONTEXTS = [
  { key: "default", label: "Default", account: "claude" },
  { key: "acme", label: "Acme", account: "acme-prod", orgs: ["secret-org"] },
];
export const REPOS_ROOT = "clients/secret-client/repos";
export const QUOTA_POLLING = "passive";
`);
  put(customSource, "mods/relevo/hooks/relevo-labels.sh", `printf '%s\\n' \\
  "claude (.claude-acme): outdated" \\
  "p (.claude-p): not installed" \\
  "acme-prod (.claude-acme-prod): installed"
exit 1`);
  put(customSource, "layouts/relevo.json", "{}\n");
  put(customSource, "layouts/relevo.svg", "<svg/>\n");
  put(customSource, "keys.json", JSON.stringify({
    "layout:relevo": {
      "cmd-j": "relevo.next-waiting",
      "cmd-alt-b": "relevo.launch-best",
      "cmd-alt-p": "relevo.launch-p",
      "cmd-alt-a": "relevo.launch-acme-prod",
    },
  }));
  put(customSource, "CHANGELOG.md", "## 0.30.0\n");
  put(customSource, ".nvmrc", "26\n");

  install({ source: customSource, root: customRoot });
  put(customRoot, "relevo-install/node", `${customNode}\n`);
  fs.mkdirSync(path.join(customRoot, "mods/issues"), { recursive: true });
  fs.mkdirSync(path.join(customRoot, "mods/space-folders"), { recursive: true });
  put(customRoot, "keys.json", "{}");
  put(customRoot, "relevo-install/smoke.json", JSON.stringify({
    app: "0.1.21",
    core: "0.1.23",
    passed: false,
    at: 1,
    failures: [
      "hc get my-mac-sentinel/term-1 --json is not JSON",
      "the window reports 2 errors: Error at /Users/jdoe-sentinel/clients/secret-client/x token tok_unknown_99887766 op://My Secret Vault/My Secret Item/token",
      "mod relevo does not load: boom secret_env_val_xyz",
    ],
  }));

  makeStandardBin(bin);
  const fakeGhEnvToken = ["ghp", "secretEnvTokenValue123456"].join("_");
  const fakeAnthropicKey = ["sk", "ant", "api03", "secretKeyValue987654"].join("-");
  const env = {
    PATH: bin,
    HOME: symHome,
    GH_TOKEN: fakeGhEnvToken,
    ANTHROPIC_API_KEY: fakeAnthropicKey,
    CUSTOM_API_KEY: "secret_env_val_xyz",
  };

  const sentinels = [
    "jdoe-sentinel",
    "secret-client",
    "secret-org",
    "secret-repo",
    "acme-prod",
    "Acme Prod",
    ".claude-acme",
    ".claude-p",
    ".claude-acme-prod",
    "my-mac-sentinel",
    "tok_unknown_99887766",
    "My Secret Vault",
    "My Secret Item",
    fakeGhEnvToken,
    fakeAnthropicKey,
    "secret_env_val_xyz",
  ];

  // JSON --redact
  lines = [];
  doctor({ source: customSource, root: customRoot, json: true, redact: true, env, log });
  const rawJson = lines[0];
  const report = parseJsonLog(lines);
  assert.equal(report.redacted, true);
  assert.equal(report.relevo.root, "<herdr-root>");
  assert.equal(report.relevo.source, "<repo>");
  assert.equal(report.node.runs.path, "<node-path>");
  assert.deepEqual(report.herdr.smoke.failures, ["hc-get", "window-errors:2", "mod-load:relevo"]);
  assert.deepEqual(report.agents.claudeHook.accounts, [
    { account: "claude", dir: "<account-1-dir>", state: "outdated" },
    { account: "<account-2>", dir: "<account-2-dir>", state: "not installed" },
    { account: "<account-3>", dir: "<account-3-dir>", state: "installed" },
  ]);
  const keysMsg = report.checks.find((c) => c.id === "keys")?.message ?? "";
  assert.ok(keysMsg.includes("relevo.launch-best"), keysMsg);
  assert.ok(keysMsg.includes("relevo.launch-<account-2>"), keysMsg);
  assert.ok(keysMsg.includes("relevo.launch-<account-3>"), keysMsg);
  for (const s of sentinels) {
    assert.ok(!rawJson.includes(s), `JSON --redact leaked sentinel "${s}":\n${rawJson}`);
  }

  // Text --redact
  lines = [];
  doctor({ source: customSource, root: customRoot, json: false, redact: true, env, log });
  const rawText = lines.join("\n");
  assert.ok(rawText.includes("Runs use <node-path>"), rawText);
  assert.ok(rawText.includes("Remove <herdr-root>/mods/space-folders"), rawText);
  assert.ok(rawText.includes("smoke failed on herdr-app 0.1.21 / hc 0.1.23: hc-get"), rawText);
  assert.ok(rawText.includes("claude (<account-1-dir>): outdated"), rawText);
  assert.ok(rawText.includes("bash <herdr-root>/mods/relevo/hooks/relevo-labels.sh --install"), rawText);
  for (const s of sentinels) {
    assert.ok(!rawText.includes(s), `text --redact leaked sentinel "${s}":\n${rawText}`);
  }

  // Default root (~/.config/herdr-app) and allowlisted nvm node path keep normalized ~/ form.
  const defaultRoot = path.join(realHome, ".config/herdr-app");
  const nvmNode = writeStub(path.join(realHome, ".nvm/versions/node/v26.1.0/bin"), "node", 'echo "v26.1.0"');
  fs.mkdirSync(defaultRoot, { recursive: true });
  install({ source: customSource, root: defaultRoot });
  put(defaultRoot, "relevo-install/node", `${nvmNode}\n`);
  lines = [];
  doctor({ source: customSource, root: defaultRoot, filesOnly: true, json: true, redact: true, env, log });
  const defReport = parseJsonLog(lines);
  assert.equal(defReport.relevo.root, "~/.config/herdr-app");
  assert.equal(defReport.node.runs.path, "~/.nvm/versions/node/v26.1.0/bin/node");
  assert.ok(!lines[0].includes("jdoe-sentinel"));
});

test("schema-collision account/org names never corrupt enums, shipped paths, or placeholders under --redact", () => {
  put(source, "mods/relevo/config.js", `
export const ACCOUNTS = [
  { key: "direct", label: "Direct", claudeDir: ".claude-direct" },
  { key: "main", label: "Main", claudeDir: ".claude-main" },
  { key: "account", label: "Account", claudeDir: ".claude-account" },
];
export const CONTEXTS = [
  { key: "default", label: "Default", account: "direct" },
  { key: "r", label: "Repo", account: "main", orgs: ["repo"] },
];
export const QUOTA_POLLING = "direct";
`);
  put(source, "mods/relevo/hooks/relevo-labels.sh", `printf '%s\\n' \\
  "direct (.claude-direct): outdated" \\
  "main (.claude-main): installed" \\
  "account (.claude-account): not installed"
exit 1`);
  put(source, "keys.json", JSON.stringify({
    "layout:relevo": {
      "cmd-j": "relevo.next-waiting",
      "cmd-1": "relevo.launch-direct",
      "cmd-2": "relevo.launch-main",
      "cmd-3": "relevo.launch-account",
    },
  }));
  install({ source, root });
  fs.rmSync(path.join(root, "mods/relevo/main.js"));
  fs.mkdirSync(path.join(root, "mods/issues"), { recursive: true });
  put(root, "keys.json", "{}");
  makeStandardBin(bin);

  lines = [];
  doctor({ source, root, json: true, redact: true, env: { PATH: bin, HOME: base }, log });
  const report = parseJsonLog(lines);

  assert.equal(report.config.quotaPolling.active, "direct");
  assert.equal(report.config.quotaPolling.configured, "direct");
  assert.deepEqual(report.integrity.missingFiles, ["mods/relevo/main.js"]);
  assert.ok(report.checks.some((c) => c.message === "missing: mods/relevo/main.js. Run install."));
  assert.equal(report.relevo.source, "<repo>");
  assert.deepEqual(report.agents.claudeHook.accounts, [
    { account: "<account-1>", dir: "<account-1-dir>", state: "outdated" },
    { account: "<account-2>", dir: "<account-2-dir>", state: "installed" },
    { account: "<account-3>", dir: "<account-3-dir>", state: "not installed" },
  ]);
  const keysMsg = report.checks.find((c) => c.id === "keys")?.message ?? "";
  assert.ok(keysMsg.includes("relevo.launch-<account-1>"), keysMsg);
  assert.ok(keysMsg.includes("relevo.launch-<account-2>"), keysMsg);
  assert.ok(keysMsg.includes("relevo.launch-<account-3>"), keysMsg);
  assert.ok(!keysMsg.includes("relevo.launch-direct"));
  assert.ok(!keysMsg.includes("relevo.launch-main"));
  assert.ok(!keysMsg.includes("relevo.launch-account"));
});

test("main() catch emits valid schemaVersion 1 error envelope under --json and fixed message under --json --redact", () => {
  const fakeSk = ["sk", "1234567890abcdef1234"].join("-");
  const secretErr = new Error(`failed with https://user:pass123@example.com ${fakeSk} op://Private Vault/Item/secret secret_token_99999`);
  const env = { PATH: bin, HOME: base, CUSTOM_TOKEN: "secret_token_99999" };

  // Without --redact: valid schemaVersion 1 + baseline secret scrubbing.
  lines = [];
  const code1 = main(["doctor", "--json", "--root", root], {
    log,
    env,
    doctorFn: () => { throw secretErr; },
  });
  assert.equal(code1, 1);
  const env1 = parseJsonLog(lines);
  assert.deepEqual(Object.keys(env1).sort(), EXPECTED_TOP_KEYS);
  assert.equal(env1.schemaVersion, 1);
  assert.equal(env1.ok, false);
  assert.equal(env1.redacted, false);
  assert.equal(env1.relevo, null);
  assert.equal(env1.herdr, null);
  assert.equal(env1.node, null);
  assert.equal(env1.tools, null);
  assert.equal(env1.agents, null);
  assert.equal(env1.integrity, null);
  assert.equal(env1.config, null);
  assert.deepEqual(env1.summary, { ok: 0, warn: 0, fail: 1 });
  assert.equal(env1.checks.length, 1);
  assert.equal(env1.checks[0].id, "internal-error");
  assert.equal(env1.checks[0].level, "fail");
  assert.ok(!env1.checks[0].message.includes("pass123"));
  assert.ok(!env1.checks[0].message.includes(fakeSk));
  assert.ok(!env1.checks[0].message.includes("Private Vault"));
  assert.ok(!env1.checks[0].message.includes("secret_token_99999"));

  // With --redact: fixed message, zero error.message content.
  lines = [];
  const code2 = main(["doctor", "--json", "--redact", "--files-only", "--root", root], {
    log,
    env,
    doctorFn: () => { throw new Error("unique-crash-detail-xyz"); },
  });
  assert.equal(code2, 1);
  const env2 = parseJsonLog(lines);
  assert.deepEqual(Object.keys(env2).sort(), EXPECTED_TOP_KEYS);
  assert.equal(env2.redacted, true);
  assert.equal(env2.filesOnly, true);
  assert.deepEqual(env2.checks, [{ level: "fail", id: "internal-error", message: "Internal error running doctor" }]);
  assert.ok(!lines[0].includes("unique-crash-detail-xyz"));
});

test("--redact is rejected with exit 2 on non-doctor commands", () => {
  lines = [];
  assert.equal(main(["install", "--redact", "--source", source, "--root", root], { log, env: { HOME: base } }), 2);
  assert.ok(lines.some((l) => l.includes("--redact is only supported with doctor")), lines.join("\n"));
  lines = [];
  assert.equal(main(["stats", "--redact", "--root", root], { log, env: { HOME: base } }), 2);
  assert.ok(lines.some((l) => l.includes("--redact is only supported with doctor")), lines.join("\n"));
});

test("createSecretScrubber does not drop or bleed buffered tails across consecutive strings", () => {
  const scrub = createSecretScrubber({ CUSTOM_SECRET: "superSecretValue123" });
  assert.equal(scrub("prefix superSecret"), "prefix superSecret");
  assert.equal(scrub("Value123 suffix"), "Value123 suffix");
  assert.equal(scrub("full superSecretValue123 here"), "full [REDACTED] here");
  assert.equal(scrub("trailing ok"), "trailing ok");
});

test("classifySmokeFailure maps all known smoke messages and falls back to other", () => {
  assert.equal(classifySmokeFailure("herdr-app does not answer --version"), "herdr-app-version");
  assert.equal(classifySmokeFailure("hc does not answer --version"), "hc-version");
  assert.equal(classifySmokeFailure("no Relevo mod is installed in /Users/alice/mods"), "no-relevo-mods");
  assert.equal(classifySmokeFailure("mod relevo-tabs does not load: SyntaxError"), "mod-load:relevo-tabs");
  assert.equal(classifySmokeFailure("mod private-mod does not load: boom"), "mod-load:other");
  assert.equal(classifySmokeFailure("herdr-app status no longer lists errors"), "herdr-status-schema");
  assert.equal(classifySmokeFailure("the window reports 3 errors: /Users/alice/foo"), "window-errors:3");
  assert.equal(classifySmokeFailure("hc ls --json no longer lists terminals: err"), "hc-ls");
  assert.equal(classifySmokeFailure("hc ls --json: a terminal lacks address or state"), "hc-ls-schema");
  assert.equal(classifySmokeFailure("hc get my-host/t1 --json is not JSON"), "hc-get");
  assert.equal(classifySmokeFailure("hc get --json lacks state, labels"), "hc-get-schema");
  assert.equal(classifySmokeFailure("hc read my-host/t1 failed: denied"), "hc-read");
  assert.equal(classifySmokeFailure("unexpected arbitrary failure /Users/alice"), "other");
});

test("missing .nvmrc sets nvmrc to null and meetsNvmrc to true", () => {
  fs.rmSync(path.join(source, ".nvmrc"));
  install({ source, root });
  lines = [];
  doctor({ source, root, filesOnly: true, json: true, env: { PATH: bin, HOME: base }, log });
  const report = parseJsonLog(lines);
  assert.equal(report.node.current.nvmrc, null);
  assert.equal(report.node.current.meetsNvmrc, true);
  assert.equal(report.node.current.securityFloor, null);
});

test("main() text-mode doctor catch scrubs secrets and uses fixed message under --redact", () => {
  const fakeSk = ["sk", "1234567890abcdef1234"].join("-");
  const secretErr = new Error(`boom at /private/secret/path ${fakeSk} secret_token_99999`);
  const env = { PATH: bin, HOME: base, CUSTOM_TOKEN: "secret_token_99999" };

  lines = [];
  assert.equal(main(["doctor", "--root", root], { log, env, doctorFn: () => { throw secretErr; } }), 1);
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes(fakeSk), lines[0]);
  assert.ok(!lines[0].includes("secret_token_99999"), lines[0]);

  lines = [];
  assert.equal(main(["doctor", "--redact", "--root", root], { log, env, doctorFn: () => { throw secretErr; } }), 1);
  assert.deepEqual(lines, ["relevo: Internal error running doctor"]);
});

test("checkout broken and escaping symlinks are redacted under --redact in JSON and text modes", () => {
  install({ source, root });
  put(base, "outside-secret.js", "x\n");
  fs.symlinkSync("../relevo/lib/missing.js", path.join(source, "mods/relevo-spaces/acme-secret-broken.js"));
  fs.symlinkSync(path.join(base, "outside-secret.js"), path.join(source, "mods/relevo-spaces/acme-secret-escape.js"));

  lines = [];
  const res = doctor({ source, root, filesOnly: true, json: true, redact: true, env: { PATH: bin, HOME: base }, log });
  assert.equal(res.failed, 1);
  const rawJson = lines[0];
  const report = parseJsonLog(lines);
  assert.ok(!rawJson.includes("acme-secret-broken"), rawJson);
  assert.ok(!rawJson.includes("acme-secret-escape"), rawJson);
  assert.deepEqual(report.integrity.symlinks.checkoutBroken, ["<untracked-symlink-1>"]);
  assert.deepEqual(report.integrity.symlinks.checkoutOutOfMods, ["<untracked-symlink-1>"]);

  lines = [];
  doctor({ source, root, filesOnly: true, json: false, redact: true, env: { PATH: bin, HOME: base }, log });
  const rawText = lines.join("\n");
  assert.ok(!rawText.includes("acme-secret-broken"), rawText);
  assert.ok(!rawText.includes("acme-secret-escape"), rawText);
});

test("runs-node rejects directories and relative paths as non-executable", () => {
  install({ source, root });
  put(root, "relevo-install/node", `${base}\n`);
  lines = [];
  const dirRes = doctor({ source, root, filesOnly: true, json: true, env: { PATH: bin, HOME: base }, log });
  assert.equal(dirRes.failed, 1);
  const dirReport = parseJsonLog(lines);
  assert.equal(dirReport.node.runs.exists, false);
  assert.equal(dirReport.node.runs.executable, false);

  put(root, "relevo-install/node", "relative/node\n");
  lines = [];
  const relRes = doctor({ source, root, filesOnly: true, json: true, env: { PATH: bin, HOME: base }, log });
  assert.equal(relRes.failed, 1);
  const relReport = parseJsonLog(lines);
  assert.equal(relReport.node.runs.exists, false);
  assert.equal(relReport.node.runs.executable, false);

  // Existing regular file without +x reports exists: true, executable: false.
  const nonExecNode = path.join(base, "non-exec-node");
  fs.writeFileSync(nonExecNode, "#!/bin/sh\necho v26.1.0\n", { mode: 0o644 });
  put(root, "relevo-install/node", `${nonExecNode}\n`);
  lines = [];
  const noExecRes = doctor({ source, root, filesOnly: true, json: true, env: { PATH: bin, HOME: base }, log });
  assert.equal(noExecRes.failed, 1);
  const noExecReport = parseJsonLog(lines);
  assert.equal(noExecReport.node.runs.exists, true);
  assert.equal(noExecReport.node.runs.executable, false);
});

test("doctor does not hang on FIFO config.js or smoke.json", { timeout: 3000 }, () => {
  install({ source, root });
  const cfgPath = path.join(root, "mods/relevo/config.js");
  const smokePath = path.join(root, "relevo-install/smoke.json");
  fs.rmSync(cfgPath);
  const mk1 = spawnSync("mkfifo", [cfgPath]);
  if (mk1.error || mk1.status !== 0) return; // skip only if mkfifo unavailable
  const mk2 = spawnSync("mkfifo", [smokePath]);
  if (mk2.error || mk2.status !== 0) return;
  makeStandardBin(bin);
  lines = [];
  doctor({ source, root, json: true, env: { PATH: bin, HOME: base }, log });
  const report = parseJsonLog(lines);
  assert.equal(report.config.present, true);
  assert.equal(report.config.readable, false);
  assert.deepEqual(report.config.quotaPolling, { configured: null, active: null, source: "unreadable" });
  assert.equal(report.herdr.smoke.status, "due");
});

test("static config.js parser fails closed on export lists, comma-separated exports, same-line exports, regexes, and deep nesting", () => {
  install({ source, root });

  // export { ... } re-export -> marks ACCOUNTS & QUOTA_POLLING unparsed (fail-closed)
  put(root, "mods/relevo/config.js", 'const ACCOUNTS = [{ key: "secret" }];\nconst QUOTA_POLLING = "passive";\nexport { ACCOUNTS, QUOTA_POLLING };\n');
  lines = [];
  doctor({ source, root, filesOnly: true, json: true, log });
  const reexp = parseJsonLog(lines);
  assert.equal(reexp.config.partialParse, true);
  assert.equal(reexp.config.accountCount, null);
  assert.deepEqual(reexp.config.quotaPolling, { configured: null, active: null, source: "unreadable" });

  // comma-separated dynamic exports -> marks all declarators unparsed
  put(root, "mods/relevo/config.js", 'export const FOO = fn(), ACCOUNTS = getAccts(), QUOTA_POLLING = getMode();\n');
  lines = [];
  doctor({ source, root, filesOnly: true, json: true, log });
  const comma = parseJsonLog(lines);
  assert.equal(comma.config.partialParse, true);
  assert.equal(comma.config.accountCount, null);
  assert.deepEqual(comma.config.quotaPolling, { configured: null, active: null, source: "unreadable" });

  // same-line export after a function declaration -> still parsed
  put(root, "mods/relevo/config.js", 'function f() {} export const QUOTA_POLLING = "passive";\n');
  lines = [];
  doctor({ source, root, filesOnly: true, json: true, log });
  assert.deepEqual(parseJsonLog(lines).config.quotaPolling, { configured: "passive", active: "passive", source: "config" });

  // regex literal containing quotes before export -> does not confuse scanner
  put(root, "mods/relevo/config.js", 'const re = /["\']/;\nexport const QUOTA_POLLING = "passive";\n');
  lines = [];
  doctor({ source, root, filesOnly: true, json: true, log });
  assert.deepEqual(parseJsonLog(lines).config.quotaPolling, { configured: "passive", active: "passive", source: "config" });

  // semicolon-free export { FOO } followed by another export does not swallow the next export
  put(root, "mods/relevo/config.js", 'const FOO = 1\nexport { FOO }\nexport const QUOTA_POLLING = "passive"\n');
  lines = [];
  doctor({ source, root, filesOnly: true, json: true, log });
  assert.deepEqual(parseJsonLog(lines).config.quotaPolling, { configured: "passive", active: "passive", source: "config" });

  // semicolon-free re-export `export { FOO } from "./x.js"` followed by another export
  put(root, "mods/relevo/config.js", 'export { FOO } from "./other.js"\nexport const QUOTA_POLLING = "passive"\n');
  lines = [];
  doctor({ source, root, filesOnly: true, json: true, log });
  assert.deepEqual(parseJsonLog(lines).config.quotaPolling, { configured: "passive", active: "passive", source: "config" });

  // excessive nesting -> capped safely as unreadable
  put(root, "mods/relevo/config.js", `export const ACCOUNTS = ${"[".repeat(200)}${"]".repeat(200)};\n`);
  lines = [];
  doctor({ source, root, filesOnly: true, json: true, log });
  const deep = parseJsonLog(lines);
  assert.equal(deep.config.readable, false);
  assert.deepEqual(deep.config.quotaPolling, { configured: null, active: null, source: "unreadable" });
});

test("readManifest rejects null or array files field instead of crashing doctor", () => {
  put(root, "relevo-install/installed.json", JSON.stringify({ version: "0.30.0", files: null }));
  assert.equal(readManifest(root), null);
  lines = [];
  const res = doctor({ source, root, filesOnly: true, json: true, env: { PATH: bin, HOME: base }, log });
  assert.equal(res.failed, 1);
  assert.equal(parseJsonLog(lines).relevo.installed, false);

  put(root, "relevo-install/installed.json", JSON.stringify({ version: "0.30.0", files: [] }));
  assert.equal(readManifest(root), null);
});
