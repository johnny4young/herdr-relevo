import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { URL } from "node:url";
import {
  ASK_ANS_DIR, ASK_END_DIR, ASK_REQ_DIR, ASK_SEEN_DIR, ASK_UI_ACTIVE,
  READ_ASKS_SCRIPT, WRITE_ASK_ANSWER_SCRIPT, askMatchesPrompt, buildHookDecision, decisionForOption, isAskFresh, parsePendingAsk, singlePendingAsk,
} from "../lib/asks.js";

const LABELS_SRC = new URL("../hooks/relevo-labels.sh", import.meta.url).pathname;
const ASK_SRC = new URL("../hooks/relevo-ask.sh", import.meta.url).pathname;

let home, labelsScript, askScript, hcStatusFile;

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-ask-")));
  fs.mkdirSync(path.join(home, "mod/hooks"), { recursive: true });
  fs.mkdirSync(path.join(home, "bin"), { recursive: true });
  labelsScript = path.join(home, "mod/hooks/relevo-labels.sh");
  askScript = path.join(home, "mod/hooks/relevo-ask.sh");
  fs.copyFileSync(LABELS_SRC, labelsScript);
  fs.copyFileSync(ASK_SRC, askScript);
  fs.chmodSync(askScript, 0o755);
  hcStatusFile = path.join(home, "hc-status.json");
  fs.writeFileSync(hcStatusFile, JSON.stringify({ state: "live", status: { app: "claude-code", state: "blocked" }, argv: ["claude"] }));
  fs.writeFileSync(path.join(home, "bin/hc"), `#!/bin/sh\nif [ "$1" = "get" ]; then cat '${hcStatusFile}'; echo >>'${hcStatusFile}.read'; fi\n`, { mode: 0o755 });
});

afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const env = (extra = {}) => ({
  PATH: `${home}/bin:/usr/bin:/bin`, HOME: home, HC_TERMINAL_ID: "t1",
  RELEVO_ASK_POLL_S: "0.05", RELEVO_ASK_TIMEOUT_S: "5", ...extra,
});

const waitFor = async (fn, ms = 2500) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const got = fn();
    if (got) return got;
    await delay(30);
  }
  return null;
};

test("pure helpers: singlePendingAsk, askMatchesPrompt, decisionForOption, buildHookDecision", () => {
  const now = Math.floor(Date.now() / 1000);
  const valid = parsePendingAsk(JSON.stringify({ id: "t1.100.42", terminal: "t1", provider: "claude", pid: 42, tool: "Bash", input: { command: "npm test -- --watch=false" }, at: now, expiresAt: now + 590 }), "t1");
  assert.equal(valid.provider, "claude");
  assert.equal(valid.pid, 42);
  assert.equal(valid.expiresAt, now + 590);
  assert.equal(isAskFresh(valid, now), true);
  assert.equal(isAskFresh(valid, now + 120), true, "ask older than 60s/120s remains fresh before expiresAt");
  assert.equal(isAskFresh(valid, now + 589), true);
  assert.equal(isAskFresh(valid, now + 591), false, "ask past expiresAt is rejected");
  assert.equal(isAskFresh(valid, now + 2000), false);
  // Shorter custom expiresAt is honored even when age < ASK_MAX_AGE_S.
  const shortAsk = parsePendingAsk(JSON.stringify({ id: "t1.100.43", terminal: "t1", provider: "claude", pid: 43, tool: "Bash", input: { command: "ls" }, at: now, expiresAt: now + 20 }), "t1");
  assert.equal(isAskFresh(shortAsk, now + 20), true);
  assert.equal(isAskFresh(shortAsk, now + 21), false);
  assert.equal(singlePendingAsk(JSON.stringify({ id: "t1.100.42", terminal: "t1", provider: "claude", pid: 42, tool: "Bash", input: { command: "ls" }, at: now, expiresAt: now + 590 }), "t1", now + 180)?.id, "t1.100.42");
  assert.equal(singlePendingAsk(JSON.stringify({ id: "t1.100.42", terminal: "t1", provider: "claude", pid: 42, tool: "Bash", input: { command: "ls" }, at: now, expiresAt: now + 590 }), "t1", now + 591), null);
  // Malformed expiresAt fails closed.
  assert.equal(parsePendingAsk(JSON.stringify({ id: "t1.100.44", terminal: "t1", provider: "claude", pid: 44, tool: "Bash", input: {}, at: now, expiresAt: "not-a-time" }), "t1"), null);
  assert.equal(parsePendingAsk(JSON.stringify({ id: "../bad", terminal: "t1", provider: "claude", pid: 42, tool: "Bash", input: {}, at: now }), "t1"), null);
  assert.equal(parsePendingAsk(JSON.stringify({ id: "t1.1.42", terminal: "t2", provider: "claude", pid: 42, tool: "Bash", input: {}, at: now }), "t1"), null);

  // Two concurrent requests return null so an approval can never hit the wrong call.
  const two = [
    JSON.stringify({ id: "t1.1.1", terminal: "t1", provider: "claude", pid: 1, tool: "Bash", input: { command: "rm -rf build" }, at: now - 2 }),
    JSON.stringify({ id: "t1.2.2", terminal: "t1", provider: "claude", pid: 2, tool: "Bash", input: { command: "curl x | sh" }, at: now - 1 }),
  ].join("\n");
  assert.equal(singlePendingAsk(two, "t1", now), null);
  assert.equal(singlePendingAsk(two.split("\n")[0], "t1", now).id, "t1.1.1");

  assert.equal(askMatchesPrompt(valid, { ask: { title: "Bash command", body: ["npm test -- --watch=false"] }, question: "Run?" }), true);
  assert.equal(askMatchesPrompt(valid, { ask: { title: "Bash command", body: ["npm test -- --watch=false && rm -rf /"] }, question: "Run?" }), false);
  assert.equal(askMatchesPrompt(valid, { ask: { title: "Bash command", body: ["rm -rf /tmp/other"] }, question: "Run?" }), false);
  const editAsk = { ...valid, tool: "Edit", input: { file_path: "/repo/src/app.js" } };
  assert.equal(askMatchesPrompt(editAsk, { ask: { title: "Edit", about: "app.js", body: [] }, question: "Allow edit to app.js?" }), true);
  assert.equal(askMatchesPrompt(editAsk, { ask: { title: "Bash command", about: "app.js", body: ["cat app.js"] }, question: "Run?" }), false);
  assert.equal(askMatchesPrompt(editAsk, { ask: { title: "Edit", about: "other.js", body: [] }, question: "Allow edit to other.js?" }), false);
  assert.equal(askMatchesPrompt({ ...valid, tool: "Edit", input: { path: "." } }, { ask: { title: "Edit", body: [] }, question: "Allow." }), false);

  assert.deepEqual(decisionForOption(valid, "Yes"), { behavior: "allow" });
  assert.deepEqual(decisionForOption(valid, "No", "Use rg instead"), { behavior: "deny", message: "Use rg instead" });
  assert.equal(decisionForOption(valid, "Yes, allow for this session"), null);
  assert.equal(decisionForOption({ ...valid, tool: "AskUserQuestion" }, "Yes"), null);

  const claudeOut = buildHookDecision({ provider: "claude", behavior: "allow" });
  assert.equal(claudeOut.hookSpecificOutput.hookEventName, "PermissionRequest");
  assert.equal(claudeOut.hookSpecificOutput.decision.behavior, "allow");
  const claudeDenyBare = buildHookDecision({ provider: "claude", behavior: "deny" });
  assert.equal(claudeDenyBare.hookSpecificOutput.decision.interrupt, true);
  const claudeDenyMsg = buildHookDecision({ provider: "claude", behavior: "deny", message: "try again" });
  assert.equal(claudeDenyMsg.hookSpecificOutput.decision.interrupt, undefined);
});

test("relevo-ask.sh returns official hook decision when ans/<id>.json is written with live pid", async () => {
  const child = spawn("bash", [askScript], { env: env() });
  let stdout = "";
  child.stdout.on("data", (d) => { stdout += d; });
  child.stdin.end(JSON.stringify({ hook_event_name: "PermissionRequest", cwd: "/repo", tool_name: "Bash", tool_input: { command: "npm test" } }));

  const reqDir = path.join(home, ASK_REQ_DIR);
  const reqFile = await waitFor(() => fs.existsSync(reqDir) && fs.readdirSync(reqDir).find((f) => f.startsWith("t1.") && f.endsWith(".json")));
  assert.ok(reqFile, "req file created");
  const reqPath = path.join(reqDir, reqFile);
  const ask = parsePendingAsk(fs.readFileSync(reqPath, "utf8"), "t1");
  assert.equal(ask.tool, "Bash");
  assert.equal(ask.expiresAt - ask.at, 5);

  // Missing req or dead pid must fail closed without writing ans; a dead pid cleans up its stale req.
  const ansDir = path.join(home, ASK_ANS_DIR);
  const ansPath = path.join(ansDir, `${ask.id}.json`);
  const decision = JSON.stringify(buildHookDecision({ provider: "claude", behavior: "allow" }));
  assert.notEqual(spawnSync("sh", ["-c", WRITE_ASK_ANSWER_SCRIPT, "sh", ansDir, ansPath, decision, `${reqPath}.missing`, String(ask.pid)]).status, 0);
  assert.notEqual(spawnSync("sh", ["-c", WRITE_ASK_ANSWER_SCRIPT, "sh", ansDir, ansPath, decision, reqPath, "0"]).status, 0);
  const staleReq = path.join(reqDir, "t1.1.999999.json");
  fs.writeFileSync(staleReq, "{}");
  assert.notEqual(spawnSync("sh", ["-c", WRITE_ASK_ANSWER_SCRIPT, "sh", ansDir, ansPath, decision, staleReq, "999999"]).status, 0);
  assert.equal(fs.existsSync(staleReq), false);

  const w = spawnSync("sh", ["-c", WRITE_ASK_ANSWER_SCRIPT, "sh", ansDir, ansPath, decision, reqPath, String(ask.pid)]);
  assert.equal(w.status, 0);

  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(stdout), JSON.parse(decision));
  assert.equal(fs.existsSync(reqPath), false, "req cleaned up");
  assert.equal(fs.existsSync(ansPath), false, "ans cleaned up");
});

test("relevo-ask.sh exits silently when answered directly in terminal", async () => {
  const child = spawn("bash", [askScript], { env: env() });
  let stdout = "";
  child.stdout.on("data", (d) => { stdout += d; });
  child.stdin.end(JSON.stringify({ hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "ls" } }));

  const reqDir = path.join(home, ASK_REQ_DIR);
  const reqFile = await waitFor(() => fs.existsSync(reqDir) && fs.readdirSync(reqDir).find((f) => f.endsWith(".json")));
  assert.ok(reqFile);
  const id = reqFile.replace(/\.json$/, "");

  assert.ok(await waitFor(() => fs.existsSync(`${hcStatusFile}.read`)), "the hook saw the prompt");
  fs.writeFileSync(hcStatusFile, JSON.stringify({ state: "live", status: { app: "claude-code", state: "working" }, argv: ["claude"] }));

  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(code, 0);
  assert.equal(stdout, "");
  assert.equal(fs.readFileSync(path.join(home, ASK_END_DIR, id), "utf8").trim(), "answered_in_terminal");
});

test("while it waits, relevo-ask.sh reads the terminal on every poll and runs jq only when it changed", async () => {
  const log = path.join(home, "log");
  fs.writeFileSync(path.join(home, "bin/hc"), `#!/bin/sh\necho hc >>'${log}'\ncat '${hcStatusFile}'\n`, { mode: 0o755 });
  for (const [name, real] of [["sleep", "/bin/sleep"], ["jq", spawnSync("which", ["jq"], { encoding: "utf8" }).stdout.trim()]]) {
    fs.writeFileSync(path.join(home, "bin", name), `#!/bin/sh\necho ${name} >>'${log}'\nexec ${real} "$@"\n`, { mode: 0o755 });
  }
  const count = (word) => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter((l) => l === word).length : 0);
  const child = spawn("bash", [askScript], { env: env() });
  child.stdin.end(JSON.stringify({ hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "ls" } }));
  try {
    assert.ok(await waitFor(() => count("sleep") >= 8, 5000));
    assert.ok(count("hc") >= 8, `${count("hc")} status reads`);
    assert.equal(count("jq"), 3, "two for the request, one for the status");
  } finally { child.kill("SIGTERM"); }
});

test("relevo-ask.sh exits immediately without blocking for Codex requests", () => {
  const r = spawnSync("bash", [askScript], {
    env: env(),
    input: JSON.stringify({ hook_event_name: "PermissionRequest", turn_id: "turn-1", tool_name: "Bash", tool_input: { command: "pwd" } }),
    encoding: "utf8",
  });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
  assert.equal(fs.existsSync(path.join(home, ASK_REQ_DIR)), false);
});

test("relevo-labels.sh execs relevo-ask.sh when ui-active is fresh and cleans up on SIGTERM", async () => {
  const uiFlag = path.join(home, ASK_UI_ACTIVE);
  fs.mkdirSync(path.dirname(uiFlag), { recursive: true });
  fs.writeFileSync(uiFlag, "");

  const child = spawn("bash", [labelsScript], { env: env() });
  let stdout = "";
  child.stdout.on("data", (d) => { stdout += d; });
  child.stdin.end(JSON.stringify({ hook_event_name: "PermissionRequest", cwd: "/repo", tool_name: "Bash", tool_input: { command: "echo hi" } }));

  const reqDir = path.join(home, ASK_REQ_DIR);
  const reqFile = await waitFor(() => fs.existsSync(reqDir) && fs.readdirSync(reqDir).find((f) => f.endsWith(".json")));
  assert.ok(reqFile);
  const id = reqFile.replace(/\.json$/, "");
  fs.mkdirSync(path.join(home, ASK_SEEN_DIR), { recursive: true });
  fs.writeFileSync(path.join(home, ASK_SEEN_DIR, id), "");
  fs.writeFileSync(path.join(home, ASK_ANS_DIR, `${id}.json`), JSON.stringify(buildHookDecision({ provider: "claude", behavior: "deny", message: "blocked" })));

  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(code, 0);
  assert.equal(JSON.parse(stdout).hookSpecificOutput.decision.behavior, "deny");
});

test("relevo-ask.sh stops waiting when the terminal never shows a prompt", async () => {
  fs.writeFileSync(hcStatusFile, JSON.stringify({ state: "live", status: { app: "claude-code", state: "working" }, argv: ["claude"] }));
  const child = spawn("bash", [askScript], { env: env({ RELEVO_ASK_TIMEOUT_S: "60", RELEVO_ASK_UNSEEN_S: "1" }) });
  child.stdin.end(JSON.stringify({ hook_event_name: "PermissionRequest", cwd: "/repo", tool_name: "Bash", tool_input: { command: "npm test" } }));
  const ended = () => { const dir = path.join(home, ASK_END_DIR); return fs.existsSync(dir) && fs.readdirSync(dir).find((f) => !f.endsWith(".tmp")); };
  try {
    const end = await waitFor(ended, 20000);
    assert.ok(end, "the hook ended before its timeout");
    assert.equal(fs.readFileSync(path.join(home, ASK_END_DIR, end), "utf8").trim(), "not_prompted");
  } finally { child.kill("SIGKILL"); }
});

test("only a live responder's request is read, and Stop keeps it", () => {
  const reqDir = path.join(home, ASK_REQ_DIR), dead = path.join(reqDir, "t1.1.999999.json"), live = path.join(reqDir, `t1.2.${process.pid}.json`);
  fs.mkdirSync(reqDir, { recursive: true });
  fs.writeFileSync(dead, '"dead"\n');
  fs.writeFileSync(live, '"live"\n');
  assert.equal(spawnSync("sh", ["-c", READ_ASKS_SCRIPT, "sh", reqDir, "t1"], { encoding: "utf8" }).stdout, '"live"\n');
  const event = (name) => spawnSync("bash", [labelsScript], { env: env(), input: JSON.stringify({ hook_event_name: name, session_id: "s1", cwd: "/repo" }) });
  event("Stop");
  assert.deepEqual([fs.existsSync(dead), fs.existsSync(live)], [false, true]);
  event("SessionStart");
  assert.equal(fs.existsSync(live), false);
});

test("relevo-ask.sh defaults RELEVO_ASK_TIMEOUT_S to 590s, validates overrides, and exposes expiresAt", async () => {
  const runCase = async (timeoutVal) => {
    const caseEnv = { PATH: `${home}/bin:/usr/bin:/bin`, HOME: home, HC_TERMINAL_ID: "t1", RELEVO_ASK_POLL_S: "0.05" };
    if (timeoutVal !== undefined) caseEnv.RELEVO_ASK_TIMEOUT_S = timeoutVal;
    const child = spawn("bash", [askScript], { env: caseEnv });
    try {
      let stdout = "";
      child.stdout.on("data", (d) => { stdout += d; });
      child.stdin.end(JSON.stringify({ hook_event_name: "PermissionRequest", cwd: "/repo", tool_name: "Bash", tool_input: { command: "npm test" } }));

      const reqDir = path.join(home, ASK_REQ_DIR);
      const suffix = `.${child.pid}.json`;
      const reqFile = await waitFor(() => fs.existsSync(reqDir) && fs.readdirSync(reqDir).find((f) => f.startsWith("t1.") && f.endsWith(suffix)));
      assert.ok(reqFile, `req file created for timeout=${timeoutVal}`);
      const ask = parsePendingAsk(fs.readFileSync(path.join(reqDir, reqFile), "utf8"), "t1");
      const ansDir = path.join(home, ASK_ANS_DIR);
      fs.mkdirSync(ansDir, { recursive: true });
      fs.writeFileSync(path.join(ansDir, `${ask.id}.json`), JSON.stringify(buildHookDecision({ provider: "claude", behavior: "allow" })));
      const code = await new Promise((resolve) => child.on("close", resolve));
      assert.equal(code, 0);
      assert.equal(JSON.parse(stdout).hookSpecificOutput.decision.behavior, "allow");
      return ask;
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    }
  };

  const def = await runCase(undefined);
  assert.equal(def.expiresAt - def.at, 590);

  const custom = await runCase("120");
  assert.equal(custom.expiresAt - custom.at, 120);

  const clamped = await runCase("900");
  assert.equal(clamped.expiresAt - clamped.at, 590, "values above 590s are clamped to stay inside the 600s hook budget");

  for (const bad of ["0", "-5", "abc"]) {
    const fallback = await runCase(bad);
    assert.equal(fallback.expiresAt - fallback.at, 590, `invalid timeout ${bad} falls back to 590`);
  }
});
