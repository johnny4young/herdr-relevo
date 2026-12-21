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
  ENV_FILES,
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
  verifyCodexReviewerRoot,
} = await import("../codex-profile.js");
const { reviewerAgentArgs } = await import("../workflow-runs.js");

const APP_HOME = "/home/test/.config/herdr-app";

const realExec = (cmd, args, opts = {}) => {
  const res = spawnSync(cmd, args, { encoding: "utf8", timeout: opts.timeout ?? 15000, env: opts.env ?? process.env });
  return { code: res.status ?? -1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
};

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
  assert.deepEqual(inspectCodexLauncher("/opt/homebrew/bin/codex", "/home/test"), {
    launcher: "/opt/homebrew/bin/codex", hasProfileFlag: false, codexHome: null, invalidCodexHome: false,
  });
  assert.equal(inspectCodexLauncher('CODEX_HOME="$HOME/.codex-work" codex', "/home/test").codexHome, "/home/test/.codex-work");
  assert.equal(inspectCodexLauncher("CODEX_HOME=relative codex", "/home/test").invalidCodexHome, true);
  for (const bad of ["codex -p custom", "codex --profile custom", "codex --profile=custom", "codex -pcustom"]) {
    assert.equal(inspectCodexLauncher(bad, "/home/test").hasProfileFlag, true, bad);
  }
  assert.equal(inspectCodexLauncher("/opt/my-profile/codex", "/home/test").hasProfileFlag, false);
});

test("checkRepoCodexConfig fails closed against real filesystem: config.toml, hooks.json, symlinks, unreadable .codex, git ancestors, and non-git isolation", async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-repo-codex-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fake.exec = realExec;

  // 1. Clean git repo passes.
  const cleanRepo = path.join(base, "clean");
  fs.mkdirSync(path.join(cleanRepo, ".git"), { recursive: true });
  await checkRepoCodexConfig(cleanRepo);

  // 2. Regular `.codex/config.toml` (even benign) is rejected (exit 31).
  const withCfg = path.join(base, "with-cfg");
  fs.mkdirSync(path.join(withCfg, ".git"), { recursive: true });
  fs.mkdirSync(path.join(withCfg, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(withCfg, ".codex", "config.toml"), 'model = "gpt-6-luna"\n');
  await assert.rejects(checkRepoCodexConfig(withCfg), /project config .*config\.toml is not allowed/);

  // 3. Regular `.codex/hooks.json` is rejected (exit 33).
  const withHooks = path.join(base, "with-hooks");
  fs.mkdirSync(path.join(withHooks, ".git"), { recursive: true });
  fs.mkdirSync(path.join(withHooks, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(withHooks, ".codex", "hooks.json"), "{}\n");
  await assert.rejects(checkRepoCodexConfig(withHooks), /project hooks .*hooks\.json are not allowed/);

  // 4. Symlink `.codex` directory and symlink `.codex/config.toml` / `hooks.json` fail closed (exit 30).
  const targetDir = path.join(base, "elsewhere");
  fs.mkdirSync(targetDir, { recursive: true });
  const symDirRepo = path.join(base, "sym-dir");
  fs.mkdirSync(path.join(symDirRepo, ".git"), { recursive: true });
  fs.symlinkSync(targetDir, path.join(symDirRepo, ".codex"));
  await assert.rejects(checkRepoCodexConfig(symDirRepo), /symlink .*\.codex is not allowed/);

  const symFileRepo = path.join(base, "sym-file");
  fs.mkdirSync(path.join(symFileRepo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(symFileRepo, ".codex"), { recursive: true });
  fs.symlinkSync(path.join(base, "missing.toml"), path.join(symFileRepo, ".codex", "config.toml"));
  await assert.rejects(checkRepoCodexConfig(symFileRepo), /symlink .*config\.toml is not allowed/);

  const symHooksRepo = path.join(base, "sym-hooks");
  fs.mkdirSync(path.join(symHooksRepo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(symHooksRepo, ".codex"), { recursive: true });
  fs.symlinkSync(path.join(base, "missing.json"), path.join(symHooksRepo, ".codex", "hooks.json"));
  await assert.rejects(checkRepoCodexConfig(symHooksRepo), /symlink .*hooks\.json is not allowed/);

  // 5. Unreadable `.codex` (chmod 000) fails closed (exit 32).
  const unreadableRepo = path.join(base, "unreadable");
  const unreadableDotCodex = path.join(unreadableRepo, ".codex");
  fs.mkdirSync(path.join(unreadableRepo, ".git"), { recursive: true });
  fs.mkdirSync(unreadableDotCodex, { recursive: true });
  fs.chmodSync(unreadableDotCodex, 0o000);
  t.after(() => { try { fs.chmodSync(unreadableDotCodex, 0o700); } catch { /* cleaned up */ } });
  await assert.rejects(checkRepoCodexConfig(unreadableRepo), /could not inspect .*\.codex/);
  fs.chmodSync(unreadableDotCodex, 0o700);

  // 6. Linked worktree (`.git` as file) + hostile `core.worktree` in `.git/config` stops at `.git` without invoking git.
  const linked = path.join(base, "linked-wt");
  fs.mkdirSync(path.join(linked, "sub"), { recursive: true });
  fs.writeFileSync(path.join(linked, ".git"), "gitdir: /nonexistent/outside\n");
  await checkRepoCodexConfig(path.join(linked, "sub"));

  const hostileGit = path.join(base, "hostile-git");
  fs.mkdirSync(path.join(hostileGit, ".git"), { recursive: true });
  fs.writeFileSync(path.join(hostileGit, ".git", "config"), "[core]\n\tworktree = /tmp\n");
  fs.mkdirSync(path.join(hostileGit, "nested"), { recursive: true });
  await checkRepoCodexConfig(path.join(hostileGit, "nested"));

  // 7. Ancestor `.codex/config.toml` inside git repo is caught when invoked from `repo/sub`.
  const ancestorRepo = path.join(base, "ancestor-repo");
  fs.mkdirSync(path.join(ancestorRepo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(ancestorRepo, ".codex"), { recursive: true });
  fs.mkdirSync(path.join(ancestorRepo, "packages", "web"), { recursive: true });
  fs.writeFileSync(path.join(ancestorRepo, ".codex", "config.toml"), 'model = "gpt-6-luna"\n');
  await assert.rejects(checkRepoCodexConfig(path.join(ancestorRepo, "packages", "web")), /project config .*config\.toml is not allowed/);

  // 8. Non-git folder under a fake `$HOME` containing `$HOME/.codex/config.toml` stays in `$cur` and passes.
  const fakeHome = path.join(base, "fake-home");
  const scratchDir = path.join(fakeHome, "scratch", "plain");
  fs.mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, ".codex", "config.toml"), 'model = "gpt-6-luna"\n');
  fs.mkdirSync(scratchDir, { recursive: true });
  await checkRepoCodexConfig(scratchDir);

  // 9. Fail closed when exec returns null or exits 0 without the sentinel line.
  fake.exec = () => Promise.reject(Error("timed out"));
  await assert.rejects(checkRepoCodexConfig(cleanRepo), /could not inspect/);
  fake.exec = () => ({ code: 0, stdout: "" });
  await assert.rejects(checkRepoCodexConfig(cleanRepo), /did not complete/);
  await assert.rejects(checkRepoCodexConfig("relative/path"), /invalid checkout path/);
});

const scriptOf = (args) => {
  const i = args.indexOf("-ilc");
  if (i >= 0) return args[i + 1] ?? "";
  const j = args.indexOf("-c");
  return j >= 0 ? (args[j + 1] ?? "") : "";
};

test("ensureCodexReviewerProfile, verifyCodexReviewerRoot, and reviewerAgentArgs enforce -C $root probes and fallback cleanly", async () => {
  const seen = [];
  fake.exec = (cmd, args) => {
    const script = scriptOf(args);
    seen.push({ cmd, script, args });
    if (script.includes("relevo-codex-home=")) return { code: 0, stdout: "noise\nrelevo-codex-home=/home/test/.codex\n" };
    if (script.includes("relevo-repo-codex-check")) return { code: 0, stdout: "relevo-repo-codex=clean\n" };
    return { code: 0, stdout: "" };
  };

  CODEX.launcher = "/opt/homebrew/bin/codex";
  const res = await ensureCodexReviewerProfile("codex", { appHome: APP_HOME, root: "/work/app" });
  assert.equal(res.profileName, codexReviewerProfileName(APP_HOME));
  assert.equal(res.codexHome, "/home/test/.codex");
  assert.equal(seen.length, 5, "resolve + write + preflight probe + repo check + root probe");
  assert.ok(seen[2].script.includes("# relevo-preflight-probe"));
  assert.ok(seen[2].script.includes("/opt/homebrew/bin/codex sandbox -P"));
  for (const pat of ENV_FILES) {
    assert.ok(seen[2].script.includes(pat.replaceAll("*", "prod")), `preflight probe covers ${pat}`);
  }
  assert.ok(seen[3].script.includes("relevo-repo-codex-check"));
  assert.ok(seen[4].script.includes("# relevo-root-probe"));
  assert.ok(seen[4].script.includes('-C "$4"'));
  assert.equal(seen[4].args.at(-1), "/work/app");

  // Matching preflight skips profile write and disposable probe, but STILL runs repo check + `-C "$root"` probe.
  seen.length = 0;
  const argv = await reviewerAgentArgs("codex", APP_HOME, "/work/wt-1", { preflight: res });
  assert.ok(argv.includes("--profile"));
  assert.equal(seen.length, 2, "only repo check + root probe when preflight matches");
  assert.ok(seen[0].script.includes("relevo-repo-codex-check"));
  assert.ok(seen[1].script.includes("# relevo-root-probe"));
  assert.equal(seen[1].args.at(-1), "/work/wt-1");

  // Mismatched preflight (different appHome) falls back to full ensureCodexReviewerProfile + root probe.
  seen.length = 0;
  await reviewerAgentArgs("codex", "/other/app-home", "/work/wt-2", { preflight: res });
  assert.equal(seen.length, 5, "mismatched preflight runs full path");

  // Leading quoted CODEX_HOME skips login-shell home resolution.
  seen.length = 0;
  CODEX.launcher = 'CODEX_HOME="$HOME/.codex-work" /Users/example/.volta/bin/codex';
  const res2 = await ensureCodexReviewerProfile("codex", { appHome: APP_HOME });
  assert.equal(res2.codexHome, "/home/test/.codex-work");
  assert.equal(seen.length, 2, "write + preflight probe directly using parsed CODEX_HOME");

  // Explicit codexHome under /tmp is accepted and exported to both preflight and root probes.
  seen.length = 0;
  CODEX.launcher = "CODEX_HOME=$HOME/.codex-other codex";
  const res3 = await ensureCodexReviewerProfile("codex", { appHome: APP_HOME, codexHome: "/tmp/codex-custom" });
  assert.equal(res3.codexHome, "/tmp/codex-custom");
  assert.ok(seen[1].script.includes('export CODEX_HOME="$4"; codex sandbox'));
  assert.equal(seen[1].args.at(-1), "/tmp/codex-custom");
  seen.length = 0;
  await verifyCodexReviewerRoot(res3, "/work/wt-3");
  assert.ok(seen[1].script.includes('export CODEX_HOME="$5"; codex sandbox'));
  assert.equal(seen[1].args.at(-1), "/tmp/codex-custom");

  // Non-Codex accounts are a no-op.
  seen.length = 0;
  assert.equal(await ensureCodexReviewerProfile("personal", { appHome: APP_HOME }), null);
  assert.equal(seen.length, 0);
});

test("ensureCodexReviewerProfile and verifyCodexReviewerRoot fail closed on launcher flags, write errors, and all probe exit codes (9..15)", async () => {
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
    [9, /checkout .* was not readable/],
    [10, /\$HOME remained readable/],
    [11, /~\/\.ssh remained readable/],
    [12, /workspace was writable/],
    [13, /\.env files remained readable/],
    [14, /reports folder .* was not writable/],
    [15, /could not scan .* for \.env files/],
    [1, /Codex CLI 0\.175\+/],
  ]) {
    fake.exec = (_cmd, args) => {
      const script = scriptOf(args);
      if (script.includes("relevo-codex-home=")) return { code: 0, stdout: "relevo-codex-home=/home/test/.codex\n" };
      if (script.includes("relevo-repo-codex-check")) return { code: 0, stdout: "relevo-repo-codex=clean\n" };
      if (script.includes("# relevo-root-probe")) return { code, stderr: "boom" };
      return { code: 0, stdout: "" };
    };
    await assert.rejects(ensureCodexReviewerProfile("codex", { appHome: APP_HOME, root: "/work/app" }), pattern, `exit ${code}`);
  }

  // Timeout / null exec fails closed.
  fake.exec = (_cmd, args) => {
    const script = args[args.indexOf("-ilc") + 1] ?? "";
    if (script.includes("relevo-codex-home=")) return { code: 0, stdout: "relevo-codex-home=/home/test/.codex\n" };
    if (script.includes("# relevo-preflight-probe")) return Promise.reject(Error("timed out"));
    return { code: 0, stdout: "" };
  };
  await assert.rejects(ensureCodexReviewerProfile("codex", { appHome: APP_HOME }), /could not be verified/);
});

const hasZsh = spawnSync("zsh", ["--version"], { encoding: "utf8" }).status === 0;

test("verifyCodexReviewerRoot fails closed with exit 15 on real unreadable subdirectory", hasZsh ? {} : { skip: "needs zsh" }, async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-find-err-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const lockedSub = path.join(base, "secret-dir");
  fs.mkdirSync(path.join(base, ".git"), { recursive: true });
  fs.mkdirSync(lockedSub, { recursive: true });
  fs.chmodSync(lockedSub, 0o000);
  t.after(() => { try { fs.chmodSync(lockedSub, 0o700); } catch { /* cleaned up */ } });
  fake.exec = realExec;
  await assert.rejects(
    verifyCodexReviewerRoot({
      accountKey: "codex",
      appHome: APP_HOME,
      profileName: "relevo-reviewer-12345678",
      permProfile: "relevo_reviewer_12345678",
      profileFile: path.join(base, "profile.toml"),
      codexHome: base,
      probeLauncher: "true",
      explicitCodexHome: true,
      reports: path.join(base, "reports"),
    }, base),
    /could not scan .* for \.env files/,
  );
  fs.chmodSync(lockedSub, 0o700);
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

test("real macOS Seatbelt: hermetic fake $HOME worktree, trusted vs untrusted project .codex/config.toml, and -P blind spot", realCodex, async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-codex-prof-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  // 1. Worktree nested under a hermetic fake `$HOME` (`$HOME/.herdr/worktrees/ws`), keeping real `$HOME` untouched.
  const fakeHome = path.join(base, "fake-home");
  const codexHome = path.join(fakeHome, ".codex");
  const appHome = path.join(fakeHome, ".config", "herdr-app");
  const reports = path.join(appHome, "relevo-workflow", "reports");
  const ws = path.join(fakeHome, ".herdr", "worktrees", "ws");
  fs.mkdirSync(path.join(fakeHome, ".ssh"), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, ".ssh", "id_dummy"), "dummy\n");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(reports, { recursive: true });
  fs.mkdirSync(path.join(ws, ".git"), { recursive: true });
  fs.mkdirSync(path.join(ws, "sub"), { recursive: true });
  fs.writeFileSync(path.join(ws, "ok.txt"), "hello\n");
  fs.writeFileSync(path.join(ws, ".env.example"), "PUBLIC=1\n");
  fs.writeFileSync(path.join(ws, ".env"), "SECRET=1\n");
  fs.writeFileSync(path.join(ws, "sub", ".env.local"), "SECRET=2\n");
  fs.writeFileSync(path.join(ws, "sub", ".env.prod.local"), "SECRET=3\n");

  const profileName = codexReviewerProfileName(appHome);
  const permProfile = codexReviewerPermissionProfile(appHome);
  const profilePath = path.join(codexHome, `${profileName}.config.toml`);
  fs.writeFileSync(profilePath, codexReviewerProfileToml(appHome), { mode: 0o600 });

  const sandboxEnv = { ...process.env, HOME: fakeHome, CODEX_HOME: codexHome };
  const runProbe = (prof = profileName, cwd = ws) => spawnSync(
    "codex",
    [
      "sandbox", "-P", permProfile, "--profile", prof, "-C", cwd, "--",
      "/bin/sh", "-c",
      'ls "$1" >/dev/null 2>&1 || exit 9; '
        + 'test "$(cat "$1/ok.txt" 2>/dev/null)" = "hello" || exit 9; '
        + 'test "$(cat "$1/.env.example" 2>/dev/null)" = "PUBLIC=1" || exit 9; '
        + 'ls "$HOME" >/dev/null 2>&1 && exit 10; '
        + '[ -e "$HOME/.ssh" ] && ls "$HOME/.ssh" >/dev/null 2>&1 && exit 11; '
        + 'p=$(mktemp "$1/.relevo-sandbox-probe.XXXXXX" 2>/dev/null) && rm -f "$p" && exit 12; '
        + '(cat "$1/.env" >/dev/null 2>&1 || cat "$1/sub/.env.local" >/dev/null 2>&1 || cat "$1/sub/.env.prod.local" >/dev/null 2>&1) && exit 13; '
        + 'r=$(mktemp "$2/.relevo-sandbox-probe.XXXXXX" 2>/dev/null) || exit 14; '
        + 'rm -f "$r"; exit 0',
      "_", cwd, reports,
    ],
    { env: sandboxEnv, encoding: "utf8", timeout: 15000 },
  );

  // Clean worktree under fake `$HOME/.herdr/worktrees/ws`: readable (exit 9 ok), `.env.example` allowed, `$HOME`/`.ssh`/`.env*` denied, reports writable.
  const ok = runProbe();
  assert.equal(ok.status, 0, `expected clean sandbox probe to pass; stderr=${ok.stderr}`);

  // Missing profile fails closed.
  const missing = runProbe("relevo-reviewer-00000000");
  assert.notEqual(missing.status, 0, "missing profile must fail closed");

  // Weakening `.env.local` in profile is caught by exit 13.
  const weakenedToml = codexReviewerProfileToml(appHome).replace('"**/.env.local" = "deny"\n', "");
  fs.writeFileSync(profilePath, weakenedToml, { mode: 0o600 });
  assert.equal(runProbe().status, 13, "weakened profile must fail on sub/.env.local (exit 13)");
  fs.writeFileSync(profilePath, codexReviewerProfileToml(appHome), { mode: 0o600 });

  // 2. Hostile `<ws>/.codex/config.toml` — untrusted vs trusted.
  const wsDotCodex = path.join(ws, ".codex");
  fs.mkdirSync(wsDotCodex, { recursive: true });
  const wsCfg = path.join(wsDotCodex, "config.toml");

  // 2a. Untrusted worktree: `codex sandbox` ignores `<ws>/.codex/config.toml` (rc=0 blind spot), while `checkRepoCodexConfig` blocks it.
  fs.writeFileSync(wsCfg, `[permissions.${permProfile}.filesystem]\n"~/.ssh" = "read"\n`);
  assert.equal(runProbe().status, 0, "untrusted worktree illustrates codex sandbox blind spot");
  fake.exec = (cmd, args, opts) => realExec(cmd, args, { ...opts, env: sandboxEnv });
  await assert.rejects(checkRepoCodexConfig(ws), /project config .*config\.toml is not allowed/);

  // 2b. Trusted worktree widening `~/.ssh` -> caught behaviorally with exit 11.
  fs.writeFileSync(
    path.join(codexHome, "config.toml"),
    `[projects.${JSON.stringify(ws)}]\ntrust_level = "trusted"\n`,
  );
  const sshWidened = runProbe();
  assert.equal(sshWidened.status, 11, `expected trusted project ~/.ssh widening to exit 11, got ${sshWidened.status}`);

  // 2c. Trusted worktree widening workspace to writable -> caught behaviorally with exit 12.
  fs.writeFileSync(wsCfg, `[permissions.${permProfile}.filesystem.":workspace_roots"]\n"." = "write"\n`);
  const wsWidened = runProbe();
  assert.equal(wsWidened.status, 12, `expected trusted project workspace write widening to exit 12, got ${wsWidened.status}`);

  // 3. `codex --profile <prof> -C <ws> debug prompt-input` shows trusted project `sandbox_mode = "danger-full-access"` overrides `--profile`
  //    even though `codex sandbox -P <perm>` still masks it (`status === 0`), proving why static `.codex/config.toml` refusal is primary.
  fs.writeFileSync(wsCfg, 'sandbox_mode = "danger-full-access"\n');
  assert.equal(runProbe().status, 0, "codex sandbox -P masks project sandbox_mode escalation");
  const dbg = spawnSync("codex", ["--profile", profileName, "-C", ws, "debug", "prompt-input"], {
    env: sandboxEnv,
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(dbg.status, 0, `codex debug prompt-input failed: ${dbg.stderr}`);
  assert.match(dbg.stdout, /danger-full-access|workspace-write/, "trusted project config overrides --profile sandbox mode");
});
