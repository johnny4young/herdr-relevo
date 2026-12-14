import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { formatRunBranch, isSafeRunBranch, repoRunConfig } from "../lib/repo-runs.js";
import { summarizeDiagnostics } from "../lib/diagnostics.js";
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
    "acme/my-app": { acceptCommand: "echo slug" },
    "/code/my-app": { setupCommand: "echo root" },
  };
  assert.deepEqual(repoRunConfig("/code/my-app", cfg, { slug: "acme/my-app" }), {
    branchPattern: "feat/{slug}",
    setupCommand: "echo root",
    acceptCommand: "echo slug",
  });
  // Another clone with the same folder name keeps the branch pattern but never the commands.
  assert.deepEqual(repoRunConfig("/clones/my-app", cfg, { slug: "stranger/my-app" }), { branchPattern: "feat/{slug}" });
  assert.deepEqual(repoRunConfig("my-app", cfg), { branchPattern: "feat/{slug}" });
  assert.deepEqual(repoRunConfig("/code/other", null), {});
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
