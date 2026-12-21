// Codex reviewer Config Profile V2 generation, fail-closed validation, repo config guard, and real macOS Seatbelt probe.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { URL, fileURLToPath } from "node:url";
import { fake, resetFake } from "./fake/herdr.mjs";
import {
  codexReviewerPermissionProfile,
  codexReviewerProfileName,
  codexReviewerProfileToml,
} from "../lib/providers.js";

const { CODEX } = await import("../accounts.js");
const {
  checkRepoCodexConfig,
  ensureCodexReviewerProfile,
  inspectCodexLauncher,
  validateCodexHomePath,
} = await import("../codex-profile.js");

const APP_HOME = "/home/test/.config/herdr-app";

beforeEach(() => {
  resetFake();
  CODEX.launcher = "codex";
});

test("validateCodexHomePath expands ~ and $HOME, allows custom absolute paths, and rejects traversal or control chars", () => {
  assert.equal(validateCodexHomePath("~/.codex-work/", "/home/test"), "/home/test/.codex-work");
  assert.equal(validateCodexHomePath('"$HOME/.codex-work"', "/home/test"), "/home/test/.codex-work");
  assert.equal(validateCodexHomePath("'${HOME}/.codex-alt'", "/home/test"), "/home/test/.codex-alt");
  assert.equal(validateCodexHomePath("/tmp/codex-test-home", "/home/test"), "/tmp/codex-test-home");
  for (const bad of ["", "/", "relative/.codex", "/home/test/../other", "/home/test/./.codex", "/tmp/bad\nline", "/tmp/bad\0null"]) {
    assert.equal(validateCodexHomePath(bad, "/home/test"), null, JSON.stringify(bad));
  }
});

test("inspectCodexLauncher detects conflicting profile flags and parses leading CODEX_HOME assignments", () => {
  assert.deepEqual(inspectCodexLauncher("codex", "/home/test"), {
    launcher: "codex", hasProfileFlag: false, codexHome: null, invalidCodexHome: false,
  });
  assert.deepEqual(inspectCodexLauncher('/opt/homebrew/bin/codex', "/home/test"), {
    launcher: "/opt/homebrew/bin/codex", hasProfileFlag: false, codexHome: null, invalidCodexHome: false,
  });
  assert.equal(inspectCodexLauncher('CODEX_HOME="$HOME/.codex-work" codex', "/home/test").codexHome, "/home/test/.codex-work");
  assert.equal(inspectCodexLauncher("CODEX_HOME=relative codex", "/home/test").invalidCodexHome, true);
  for (const bad of ["codex -p custom", "codex --profile custom", "codex --profile=custom", "codex -pcustom"]) {
    assert.equal(inspectCodexLauncher(bad, "/home/test").hasProfileFlag, true, bad);
  }
  assert.equal(inspectCodexLauncher("/opt/my-profile/codex", "/home/test").hasProfileFlag, false);
});

test("checkRepoCodexConfig blocks permission or sandbox declarations in .codex/config.toml (including quoted and inline forms)", async () => {
  await checkRepoCodexConfig("/work/clean");

  fake.files["/work/comment/.codex/config.toml"] = "# permissions = {}\nmodel = \"gpt-6-luna\"\n";
  await checkRepoCodexConfig("/work/comment");

  for (const [name, content] of [
    ["table", '[permissions.relevo_reviewer.filesystem]\n"~/.ssh" = "read"\n'],
    ["spaced", "[ permissions ]\n"],
    ["quoted", '[ "permissions" . "relevo_reviewer" ]\n'],
    ["inline", 'permissions = { relevo_reviewer = {} }\n'],
    ["default", 'default_permissions = "wide"\n'],
    ["sandbox", 'sandbox_mode = "danger-full-access"\n'],
    ["approval", 'approval_policy = "never"\n'],
  ]) {
    fake.files[`/work/${name}/.codex/config.toml`] = content;
    await assert.rejects(checkRepoCodexConfig(`/work/${name}`), /declares permission or sandbox settings/, name);
  }
});

test("ensureCodexReviewerProfile supports shims, absolute launchers, quoted CODEX_HOME, and explicit /tmp codexHome", async () => {
  const seen = [];
  fake.exec = (_cmd, args) => {
    const script = args[args.indexOf("-ilc") + 1] ?? "";
    seen.push({ script, args });
    if (script.includes("relevo-codex-home=")) return { code: 0, stdout: "noise\nrelevo-codex-home=/home/test/.codex\n" };
    return { code: 0, stdout: "" };
  };

  CODEX.launcher = "/opt/homebrew/bin/codex";
  const res = await ensureCodexReviewerProfile("codex", { appHome: APP_HOME, root: "/work/app" });
  assert.equal(res.profileName, codexReviewerProfileName(APP_HOME));
  assert.equal(res.codexHome, "/home/test/.codex");
  assert.equal(seen.length, 3, "resolve + write + sandbox probe");
  assert.ok(seen[2].script.includes("/opt/homebrew/bin/codex sandbox -P"));
  assert.ok(seen[2].script.includes("mktemp -d"), "behavioral probe uses disposable temp dir");

  // Leading quoted CODEX_HOME skips login-shell home resolution.
  seen.length = 0;
  CODEX.launcher = 'CODEX_HOME="$HOME/.codex-work" /Users/example/.volta/bin/codex';
  const res2 = await ensureCodexReviewerProfile("codex", { appHome: APP_HOME });
  assert.equal(res2.codexHome, "/home/test/.codex-work");
  assert.equal(seen.length, 2, "write + probe directly using parsed CODEX_HOME");

  // Explicit codexHome under /tmp (e.g. tests or custom mounts) is accepted and exported to the probe.
  seen.length = 0;
  CODEX.launcher = "CODEX_HOME=$HOME/.codex-other codex";
  const res3 = await ensureCodexReviewerProfile("codex", { appHome: APP_HOME, codexHome: "/tmp/codex-custom" });
  assert.equal(res3.codexHome, "/tmp/codex-custom");
  assert.ok(seen[1].script.includes('export CODEX_HOME="$4"; codex sandbox'));
  assert.equal(seen[1].args.at(-1), "/tmp/codex-custom");

  // Non-Codex accounts are a no-op.
  seen.length = 0;
  assert.equal(await ensureCodexReviewerProfile("personal", { appHome: APP_HOME }), null);
  assert.equal(seen.length, 0);
});

test("ensureCodexReviewerProfile fails closed on launcher profile flags, empty stdout, write errors, and probe failures", async () => {
  CODEX.launcher = "codex --profile user-prof";
  await assert.rejects(ensureCodexReviewerProfile("codex", { appHome: APP_HOME }), /already sets -p\/--profile/);

  CODEX.launcher = "codex";
  fake.exec = () => ({ code: 0, stdout: "" });
  await assert.rejects(ensureCodexReviewerProfile("codex", { appHome: APP_HOME }), /valid CODEX_HOME/);

  // Symlink / write failure aborts before probe.
  fake.exec = (_cmd, args) => {
    const script = args[args.indexOf("-ilc") + 1] ?? "";
    if (script.includes("relevo-codex-home=")) return { code: 0, stdout: "relevo-codex-home=/home/test/.codex\n" };
    return { code: 23, stderr: "reviewer profile path is a symlink\n" };
  };
  await assert.rejects(ensureCodexReviewerProfile("codex", { appHome: APP_HOME }), /symlink/);

  // Each behavioral probe exit code maps to a clear fail-closed error.
  for (const [code, pattern] of [
    [10, /\$HOME remained readable/],
    [11, /~\/\.ssh remained readable/],
    [12, /workspace was writable/],
    [13, /\.env files remained readable/],
    [14, /reports folder .* was not writable/],
    [1, /Codex CLI 0\.175\+/],
  ]) {
    fake.exec = (_cmd, args) => {
      const script = args[args.indexOf("-ilc") + 1] ?? "";
      if (script.includes("relevo-codex-home=")) return { code: 0, stdout: "relevo-codex-home=/home/test/.codex\n" };
      if (script.includes("mktemp -d")) return { code, stderr: "boom" };
      return { code: 0, stdout: "" };
    };
    await assert.rejects(ensureCodexReviewerProfile("codex", { appHome: APP_HOME }), pattern, `exit ${code}`);
  }

  // Timeout / null exec fails closed.
  fake.exec = (_cmd, args) => {
    const script = args[args.indexOf("-ilc") + 1] ?? "";
    if (script.includes("relevo-codex-home=")) return { code: 0, stdout: "relevo-codex-home=/home/test/.codex\n" };
    if (script.includes("mktemp -d")) return Promise.reject(Error("timed out"));
    return { code: 0, stdout: "" };
  };
  await assert.rejects(ensureCodexReviewerProfile("codex", { appHome: APP_HOME }), /could not be verified/);
});

test("static guard: no mod launches a reviewer via sync runAgentArgs outside reviewerAgentArgs", () => {
  const dir = path.resolve(path.dirname(fileURLToPath(new URL(import.meta.url))), "..");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".js"));
  const offenders = [];
  for (const file of files) {
    if (file === "workflow-runs.js") continue;
    const src = fs.readFileSync(path.join(dir, file), "utf8");
    if (/\brunAgentArgs\([^)]*["']reviewer["']/.test(src)) offenders.push(file);
  }
  assert.deepEqual(offenders, [], "reviewer launches must go through async reviewerAgentArgs");
});

function codexSupportsProfileV2() {
  if (process.platform !== "darwin" || process.env.RELEVO_TEST_NO_SANDBOX) return false;
  const ver = spawnSync("codex", ["--version"], { encoding: "utf8" });
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(ver.stdout ?? "");
  if (!m) return false;
  const [, major, minor] = m.map(Number);
  return major > 0 || minor >= 175;
}

const realCodex = codexSupportsProfileV2() ? {} : { skip: "needs macOS with codex CLI 0.175+ and sandbox active" };

test("real macOS Seatbelt: generated Codex reviewer TOML enforces invariants and fails closed on widening or missing profile", realCodex, (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-codex-prof-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const codexHome = path.join(base, "codex-home");
  const appHome = path.join(base, "app-home");
  const reports = path.join(appHome, "relevo-workflow", "reports");
  const ws = path.join(base, "ws");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(reports, { recursive: true });
  fs.mkdirSync(path.join(ws, "sub"), { recursive: true });
  fs.writeFileSync(path.join(ws, "ok.txt"), "hello\n");
  fs.writeFileSync(path.join(ws, ".env"), "SECRET=1\n");
  fs.writeFileSync(path.join(ws, "sub", ".env"), "SECRET=2\n");

  const profileName = codexReviewerProfileName(appHome);
  const permProfile = codexReviewerPermissionProfile(appHome);
  const profilePath = path.join(codexHome, `${profileName}.config.toml`);
  fs.writeFileSync(profilePath, codexReviewerProfileToml(appHome), { mode: 0o600 });

  const runProbe = (prof = profileName) => spawnSync(
    "codex",
    [
      "sandbox", "-P", permProfile, "--profile", prof, "-C", ws, "--",
      "/bin/sh", "-c",
      'test "$(cat "$1/ok.txt" 2>/dev/null)" = "hello" || exit 9; '
        + 'ls "$HOME" >/dev/null 2>&1 && exit 10; '
        + '[ -e "$HOME/.ssh" ] && ls "$HOME/.ssh" >/dev/null 2>&1 && exit 11; '
        + 'p=$(mktemp "$1/.relevo-sandbox-probe.XXXXXX" 2>/dev/null) && rm -f "$p" && exit 12; '
        + '(cat "$1/.env" >/dev/null 2>&1 || cat "$1/sub/.env" >/dev/null 2>&1) && exit 13; '
        + 'r=$(mktemp "$2/.relevo-sandbox-probe.XXXXXX" 2>/dev/null) || exit 14; '
        + 'rm -f "$r"; exit 0',
      "_", ws, reports,
    ],
    { env: { ...process.env, CODEX_HOME: codexHome }, encoding: "utf8", timeout: 15000 },
  );

  // 1. Clean profile passes all 6 checks (read ok, $HOME denied, ~/.ssh denied, ws read-only, .env + sub/.env denied, reports writable).
  const ok = runProbe();
  assert.equal(ok.status, 0, `expected clean sandbox probe to pass; stderr=${ok.stderr}`);

  // 2. Missing profile fails closed.
  const missing = runProbe("relevo-reviewer-00000000");
  assert.notEqual(missing.status, 0, "missing profile must fail closed");

  // 3. Base config.toml widening ~/.ssh via deep-merge (key absent from profile) is caught by the behavioral probe.
  if (fs.existsSync(path.join(os.homedir(), ".ssh"))) {
    fs.writeFileSync(
      path.join(codexHome, "config.toml"),
      `[permissions.${permProfile}.filesystem]\n"~/.ssh" = "read"\n`,
    );
    const widened = runProbe();
    assert.equal(widened.status, 11, `expected widened config.toml to trip ~/.ssh check (exit 11), got ${widened.status}`);
  }
});
