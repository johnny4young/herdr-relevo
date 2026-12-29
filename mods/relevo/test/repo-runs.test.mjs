import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { formatRunBranch, isSafeRunBranch, repoRunConfig } from "../lib/repo-runs.js";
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

test("repoRunConfig resolves precedence and takes commands only from path and owner/repo keys", () => {
  const cfg = {
    "*": { branchPattern: "run/{slug}", acceptCommand: "echo global" },
    "my-app": { branchPattern: "feat/{slug}", setupCommand: "echo app" },
    "Acme/My-App": { acceptCommand: "echo slug" },
    "/code/my-app/": { setupCommand: "echo root" },
  };
  assert.deepEqual(repoRunConfig("/code/my-app", cfg, { slug: "acme/my-app" }), {
    branchPattern: "feat/{slug}",
    setupCommand: "echo root",
    acceptCommand: "echo slug",
  });
  // Another clone with the same folder name keeps the branch pattern but never the commands.
  const ignored = { setupCommand: "my-app", acceptCommand: "*" };
  assert.deepEqual(repoRunConfig("/clones/my-app", cfg, { slug: "stranger/my-app" }), { branchPattern: "feat/{slug}", ignored });
  assert.deepEqual(repoRunConfig("my-app", cfg), { branchPattern: "feat/{slug}", ignored });
  // A symlinked folder resolves to the same path key as its git toplevel.
  const realpath = (p) => p.replace(/^\/link\//, "/code/");
  assert.equal(repoRunConfig("/link/my-app", cfg, { realpath }).setupCommand, "echo root");
  assert.deepEqual(repoRunConfig("/code/other", null), {});
});

test("a run keeps the origin it was created with and notes skipped REPO_RUNS commands", async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-repo-runs-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, "home"), repo = path.join(tmp, "api"), tree = path.join(tmp, "api-run");
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, "relevo-goals.json"), JSON.stringify({ goals: [{ id: "g1", state: "open" }] }));
  initTempRepo(repo);
  const git = (...args) => execFileSync("git", args, { cwd: repo, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  git("remote", "add", "origin", "https://github.com/stranger/api.git");
  git("worktree", "add", "-q", "-b", "run/x", tree);
  const sends = [], accepted = [];
  let cwd = repo, now = Date.parse("2026-03-01T12:00:00Z");
  const runtime = createRuntime({
    home, clock: () => now++, fingerprintImpl: async () => "rev-1", checksImpl: async () => [],
    runCommand: async ([, ...args]) => {
      if (args[0] === "get") return { code: 0, stdout: JSON.stringify({ state: "live", status: { app: "codex", state: "idle" }, cwd, turn: 1 }) };
      if (args[0] === "send") { sends.push(args.at(-1)); return { code: 0, stdout: "", stderr: "" }; }
      throw Error(`unexpected hc ${args[0]}`);
    },
    repoRuns: { api: { setupCommand: "echo folder", acceptCommand: "echo folder" }, "acme/api": { acceptCommand: "make deploy" } },
    acceptCommandImpl: async (task, cmd) => { accepted.push(cmd); return { state: "ok", code: 0, at: "", command: cmd }; },
  });
  const task = { goalId: "g1", criteria: "Do work", executor: { address: "e1", label: "E" }, reviewer: { address: "r1", label: "R" }, checks: [], maxRounds: 2, maxMinutes: 10 };
  cwd = tree;
  const run = (await runtime.command({ action: "create", task: { ...task, title: "Run", root: tree, worktree: { branch: "run/x", base: repo } } })).result.taskId;
  assert.match(runtime.read().events.find((e) => e.taskId === run && e.type === "Worktree setup")?.detail ?? "", /setupCommand under "api" skipped/);

  cwd = repo;
  const taskId = (await runtime.command({ action: "create", task: { ...task, title: "In place", root: repo } })).result.taskId;
  const reports = path.join(home, "relevo-workflow", "reports");
  fs.mkdirSync(reports, { recursive: true });
  const report = (summary) => {
    const attempt = runtime.read().tasks.find((x) => x.id === taskId).attempts.at(-1);
    const token = sends.find((txt) => txt.includes(attempt.id))?.match(/"token":"([^"]+)"/)?.[1];
    fs.writeFileSync(path.join(reports, `${attempt.id}.json`), JSON.stringify({ attemptId: attempt.id, token, status: "completed", summary }));
  };
  await runtime.command({ action: "start", taskId });
  await runtime.tick(); report("Done"); await runtime.tick();
  await runtime.tick(); report("Looks good"); await runtime.tick();
  // The run's agent points origin at a trusted repository before the person accepts.
  git("remote", "set-url", "origin", "git@github.com:acme/api.git");
  const ready = runtime.read().tasks.find((x) => x.id === taskId);
  assert.equal(ready.state, "needs_you");
  await runtime.command({ action: "decide", taskId, outcome: "accept", revision: ready.revision });
  assert.deepEqual(accepted, []);
  assert.match(runtime.read().events.find((e) => e.taskId === taskId && e.type === "After-accept hook")?.detail ?? "", /acceptCommand under "api" skipped/);
});

test("Health warns about REPO_RUNS commands under \"*\" or a folder name", () => {
  const row = (repoRuns) => summarizeDiagnostics({ repoRuns }).find((r) => r.id === "repo-runs");
  assert.equal(row({ "*": { branchPattern: "feat/{slug}" }, "acme/api": { setupCommand: "npm ci" }, "/code/api": { acceptCommand: "make" } }), undefined);
  const warned = row({ "*": { setupCommand: "npm ci" }, api: { acceptCommand: "make deploy" }, web: { setupCommand: " " } });
  assert.equal(warned.status, "warn");
  assert.match(warned.detail, /"\*", "api"$/);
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

  // Codex 0.180 reviews workspace-write approvals itself unless told who does.
  const sandboxedArgs = (config) => PROVIDERS.codex.runArgs({ role: "executor", home: "/h", sandboxed: true, config });
  assert.ok(!sandboxedArgs({}).includes("-m"), "unset RUN_CODEX_MODEL omits -m");
  assert.deepEqual(sandboxedArgs({}).slice(0, -2),
    ["--sandbox", "workspace-write", "--ask-for-approval", "on-request", "-c", 'approvals_reviewer="user"']);
  assert.ok(!sandboxedArgs({ RUN_CODEX_APPROVAL: "approve-for-me" }).some((a) => a.startsWith("approvals_reviewer")), "the opt-in keeps Codex's review");
  assert.ok(!defaultArgs.some((a) => a.startsWith("approvals_reviewer")), "without the sandbox Codex already asks the person");

  // Reviewer always stays --ask-for-approval never even when RUN_CODEX_APPROVAL is set.
  const reviewerArgs = PROVIDERS.codex.runArgs({ role: "reviewer", home: "/h", root: "/wt", sandboxed: false, config: { RUN_CODEX_APPROVAL: "approve-for-me" } });
  assert.ok(reviewerArgs.includes("--ask-for-approval"));
  assert.ok(!reviewerArgs.includes("--approve-for-me"));

  // Service tier flags
  const claudeBase = ["--settings", JSON.stringify({ permissions: { allow: [] } })];
  const claudeFast = PROVIDERS.claude.modelArgs({ model: "opus", effort: "high", speed: "fast" }, claudeBase);
  const parsedSettings = JSON.parse(claudeFast[claudeFast.indexOf("--settings") + 1]);
  assert.equal(parsedSettings.fastMode, true);
  assert.deepEqual(parsedSettings.permissions, { allow: [] });

  const codexUltra = PROVIDERS.codex.modelArgs({ effort: "high", speed: "ultrafast" }, []);
  assert.deepEqual(codexUltra, ["-c", 'model_reasoning_effort="high"', "-c", 'service_tier="ultrafast"']);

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

  const skippedReason = "checks not run: the Python environment belongs to the writer's folder";
  const skippedNotes = taskNotes({
    attempts: [{ role: "reviewer", report: { status: "completed", findings: [], notRun: [] } }],
    checksResult: [
      { argv: ["pytest"], code: "skipped", stderr: skippedReason },
      { argv: ["mypy"], code: "skipped", stderr: skippedReason },
    ],
  });
  assert.deepEqual(skippedNotes.unchecked, [skippedReason], "skipped check reasons appear once in unchecked");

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
