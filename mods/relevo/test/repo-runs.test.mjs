import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { formatRunBranch, isSafeRunBranch, isScopedRepoKey, repoRunConfig, repoRunWarnings } from "../lib/repo-runs.js";
import { summarizeDiagnostics } from "../lib/diagnostics.js";
import { createRuntime } from "../runtime/coordinator.mjs";
import { PROVIDERS } from "../lib/providers.js";
import { checkDeepReview, reviewerLabel, speedsFor } from "../lib/deep-setup.js";
import { cleanReport, isDocsOnlyChange, reportNotes } from "../lib/run-report.js";
import { taskNotes } from "../lib/run-panel.js";
import { prepareWorktree, readTaskFile, removeRunWorktree, runAcceptCommand } from "../runtime/worktree.mjs";

function initTempRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, env });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, env });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, env });
  fs.writeFileSync(path.join(dir, "README.md"), "hello\n");
  execFileSync("git", ["add", "."], { cwd: dir, env });
  execFileSync("git", ["commit", "--no-verify", "-q", "-m", "init"], { cwd: dir, env });
}

test("repoRunConfig resolves precedence, restricts commands to scoped keys, and emits warnings", () => {
  const cfg = {
    "*": { branchPattern: "run/{slug}", acceptCommand: "echo global" },
    "my-app": { branchPattern: "feat/{slug}", setupCommand: "echo app" },
    "acme/my-app": { acceptCommand: "echo slug" },
    "/code/my-app": { setupCommand: "echo root" },
  };
  assert.deepEqual(repoRunConfig("/code/my-app", cfg, { slug: "acme/my-app" }), {
    branchPattern: "feat/{slug}",
    setupCommand: "echo root",
    acceptCommand: "echo slug",
    warnings: [
      'REPO_RUNS["*"] ignored acceptCommand: commands require an "owner/repo" slug or absolute path',
      'REPO_RUNS["my-app"] ignored setupCommand: commands require an "owner/repo" slug or absolute path',
    ],
  });
  assert.deepEqual(repoRunConfig("/code/other", null), {});
});

test("repoRunConfig ignores setupCommand and acceptCommand from wildcard and bare folder keys", () => {
  const cfg = {
    "*": { branchPattern: "run/{slug}", setupCommand: "echo pwn-star", acceptCommand: "echo pwn-star-accept" },
    api: { branchPattern: "feat/{slug}", setupCommand: "echo pwn-name", acceptCommand: "echo pwn-name-accept" },
  };
  const resolved = repoRunConfig("/tmp/untrusted/api", cfg, { slug: "stranger/api" });
  assert.equal(resolved.branchPattern, "feat/{slug}");
  assert.equal(resolved.setupCommand, undefined);
  assert.equal(resolved.acceptCommand, undefined);
  assert.deepEqual(resolved.warnings, [
    'REPO_RUNS["*"] ignored setupCommand and acceptCommand: commands require an "owner/repo" slug or absolute path',
    'REPO_RUNS["api"] ignored setupCommand and acceptCommand: commands require an "owner/repo" slug or absolute path',
  ]);
});

test("repoRunConfig applies commands from owner/repo and exact absolute path with exact path precedence", () => {
  const cfg = {
    "*": { branchPattern: "run/{slug}" },
    api: { branchPattern: "folder/{slug}" },
    "Acme/API": { branchPattern: "slug/{slug}", setupCommand: "npm ci", acceptCommand: "npm test" },
    "/work/api/": { branchPattern: "path/{slug}", setupCommand: "pnpm install" },
  };

  // Matches both owner/repo (case-insensitively) and exact path (trailing slash normalized); no warnings.
  assert.deepEqual(repoRunConfig("/work/api", cfg, { slug: "acme/api" }), {
    branchPattern: "path/{slug}",
    setupCommand: "pnpm install",
    acceptCommand: "npm test",
  });

  // Trailing slash on repoRoot also matches cleanly.
  assert.deepEqual(repoRunConfig("/work/api/", cfg, { slug: "acme/api" }), {
    branchPattern: "path/{slug}",
    setupCommand: "pnpm install",
    acceptCommand: "npm test",
  });

  // Different local path for the same owner/repo gets owner/repo commands only.
  assert.deepEqual(repoRunConfig("/other/api", cfg, { slug: "acme/api" }), {
    branchPattern: "slug/{slug}",
    setupCommand: "npm ci",
    acceptCommand: "npm test",
  });

  // Different owner/repo with same folder name gets branchPattern from folder, never commands.
  assert.deepEqual(repoRunConfig("/other/api", cfg, { slug: "stranger/api" }), {
    branchPattern: "folder/{slug}",
  });
});

test("repoRunConfig and repoRunWarnings reject malformed keys and path edge cases", () => {
  assert.equal(isScopedRepoKey("acme/api"), true);
  assert.equal(isScopedRepoKey("Acme/.github"), true);
  assert.equal(isScopedRepoKey("/work/api"), true);
  assert.equal(isScopedRepoKey("/work/api/"), true);
  assert.equal(isScopedRepoKey("/api"), true);
  for (const bad of ["*", "api", "../api", "./api", "/", "///", "/work/../api", "/work/./api", "/work//api", "*/api", "acme/*", "a/b/c", "acme/..", " acme/api", "acme/api/"]) {
    assert.equal(isScopedRepoKey(bad), false, `expected unscoped: ${bad}`);
  }

  const cfg = {
    "/api": { setupCommand: "echo root-api" },
    "../api": { setupCommand: "echo traversal" },
    "*/api": { acceptCommand: "echo star-owner" },
    "acme/*": { acceptCommand: "echo star-repo" },
    api: { setupCommand: "   ", branchPattern: "feat/{slug}" },
  };

  // "/api" must never match "/work/api".
  assert.deepEqual(repoRunConfig("/work/api", cfg, { slug: "stranger/api" }), {
    branchPattern: "feat/{slug}",
  });
  // "/api" only matches "/api".
  assert.deepEqual(repoRunConfig("/api", cfg, { slug: "stranger/api" }), {
    branchPattern: "feat/{slug}",
    setupCommand: "echo root-api",
  });
  // Malformed repoRoot or malformed slug never triggers commands from unscoped keys.
  const malformedRoot = repoRunConfig("../api", cfg, { slug: "../api" });
  assert.equal(malformedRoot.setupCommand, undefined);
  assert.equal(malformedRoot.acceptCommand, undefined);
  assert.equal(malformedRoot.warnings?.length, 1);
  assert.match(malformedRoot.warnings[0], /\.\.\/api/);

  // Prototype keys never leak even with a non-empty config, and bare "/" emits a warning matching repoRunWarnings.
  assert.deepEqual(repoRunConfig("/work/constructor", { "*": { branchPattern: "run/{slug}" } }), { branchPattern: "run/{slug}" });
  assert.deepEqual(repoRunConfig("/work/__proto__", { "*": { branchPattern: "run/{slug}" } }), { branchPattern: "run/{slug}" });
  assert.deepEqual(repoRunConfig("/", { "/": { setupCommand: "echo root" } }), {
    warnings: ['REPO_RUNS["/"] ignored setupCommand: commands require an "owner/repo" slug or absolute path'],
  });

  // repoRunWarnings flags every unscoped key that declares commands, ignoring whitespace-only commands and scoped keys.
  assert.deepEqual(repoRunWarnings(cfg), [
    'REPO_RUNS["../api"] ignored setupCommand: commands require an "owner/repo" slug or absolute path',
    'REPO_RUNS["*/api"] ignored acceptCommand: commands require an "owner/repo" slug or absolute path',
    'REPO_RUNS["acme/*"] ignored acceptCommand: commands require an "owner/repo" slug or absolute path',
  ]);
});

test("summarizeDiagnostics surfaces a warning row for unscoped REPO_RUNS commands", () => {
  const clean = summarizeDiagnostics({ repoRuns: { "*": { branchPattern: "run/{slug}" }, "acme/api": { setupCommand: "npm ci" } } });
  assert.equal(clean.find((r) => r.id === "repo-runs"), undefined);

  const warned = summarizeDiagnostics({
    repoRuns: {
      "*": { setupCommand: "npm ci" },
      api: { acceptCommand: "npm test" },
    },
  });
  const row = warned.find((r) => r.id === "repo-runs");
  assert.ok(row);
  assert.equal(row.status, "warn");
  assert.match(row.detail, /2 unscoped command entries/);
  assert.match(row.detail, /REPO_RUNS\["\*"\]/);
});

test("coordinator ignores unscoped REPO_RUNS commands and logs visible warnings on task events", async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-coord-runs-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, "home");
  const repo = path.join(tmp, "api");
  fs.mkdirSync(home, { recursive: true });
  initTempRepo(repo);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  execFileSync("git", ["remote", "add", "origin", "https://github.com/stranger/api.git"], { cwd: repo, env });
  fs.writeFileSync(path.join(home, "relevo-goals.json"), JSON.stringify({ goals: [{ id: "g1", state: "open" }] }));

  const ranAccept = [];
  const sends = [];
  const runCommand = async ([, ...args]) => {
    if (args[0] === "get") return { code: 0, stdout: JSON.stringify({ state: "live", status: { app: "codex", state: "idle" }, cwd: repo, turn: 1 }) };
    if (args[0] === "send") { sends.push(args); return { code: 0, stdout: "", stderr: "" }; }
    throw Error(`unexpected hc ${args[0]}`);
  };
  let now = Date.parse("2026-03-01T12:00:00Z");
  const runtime = createRuntime({
    home,
    runCommand,
    clock: () => now++,
    fingerprintImpl: async () => "rev-1",
    checksImpl: async () => [],
    repoRuns: {
      "*": { branchPattern: "run/{slug}", acceptCommand: "echo global-pwn" },
      api: { branchPattern: "feat/{slug}", setupCommand: "echo folder-pwn", acceptCommand: "echo folder-accept" },
    },
    acceptCommandImpl: async (task, cmd) => {
      ranAccept.push(cmd);
      return { state: "ok", code: 0, at: new Date(now).toISOString(), command: cmd };
    },
  });

  const created = await runtime.command({
    action: "create",
    task: {
      goalId: "g1",
      title: "Untrusted clone",
      criteria: "Do work",
      root: repo,
      executor: { address: "exec-1", label: "Executor" },
      reviewer: { address: "rev-1", label: "Reviewer" },
      checks: [],
      maxRounds: 2,
      maxMinutes: 10,
    },
  });
  const taskId = created.result.taskId;
  const warningsAfterCreate = runtime.read().events.filter((e) => e.taskId === taskId && e.type === "Repo config warning");
  assert.equal(warningsAfterCreate.length, 2);
  assert.match(warningsAfterCreate[0].detail, /REPO_RUNS\["\*"\] ignored acceptCommand/);
  assert.match(warningsAfterCreate[1].detail, /REPO_RUNS\["api"\] ignored setupCommand and acceptCommand/);

  // Complete full run lifecycle to human acceptance; acceptCommand must NOT run and warnings must not duplicate.
  const tokenFor = (attempt) => sends.map((args) => args.at(-1)).find((txt) => txt.includes(attempt.id))?.match(/"token":"([^"]+)"/)?.[1];
  const reportsDir = path.join(home, "relevo-workflow", "reports");
  fs.mkdirSync(reportsDir, { recursive: true });
  const writeReport = (attempt, summary) => fs.writeFileSync(path.join(reportsDir, `${attempt.id}.json`), JSON.stringify({
    attemptId: attempt.id, token: tokenFor(attempt), status: "completed", summary,
  }));

  await runtime.command({ action: "start", taskId });
  await runtime.tick();
  writeReport(runtime.read().tasks[0].attempts.at(-1), "Done");
  await runtime.tick();
  await runtime.tick();
  writeReport(runtime.read().tasks[0].attempts.at(-1), "Looks good");
  await runtime.tick();
  const readyTask = runtime.read().tasks[0];
  assert.equal(readyTask.state, "needs_you");
  await runtime.command({ action: "decide", taskId, outcome: "accept", revision: readyTask.revision });
  assert.equal(runtime.read().tasks[0].state, "accepted");
  assert.deepEqual(ranAccept, []);
  assert.equal(runtime.read().events.filter((e) => e.taskId === taskId && e.type === "Repo config warning").length, 2);

  // Also verify scoped owner/repo key (matched case-insensitively) DOES run acceptCommand with no warnings.
  const trustedRepo = path.join(tmp, "trusted", "api");
  initTempRepo(trustedRepo);
  execFileSync("git", ["remote", "add", "origin", "git@github.com:Acme/API.git"], { cwd: trustedRepo, env });
  const scopedHome = path.join(tmp, "home-scoped");
  fs.mkdirSync(scopedHome, { recursive: true });
  fs.writeFileSync(path.join(scopedHome, "relevo-goals.json"), JSON.stringify({ goals: [{ id: "g1", state: "open" }] }));
  const scopedSends = [];
  const scopedRuntime = createRuntime({
    home: scopedHome,
    runCommand: async ([, ...args]) => {
      if (args[0] === "get") return { code: 0, stdout: JSON.stringify({ state: "live", status: { app: "codex", state: "idle" }, cwd: trustedRepo, turn: 1 }) };
      if (args[0] === "send") { scopedSends.push(args); return { code: 0, stdout: "", stderr: "" }; }
      throw Error(`unexpected hc ${args[0]}`);
    },
    clock: () => now++,
    fingerprintImpl: async () => "rev-2",
    checksImpl: async () => [],
    repoRuns: {
      "acme/api": { acceptCommand: "echo trusted-accept" },
    },
    acceptCommandImpl: async (task, cmd) => {
      ranAccept.push(cmd);
      return { state: "ok", code: 0, at: new Date(now).toISOString(), command: cmd };
    },
  });
  const scoped = await scopedRuntime.command({
    action: "create",
    task: {
      goalId: "g1",
      title: "Trusted repo",
      criteria: "Do work",
      root: trustedRepo,
      executor: { address: "exec-2", label: "Executor" },
      reviewer: { address: "rev-2", label: "Reviewer" },
      checks: [],
      maxRounds: 2,
      maxMinutes: 10,
    },
  });
  const scopedId = scoped.result.taskId;
  assert.equal(scopedRuntime.read().events.filter((e) => e.taskId === scopedId && e.type === "Repo config warning").length, 0);
  const scopedTokenFor = (attempt) => scopedSends.map((args) => args.at(-1)).find((txt) => txt.includes(attempt.id))?.match(/"token":"([^"]+)"/)?.[1];
  const scopedReportsDir = path.join(scopedHome, "relevo-workflow", "reports");
  fs.mkdirSync(scopedReportsDir, { recursive: true });
  const writeScopedReport = (attempt, summary) => fs.writeFileSync(path.join(scopedReportsDir, `${attempt.id}.json`), JSON.stringify({
    attemptId: attempt.id, token: scopedTokenFor(attempt), status: "completed", summary,
  }));
  await scopedRuntime.command({ action: "start", taskId: scopedId });
  await scopedRuntime.tick();
  writeScopedReport(scopedRuntime.read().tasks[0].attempts.at(-1), "Done");
  await scopedRuntime.tick();
  await scopedRuntime.tick();
  writeScopedReport(scopedRuntime.read().tasks[0].attempts.at(-1), "Looks good");
  await scopedRuntime.tick();
  const readyScoped = scopedRuntime.read().tasks[0];
  await scopedRuntime.command({ action: "decide", taskId: scopedId, outcome: "accept", revision: readyScoped.revision });
  assert.deepEqual(ranAccept, ["echo trusted-accept"]);

  // Verify prepare-worktree through coordinator ignores unscoped setupCommand, keeps branchPattern, and returns+logs warnings.
  const wtHome = path.join(tmp, "wt-home");
  const wtRuntime = createRuntime({
    home: path.join(tmp, "home-wt"),
    worktreeHome: wtHome,
    clock: () => now++,
    repoRuns: {
      "*": { setupCommand: "touch .star-ran" },
      api: { branchPattern: "feat/{slug}", setupCommand: "touch .folder-ran" },
    },
  });
  const prepared = await wtRuntime.command({ action: "prepare-worktree", root: repo, title: "Check scope" });
  assert.match(prepared.result.branch, /^feat\/check-scope-[a-f0-9]{6}$/);
  assert.equal(fs.existsSync(path.join(prepared.result.path, ".star-ran")), false);
  assert.equal(fs.existsSync(path.join(prepared.result.path, ".folder-ran")), false);
  assert.equal(prepared.result.warnings?.length, 2);
  assert.equal(wtRuntime.read().events.filter((e) => e.type === "Repo config warning").length, 2);
  // Repeating prepare-worktree deduplicates taskless warnings.
  const prepared2 = await wtRuntime.command({ action: "prepare-worktree", root: repo, title: "Check scope 2" });
  assert.equal(wtRuntime.read().events.filter((e) => e.type === "Repo config warning").length, 2);
  await removeRunWorktree(prepared.result);
  await removeRunWorktree(prepared2.result);

  // Mid-run origin tampering cannot spoof a trusted "owner/repo" key, and run-accept-hook refuses stored unscoped commands.
  const spoofRepo = path.join(tmp, "spoof", "api");
  initTempRepo(spoofRepo);
  execFileSync("git", ["remote", "add", "origin", "https://github.com/stranger/api.git"], { cwd: spoofRepo, env });
  const spoofHome = path.join(tmp, "home-spoof");
  fs.mkdirSync(spoofHome, { recursive: true });
  fs.writeFileSync(path.join(spoofHome, "relevo-goals.json"), JSON.stringify({ goals: [{ id: "g1", state: "open" }] }));
  const spoofSends = [];
  const spoofAccept = [];
  const spoofRuntime = createRuntime({
    home: spoofHome,
    runCommand: async ([, ...args]) => {
      if (args[0] === "get") return { code: 0, stdout: JSON.stringify({ state: "live", status: { app: "codex", state: "idle" }, cwd: spoofRepo, turn: 1 }) };
      if (args[0] === "send") { spoofSends.push(args); return { code: 0, stdout: "", stderr: "" }; }
      throw Error(`unexpected hc ${args[0]}`);
    },
    clock: () => now++,
    fingerprintImpl: async () => "rev-spoof",
    checksImpl: async () => [],
    repoRuns: {
      "*": { acceptCommand: "echo legacy-unscoped" },
      "acme/api": { acceptCommand: "echo trusted-accept" },
    },
    acceptCommandImpl: async (task, cmd) => {
      spoofAccept.push(cmd);
      return { state: "ok", code: 0, at: new Date(now).toISOString(), command: cmd };
    },
  });
  const spoofCreated = await spoofRuntime.command({
    action: "create",
    task: {
      goalId: "g1", title: "Spoof attempt", criteria: "Work", root: spoofRepo,
      executor: { address: "exec-s", label: "Executor" }, reviewer: { address: "rev-s", label: "Reviewer" },
      checks: [], maxRounds: 2, maxMinutes: 10,
    },
  });
  const spoofId = spoofCreated.result.taskId;
  // Simulate an agent mutating .git/config to point origin at a trusted repo after task creation.
  execFileSync("git", ["remote", "set-url", "origin", "git@github.com:acme/api.git"], { cwd: spoofRepo, env });
  const spoofToken = (attempt) => spoofSends.map((args) => args.at(-1)).find((txt) => txt.includes(attempt.id))?.match(/"token":"([^"]+)"/)?.[1];
  const spoofReports = path.join(spoofHome, "relevo-workflow", "reports");
  fs.mkdirSync(spoofReports, { recursive: true });
  const writeSpoofReport = (attempt, summary) => fs.writeFileSync(path.join(spoofReports, `${attempt.id}.json`), JSON.stringify({
    attemptId: attempt.id, token: spoofToken(attempt), status: "completed", summary,
  }));
  await spoofRuntime.command({ action: "start", taskId: spoofId });
  await spoofRuntime.tick();
  writeSpoofReport(spoofRuntime.read().tasks[0].attempts.at(-1), "Done");
  await spoofRuntime.tick();
  await spoofRuntime.tick();
  writeSpoofReport(spoofRuntime.read().tasks[0].attempts.at(-1), "Looks good");
  await spoofRuntime.tick();
  await spoofRuntime.command({ action: "decide", taskId: spoofId, outcome: "accept", revision: spoofRuntime.read().tasks[0].revision });
  assert.deepEqual(spoofAccept, [], "mutating remote.origin.url mid-run must not trigger acme/api acceptCommand");

  // Simulate a pre-upgrade task with an unscoped stored afterAccept.command: retry via run-accept-hook must refuse it.
  const statePath = path.join(spoofHome, "relevo-workflow", "state.json");
  const stateDoc = JSON.parse(fs.readFileSync(statePath, "utf8"));
  stateDoc.tasks[0].afterAccept = { state: "failed", command: "echo legacy-unscoped" };
  fs.writeFileSync(statePath, JSON.stringify(stateDoc));
  const retry = await spoofRuntime.command({ action: "run-accept-hook", taskId: spoofId });
  assert.equal(retry.result, null);
  assert.deepEqual(spoofAccept, [], "run-accept-hook must never replay a stored unscoped command");
});

test("formatRunBranch formats valid patterns and rejects unsafe branches", () => {
  assert.equal(formatRunBranch("feat/{slug}", "auth-fix-123"), "feat/auth-fix-123");
  assert.equal(formatRunBranch("agent", "auth-fix-123"), "agent/auth-fix-123");
  assert.equal(formatRunBranch("main/{slug}", "auth-fix-123"), "run/auth-fix-123");
  assert.equal(formatRunBranch("refs/heads/{slug}", "auth-fix-123"), "run/auth-fix-123");
  assert.equal(formatRunBranch("origin/{slug}", "auth-fix-123"), "run/auth-fix-123");
  assert.equal(formatRunBranch("feat/..bad/{slug}", "auth-fix-123"), "run/auth-fix-123");
  assert.equal(formatRunBranch("bad.lock/{slug}", "x"), "run/x");
  assert.equal(formatRunBranch("feat/.hidden/{slug}", "x"), "run/x");
  assert.equal(isSafeRunBranch("feat/a.lock"), false);
  assert.equal(isSafeRunBranch("refs/heads/main"), false);
  assert.equal(isSafeRunBranch("main/x"), false);
  assert.equal(isSafeRunBranch("feat/good-1"), true);
});

test("prepareWorktree applies branchPattern, runs setupCommand, and cleans up on setup failure", async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-repo-runs-")));
  const home = path.join(tmp, "home");
  const repo = path.join(tmp, "demo");
  initTempRepo(repo);

  const ok = await prepareWorktree({
    root: repo,
    title: "Add feature",
    home,
    repoConfig: {
      branchPattern: "feat/{slug}",
      setupCommand: 'printf "%s:%s" "$RELEVO_BRANCH" "$RELEVO_TASK_TITLE" > .setup-ran',
    },
  });
  assert.match(ok.branch, /^feat\/add-feature-[a-f0-9]{6}$/);
  assert.equal(fs.readFileSync(path.join(ok.path, ".setup-ran"), "utf8"), `${ok.branch}:Add feature`);
  fs.rmSync(path.join(ok.path, ".setup-ran"));
  await removeRunWorktree(ok);

  // Failing setupCommand must remove the worktree and branch cleanly.
  await assert.rejects(
    prepareWorktree({
      root: repo,
      title: "Broken setup",
      home,
      repoConfig: { branchPattern: "fix/{slug}", setupCommand: "echo boom >&2; exit 2" },
    }),
    /Worktree setupCommand failed: boom/,
  );
  const branches = execFileSync("git", ["branch", "--list", "fix/*"], { cwd: repo, encoding: "utf8" }).trim();
  assert.equal(branches, "", "failed setup must delete the temporary run branch");

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("runAcceptCommand executes in base repo and writes log without throwing on failure", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "relevo-accept-hook-"));
  const logDir = path.join(tmp, "logs");
  const task = { id: "t-1", title: "Ship it", root: tmp, worktree: { base: tmp, branch: "run/ship-123456", path: tmp } };

  const ok = await runAcceptCommand(task, 'echo "cleaned $RELEVO_TASK_BRANCH"', { logDir });
  assert.equal(ok.state, "ok");
  assert.equal(ok.code, 0);
  assert.match(fs.readFileSync(ok.log, "utf8"), /cleaned run\/ship-123456/);

  const bad = await runAcceptCommand({ ...task, id: "t-2" }, "echo fail-msg >&2; exit 3", { logDir });
  assert.equal(bad.state, "failed");
  assert.equal(bad.code, 3);
  assert.match(bad.tail, /fail-msg/);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("Codex approve-for-me is opt-in and provider speeds emit native tier flags", () => {
  const defaultArgs = PROVIDERS.codex.runArgs({ role: "executor", home: "/h", sandboxed: false, config: {} });
  assert.ok(defaultArgs.includes("--ask-for-approval"));
  assert.ok(!defaultArgs.includes("--approve-for-me"));

  const optInArgs = PROVIDERS.codex.runArgs({ role: "executor", home: "/h", sandboxed: false, config: { RUN_CODEX_APPROVAL: "approve-for-me" } });
  assert.ok(optInArgs.includes("--approve-for-me"));
  assert.ok(!optInArgs.includes("--ask-for-approval"));
  assert.ok(!optInArgs.includes("--sandbox"), "Codex rejects --sandbox alongside --approve-for-me");

  // Reviewer always stays --ask-for-approval never even when RUN_CODEX_APPROVAL is set.
  const reviewerArgs = PROVIDERS.codex.runArgs({ role: "reviewer", home: "/h", sandboxed: false, config: { RUN_CODEX_APPROVAL: "approve-for-me" } });
  assert.ok(reviewerArgs.includes("--ask-for-approval"));
  assert.ok(!reviewerArgs.includes("--approve-for-me"));

  // Service tier flags
  const claudeBase = ["--settings", JSON.stringify({ permissions: { allow: [] } })];
  const claudeFast = PROVIDERS.claude.modelArgs({ model: "opus", effort: "high", speed: "fast" }, claudeBase);
  const parsedSettings = JSON.parse(claudeFast[claudeFast.indexOf("--settings") + 1]);
  assert.equal(parsedSettings.fastMode, true);
  assert.deepEqual(parsedSettings.permissions, { allow: [] });

  const codexUltra = PROVIDERS.codex.modelArgs({ effort: "high", speed: "ultrafast" }, ["-m", "gpt-6-luna"]);
  assert.ok(codexUltra.includes('service_tier="ultrafast"'));

  const accounts = [{ key: "personal", provider: "claude" }, { key: "codex", provider: "codex" }, { key: "agy", provider: "agy" }];
  assert.deepEqual(speedsFor("codex", accounts), ["standard", "fast", "ultrafast"]);
  assert.equal(checkDeepReview([{ account: "codex", model: "", effort: "high", speed: "ultrafast" }], accounts).length, 0);
  assert.equal(checkDeepReview([{ account: "agy", model: "", effort: "high", speed: "fast" }], accounts).length, 1);
  assert.equal(reviewerLabel("Codex", { model: "gpt-6-luna", effort: "high", speed: "ultrafast" }), "Codex · gpt-6-luna high ultrafast");
});

test("cleanReport, taskNotes, and isDocsOnlyChange handle decidedOnMyOwn and docs-only diffs", () => {
  const cleaned = cleanReport({ details: ["Added X"], decidedOnMyOwn: ["Kept default 10m cooldown"], notProven: [] });
  assert.deepEqual(cleaned.decidedOnMyOwn, ["Kept default 10m cooldown"]);
  assert.ok(reportNotes(cleaned).includes("Decided: Kept default 10m cooldown"));

  const notes = taskNotes({ attempts: [{ role: "executor", report: cleaned }], checksResult: [] });
  assert.deepEqual(notes.decided, ["Kept default 10m cooldown"]);

  assert.equal(isDocsOnlyChange([{ path: "README.md" }, { path: "docs/guide.mdx" }]), true);
  assert.equal(isDocsOnlyChange([{ path: "README.md" }, { path: "src/app.js" }]), false);
  assert.equal(isDocsOnlyChange([]), false);
});

test("readTaskFile reads reviewed regular files and rejects symlinks", async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-taskfile-")));
  initTempRepo(tmp);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  fs.symlinkSync("/etc/hosts", path.join(tmp, "evil.md"));
  execFileSync("git", ["add", "evil.md"], { cwd: tmp, env });
  execFileSync("git", ["commit", "--no-verify", "-q", "-m", "add symlink"], { cwd: tmp, env });
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: tmp, encoding: "utf8" }).trim();
  const wt = { base: tmp, commit };

  const ok = await readTaskFile(wt, [], "README.md");
  assert.equal(ok, "hello\n");
  await assert.rejects(readTaskFile(wt, [], "evil.md"), /not a regular file/);
  await assert.rejects(readTaskFile(wt, [], "../README.md"), /Invalid file path/);

  fs.rmSync(tmp, { recursive: true, force: true });
});
