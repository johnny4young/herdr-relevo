// The optional hook in hooks/relevo-labels.sh, run with bash in a temp home; a fake hc writes down its labels.
import "./fake/git-env.mjs";
import { test, beforeEach, afterEach } from "node:test";
import { URL } from "node:url";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SOURCE = new URL("../hooks/relevo-labels.sh", import.meta.url).pathname;
const CONFIG = `export const ACCOUNTS = [
  { key: "personal", label: "Personal", letter: "P", launcher: "claude", claudeDir: ".claude", bg: "#000", fg: "#fff" },
  {
    key: "work", label: "Work", letter: "W", launcher: "x", claudeDir: ".claude-work",
    bg: "#000", fg: "#fff",
  },
];
export const CODEX = { key: "codex", label: "Codex", letter: "X", launcher: "codex", bg: "#000", fg: "#fff" };
`;
const EVENTS = ["SessionStart", "Stop", "SessionEnd", "PermissionRequest", "StopFailure", "Notification", "UserPromptSubmit"];
const NOTIFY_MATCHER = "elicitation_dialog|elicitation_url_dialog|elicitation_response|elicitation_complete|quota_auto_resume_fired|quota_auto_resume_stale|agent_needs_input|agent_completed";

let home, script, settingsPath, log;
beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-hook-")));
  fs.mkdirSync(path.join(home, "mod/hooks"), { recursive: true });
  fs.mkdirSync(path.join(home, "bin"));
  fs.mkdirSync(path.join(home, ".claude"));
  script = path.join(home, "mod/hooks/relevo-labels.sh");
  fs.copyFileSync(SOURCE, script);
  fs.writeFileSync(path.join(home, "mod/config.js"), CONFIG);
  log = path.join(home, "hc.log");
  fs.writeFileSync(path.join(home, "bin/hc"), `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done >> '${log}'\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(home, "bin/ps"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  settingsPath = path.join(home, ".claude/settings.json");
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const env = (extra = {}) => ({ PATH: `${home}/bin:/usr/bin:/bin`, HOME: home, ...extra });
const run = (args, extra) => spawnSync("bash", [script, ...args], { env: env(extra), encoding: "utf8" });
const hook = (data, extra = {}) => {
  const r = spawnSync("bash", [script], { env: env({ HC_TERMINAL_ID: "t1", ...extra }), input: JSON.stringify(data), encoding: "utf8" });
  assert.equal(r.status, 0);
  return fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : [];
};
const labels = (lines) => Object.fromEntries(lines.slice(2).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const repo = (branch) => {
  const dir = path.join(home, "repo");
  fs.mkdirSync(dir);
  execFileSync("git", ["-C", dir, "init", "-q"]);
  execFileSync("git", ["-C", dir, "checkout", "-q", "-b", branch]);
  return dir;
};
const read = () => JSON.parse(fs.readFileSync(settingsPath, "utf8"));
const write = (value) => fs.writeFileSync(settingsPath, typeof value === "string" ? value : JSON.stringify(value));
const backups = () => fs.readdirSync(path.join(home, ".claude")).filter((f) => f.startsWith("settings.json.relevo-backup-"));
const installedCommand = () => `[ -f ${script} ] && bash ${script} || true`;

test("a stop sets every label, background work counted most first", () => {
  const cwd = repo("feat/ABC-12-x");
  const got = hook({
    hook_event_name: "Stop", cwd, transcript_path: "/t.jsonl",
    background_tasks: [{ type: "agent" }, { type: "shell" }, { type: "shell" }, {}], session_crons: [{}],
  }, { CLAUDE_CONFIG_DIR: `${home}/.claude-work/` });
  assert.deepEqual(got.slice(0, 2), ["label", "t1"]);
  const gotLabels = labels(got);
  assert.match(gotLabels["agent.turn-at"], /^\d+$/);
  delete gotLabels["agent.turn-at"];
  assert.deepEqual(gotLabels, {
    "agent.wait": "watch", "agent.bg": "⧗ 2 shells · 1 agent · 1 task", "agent.account": "work",
    "agent.jira": "ABC-12", "agent.transcript": "/t.jsonl", "agent.stop": "", "agent.stop-at": "", "agent.limit": "",
    "agent.mcp": "", "agent.ask": "", "agent.ended": "",
  });
});

test("wakeups alone, the default account and a branch without a ticket", () => {
  const cwd = repo("feat/trim-ABC-12x");
  const gotLabels = labels(hook({ hook_event_name: "Stop", cwd, session_crons: [{}, {}] }));
  assert.match(gotLabels["agent.turn-at"], /^\d+$/);
  delete gotLabels["agent.turn-at"];
  assert.deepEqual(gotLabels, {
    "agent.wait": "timer", "agent.bg": "⏰ 2 wakeups", "agent.account": "personal", "agent.jira": "", "agent.transcript": "",
    "agent.stop": "", "agent.stop-at": "", "agent.limit": "", "agent.mcp": "", "agent.ask": "", "agent.ended": "",
  });
});

test("an account folder that isn't in config.js leaves the account empty", () => {
  assert.equal(labels(hook({ hook_event_name: "SessionStart" }, { CLAUDE_CONFIG_DIR: `${home}/.other` }))["agent.account"], "");
});

test("a turn that ends with a question labels its terminal and keeps the question in a private file, until you answer", () => {
  const file = path.join(home, ".local/state/relevo/questions/t1");
  const stop = (message) => { fs.rmSync(log, { force: true }); return hook({ hook_event_name: "Stop", last_assistant_message: message }); };
  const got = stop("Listo: 3 PRs verdes.\n\n**Depende de ti**\n- Todo pasó. ¿Mergeo el **#12** ahora?**\n\n");
  assert.equal(labels(got)["agent.ask"], "question");
  assert.ok(!got.join("\n").includes("Mergeo"), "the question never shows in the process list");
  assert.equal(fs.readFileSync(file, "utf8"), "Todo pasó. ¿Mergeo el **#12** ahora?\n");
  assert.deepEqual([fs.statSync(file).mode & 0o777, fs.statSync(path.dirname(file)).mode & 0o777], [0o600, 0o700]);

  for (const asks of ['Should I merge it? I held it back.', 'He asked "ship it?"', "¿Sigo? (tarda 5 min)"]) {
    assert.equal(labels(stop(asks))["agent.ask"], "question", asks);
  }
  for (const quiet of ["Why did it fail?\nThe port was taken.", "See https://x.dev/?a=1", "Done.", "", null, { text: "a?" }]) {
    assert.equal(labels(stop(quiet))["agent.ask"], "", JSON.stringify(quiet));
    assert.equal(fs.existsSync(file), false);
  }
  for (const event of ["UserPromptSubmit", "SessionStart", "SessionEnd"]) {
    stop("Merge it?");
    fs.rmSync(log);
    assert.equal(labels(hook({ hook_event_name: event }))["agent.ask"], "", event);
    assert.equal(fs.existsSync(file), false, event);
  }

  // Orphaned question files older than 7 days are pruned when a new question is recorded.
  const stale = path.join(home, ".local/state/relevo/questions/dead-terminal");
  fs.mkdirSync(path.dirname(stale), { recursive: true });
  fs.writeFileSync(stale, "Old question?\n");
  const tenDaysAgo = (Date.now() - 10 * 86400_000) / 1000;
  fs.utimesSync(stale, tenDaysAgo, tenDaysAgo);
  stop("Still waiting?");
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(file), true);
});

test("session end clears active labels and records agent.ended", () => {
  const got = labels(hook({ hook_event_name: "SessionEnd", transcript_path: "/t.jsonl", background_tasks: [{}] }));
  assert.deepEqual(Object.keys(got), [
    "agent.wait", "agent.bg", "agent.account", "agent.jira", "agent.transcript",
    "agent.stop", "agent.stop-at", "agent.limit", "agent.model", "agent.turn-at",
    "agent.mcp", "agent.ask", "agent.ended",
  ]);
  for (const [k, v] of Object.entries(got)) {
    if (k === "agent.ended") assert.match(v, /^\d+$/);
    else assert.equal(v, "", k);
  }
});

test("outside a Herdr terminal, or with input it can't read, it does nothing and exits 0", () => {
  assert.deepEqual(hook({ hook_event_name: "Stop" }, { HC_TERMINAL_ID: "" }), []);
  const r = spawnSync("bash", [script], { env: env({ HC_TERMINAL_ID: "t1" }), input: "{not json", encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.equal(fs.existsSync(log), false);
});

test("install keeps everything else, and running it again changes nothing", () => {
  const other = { hooks: [{ type: "command", command: "other" }] };
  write({ model: "m", hooks: { Stop: [other] } });
  assert.equal(run(["--check"]).status, 1);
  assert.equal(run(["--install"]).status, 0);
  const first = fs.readFileSync(settingsPath, "utf8"), settings = JSON.parse(first);
  assert.equal(settings.model, "m");
  assert.deepEqual(settings.hooks.Stop[0], other);
  assert.deepEqual(Object.keys(settings.hooks).sort(), [...EVENTS].sort());
  assert.equal(settings.hooks.SessionEnd[0].hooks[0].command, installedCommand());
  assert.equal(settings.hooks.SessionEnd[0].hooks[0].timeout, undefined);
  assert.equal(settings.hooks.PermissionRequest[0].hooks[0].command, installedCommand());
  assert.equal(settings.hooks.PermissionRequest[0].hooks[0].timeout, 600);
  assert.equal(settings.hooks.StopFailure[0].hooks[0].command, installedCommand());
  assert.equal(settings.hooks.StopFailure[0].matcher, undefined);
  assert.equal(settings.hooks.Notification[0].matcher, NOTIFY_MATCHER);
  assert.equal(settings.hooks.Notification[0].hooks[0].command, installedCommand());
  assert.equal(backups().length, 1);
  assert.equal(run(["--check"]).status, 0);
  run(["--install"]);
  assert.equal(fs.readFileSync(settingsPath, "utf8"), first);
  assert.equal(backups().length, 1);
});

test("PermissionRequest without timeout 600 is detected as outdated and migrated cleanly", () => {
  const entry = (extra = {}) => ({ hooks: [{ type: "command", command: installedCommand(), ...extra }] });
  const notif = () => ({ matcher: NOTIFY_MATCHER, hooks: [{ type: "command", command: installedCommand() }] });
  write({ hooks: {
    SessionStart: [entry()],
    Stop: [entry()],
    SessionEnd: [entry()],
    PermissionRequest: [entry()],
    StopFailure: [entry()],
    Notification: [notif()],
  } });
  const missingTimeout = run(["--check"]);
  assert.equal(missingTimeout.status, 1);
  assert.match(missingTimeout.stdout, /personal \(\.claude\): outdated/);
  assert.equal(run(["--install"]).status, 0);
  assert.equal(run(["--check"]).status, 0);
  assert.equal(read().hooks.PermissionRequest[0].hooks[0].timeout, 600);

  // An older explicit timeout (e.g. 60s) is also upgraded to 600s.
  write({ hooks: {
    SessionStart: [entry()],
    Stop: [entry()],
    SessionEnd: [entry()],
    PermissionRequest: [entry({ timeout: 60 })],
    StopFailure: [entry()],
    Notification: [notif()],
  } });
  const shortTimeout = run(["--check"]);
  assert.equal(shortTimeout.status, 1);
  assert.match(shortTimeout.stdout, /personal \(\.claude\): outdated/);
  assert.equal(run(["--install"]).status, 0);
  assert.equal(run(["--check"]).status, 0);
  assert.equal(read().hooks.PermissionRequest[0].hooks[0].timeout, 600);
});

test("older 4-event install and wrong Notification matcher are outdated and upgraded without touching third-party hooks", () => {
  const entry = (extra = {}) => ({ hooks: [{ type: "command", command: installedCommand(), ...extra }] });
  const thirdParty = { matcher: "idle_prompt", hooks: [{ type: "command", command: "notify-send idle" }] };
  write({ hooks: {
    SessionStart: [entry()],
    Stop: [entry()],
    SessionEnd: [entry()],
    PermissionRequest: [entry({ timeout: 600 })],
    Notification: [thirdParty],
  } });
  const check = run(["--check"]);
  assert.equal(check.status, 1);
  assert.match(check.stdout, /personal \(\.claude\): outdated/);
  assert.equal(run(["--install"]).status, 0);
  assert.equal(run(["--check"]).status, 0);
  const after = read().hooks;
  assert.deepEqual(Object.keys(after).sort(), [...EVENTS].sort());
  assert.equal(after.StopFailure.length, 1);
  assert.equal(after.Notification.length, 2);
  assert.deepEqual(after.Notification[0], thirdParty);
  assert.equal(after.Notification[1].matcher, NOTIFY_MATCHER);
  assert.equal(after.Notification[1].hooks[0].command, installedCommand());

  // Our hook sitting in a group with a different matcher beside a third-party hook moves cleanly to its own group.
  write({ hooks: {
    SessionStart: [entry()],
    Stop: [entry()],
    SessionEnd: [entry()],
    PermissionRequest: [entry({ timeout: 600 })],
    StopFailure: [entry()],
    Notification: [{ matcher: "elicitation_dialog", hooks: [{ type: "command", command: "other-notify" }, { type: "command", command: installedCommand() }] }],
  } });
  assert.equal(run(["--check"]).status, 1);
  assert.equal(run(["--install"]).status, 0);
  assert.equal(run(["--check"]).status, 0);
  const migrated = read().hooks.Notification;
  assert.equal(migrated.length, 2);
  assert.deepEqual(migrated[0], { matcher: "elicitation_dialog", hooks: [{ type: "command", command: "other-notify" }] });
  assert.equal(migrated[1].matcher, NOTIFY_MATCHER);
  assert.equal(migrated[1].hooks[0].command, installedCommand());

  // Uninstall removes only Relevo's hooks across all 6 events, preserving third-party hooks.
  assert.equal(run(["--uninstall"]).status, 0);
  assert.deepEqual(read(), { hooks: { Notification: [{ matcher: "elicitation_dialog", hooks: [{ type: "command", command: "other-notify" }] }] } });
});

test("the command exits 0 when the script is gone", () => {
  run(["--install"]);
  const gone = read().hooks.Stop[0].hooks[0].command.replaceAll(script, path.join(home, "moved/relevo-labels.sh"));
  assert.equal(spawnSync("sh", ["-c", gone]).status, 0);
});

test("commands for a moved script are outdated and get replaced", () => {
  const moved = `${home}/old place/relevo-labels.sh`;
  const old = (command) => ({ hooks: [{ type: "command", command }] });
  const other = { hooks: [{ type: "command", command: "other" }] };
  write({ hooks: {
    SessionStart: [old("[ -f /old/relevo-labels.sh ] && bash /old/relevo-labels.sh || true")],
    Stop: [other, old(`[ -f '${moved}' ] && bash '${moved}' || true`)],
    SessionEnd: [old(`[ -f '${moved}' ] && bash '${moved}' || true`)],
  } });
  const check = run(["--check"]);
  assert.equal(check.status, 1);
  assert.match(check.stdout, /personal \(\.claude\): outdated/);
  run(["--install"]);
  assert.equal(run(["--check"]).status, 0);
  const stop = read().hooks.Stop;
  assert.deepEqual(stop[0], other);
  assert.equal(stop.length, 2);
  for (const e of EVENTS) assert.deepEqual(read().hooks[e].flatMap((g) => g.hooks.map((h) => h.command)).filter((c) => c !== "other"), [installedCommand()]);
});

test("a stale command beside the current one is cleaned", () => {
  run(["--install"]);
  const settings = read();
  settings.hooks.Stop.push({ hooks: [{ type: "command", command: "[ -f /moved/away/relevo-labels.sh ] && bash /moved/away/relevo-labels.sh || true" }] });
  write(settings);
  const check = run(["--check"]);
  assert.equal(check.status, 1);
  assert.match(check.stdout, /outdated/);
  run(["--install"]);
  assert.equal(run(["--check"]).status, 0);
  assert.equal(read().hooks.Stop.length, 1);
});

test("someone else's command and the entry's own settings stay", () => {
  const own = { type: "command", command: "tee log | bash /old/relevo-labels.sh; backup.sh" };
  const old = { type: "command", command: "[ -f /old/relevo-labels.sh ] && bash /old/relevo-labels.sh || true", timeout: 5 };
  write({ hooks: { Stop: [{ hooks: [own, old] }] } });
  run(["--install"]);
  const stop = read().hooks.Stop;
  assert.deepEqual(stop[0].hooks[0], own);
  assert.equal(stop[0].hooks[1].timeout, 5);
  assert.equal(stop[0].hooks[1].command, installedCommand());
});

test("uninstall removes only this hook", () => {
  const other = { hooks: [{ type: "command", command: "other" }] };
  write({ model: "m", hooks: { Stop: [other] } });
  run(["--install"]);
  assert.match(run(["--uninstall"]).stdout, /personal \(\.claude\): removed/);
  assert.deepEqual(read(), { model: "m", hooks: { Stop: [other] } });
});

test("invalid settings are left alone", () => {
  write("{not json");
  const r = run(["--install"]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /not valid JSON/);
  assert.equal(fs.readFileSync(settingsPath, "utf8"), "{not json");
});

test("a symlinked settings file stays linked", () => {
  const real = path.join(home, "real.json");
  fs.writeFileSync(real, "{}");
  fs.symlinkSync(real, settingsPath);
  run(["--install"]);
  assert.ok(fs.lstatSync(settingsPath).isSymbolicLink());
  assert.ok(JSON.parse(fs.readFileSync(real, "utf8")).hooks);
});

test("an account folder that doesn't exist is skipped and never created", () => {
  const r = run(["--install"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /work \(\.claude-work\): no such folder, skipped/);
  assert.equal(fs.existsSync(path.join(home, ".claude-work")), false);
});

test("an unknown option exits 2", () => {
  assert.equal(run(["--nope"]).status, 2);
});

const asksDir = () => path.join(home, ".local/state/relevo/asks/t1");
const files = () => (fs.existsSync(asksDir()) ? fs.readdirSync(asksDir()) : []);
const notes = () => files().map((f) => JSON.parse(fs.readFileSync(path.join(asksDir(), f), "utf8"))).sort((a, b) => a.at - b.at);
const request = (extra = {}) => ({
  hook_event_name: "PermissionRequest", cwd: "/repo", tool_name: "Bash",
  tool_input: { command: 'printf "a\\nb\\n" > out.txt && cat out.txt', description: "Write two lines" }, ...extra,
});

test("a permission request is noted for the Inbox, answers nothing and sets no label", () => {
  const r = spawnSync("bash", [script], { env: env({ HC_TERMINAL_ID: "t1" }), input: JSON.stringify(request()), encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
  assert.equal(fs.existsSync(log), false);
  assert.match(files().join(), /^ask-\w+\.json$/);
  const [note] = notes();
  assert.equal(note.terminal, "t1");
  assert.equal(note.tool, "Bash");
  assert.deepEqual(note.input, request().tool_input);
  assert.ok(Math.abs(note.at - Date.now() / 1000) < 60);
  assert.equal(fs.statSync(path.join(asksDir(), files()[0])).mode & 0o777, 0o600);
  assert.equal(fs.statSync(asksDir()).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.dirname(asksDir())).mode & 0o777, 0o700);
});

test("requests asked at the same moment each keep their own note", async () => {
  const { spawn } = await import("node:child_process");
  const one = (command) => new Promise((done) => {
    const child = spawn("bash", [script], { env: env({ HC_TERMINAL_ID: "t1" }) });
    child.on("close", done);
    child.stdin.end(JSON.stringify(request({ tool_input: { command } })));
  });
  const commands = Array.from({ length: 12 }, (_, i) => `command ${i}`);
  await Promise.all(commands.map(one));
  assert.deepEqual(notes().map((n) => n.input.command).sort(), [...commands].sort());
  assert.equal(files().every((f) => f.startsWith("ask-")), true);
});

test("a note older than a minute goes when the next request comes", () => {
  hook(request({ tool_input: { command: "old" } }));
  const old = path.join(asksDir(), files()[0]), then = new Date(Date.now() - 5 * 60000);
  fs.utimesSync(old, then, then);
  hook(request({ tool_input: { command: "new" } }));
  assert.deepEqual(notes().map((n) => n.input.command), ["new"]);
});

test("a huge request keeps its start, and a terminal id that is a path writes nothing", () => {
  hook(request({ tool_input: { command: "x".repeat(50000) } }));
  assert.equal(notes()[0].input.command.length, 20001);
  hook(request(), { HC_TERMINAL_ID: "../t1" });
  hook(request(), { HC_TERMINAL_ID: "mac/t1" });
  assert.deepEqual(fs.readdirSync(path.dirname(asksDir())), ["t1"]);
  assert.equal(files().length, 1);
});

test("the notes go when a session starts, or the turn or the session ends", () => {
  for (const event of ["SessionStart", "Stop", "SessionEnd"]) {
    hook(request());
    assert.equal(files().length, 1);
    hook({ hook_event_name: event });
    assert.equal(fs.existsSync(asksDir()), false, event);
  }
});

test("another event whose text names a permission request is not one", () => {
  hook({ hook_event_name: "Stop", cwd: '"hook_event_name": "PermissionRequest"' });
  assert.deepEqual(files(), []);
});

test("a request that can't be read is still noted, by its time alone", () => {
  spawnSync("bash", [script], { env: env({ HC_TERMINAL_ID: "t1" }), input: '{"hook_event_name": "PermissionRequest", broken', encoding: "utf8" });
  const [note] = notes();
  assert.deepEqual({ ...note, at: 0 }, { at: 0, terminal: "t1", tool: "", input: {} });
  assert.ok(Math.abs(note.at - Date.now() / 1000) < 60);
});

test("outside Herdr a terminal session is noted for Elsewhere, and its end removes the note", () => {
  const outside = (data, extra = {}) => {
    const r = spawnSync("bash", [script], { env: env({ TERM_PROGRAM: "Apple_Terminal", __CFBundleIdentifier: "com.apple.Terminal", ...extra }), input: JSON.stringify(data), encoding: "utf8" });
    assert.equal(r.status, 0);
  };
  const note = path.join(home, ".local/state/relevo/elsewhere/s-1.json");
  const base = { session_id: "s-1", cwd: "/w/app", transcript_path: "/w/t.jsonl" };
  outside({ hook_event_name: "SessionStart", ...base });
  const saved = JSON.parse(fs.readFileSync(note, "utf8"));
  assert.deepEqual({ ...saved, at: 0 }, { session: "s-1", event: "SessionStart", cwd: "/w/app", transcript: "/w/t.jsonl", app: "Apple_Terminal",
    bundle: "com.apple.Terminal", dir: ".claude", at: 0, tool: "" });
  outside({ hook_event_name: "PermissionRequest", tool_name: "Bash", ...base });
  assert.equal(JSON.parse(fs.readFileSync(note, "utf8")).tool, "Bash");
  outside({ hook_event_name: "SessionEnd", ...base });
  assert.equal(fs.existsSync(note), false);
  outside({ hook_event_name: "SessionStart", ...base }, { CLAUDE_CODE_ENTRYPOINT: "claude-desktop" });
  outside({ hook_event_name: "SessionStart", ...base, session_id: "../x" });
  assert.equal(fs.existsSync(note), false);
  assert.deepEqual(fs.readdirSync(path.join(home, ".local/state/relevo/elsewhere")), []);
  assert.equal(fs.existsSync(log), false, "outside Herdr it sets no labels");
});

test("inside Herdr nothing is noted for Elsewhere", () => {
  hook({ hook_event_name: "SessionStart", session_id: "s-2", cwd: home });
  assert.equal(fs.existsSync(path.join(home, ".local/state/relevo/elsewhere")), false);
});

test("StopFailure labels agent.stop with a sanitized error token, clears asks, and writes Elsewhere notes outside Herdr", () => {
  hook(request());
  assert.equal(files().length, 1);
  const resetLog = () => fs.rmSync(log, { force: true });
  resetLog();

  const rl = labels(hook({ hook_event_name: "StopFailure", error: "rate_limit" }));
  assert.match(rl["agent.stop-at"], /^\d+$/);
  delete rl["agent.stop-at"];
  assert.deepEqual(rl, { "agent.stop": "rate_limit", "agent.limit": "unknown", "agent.turn-at": "", "agent.mcp": "", "agent.ask": "" });
  assert.equal(fs.existsSync(asksDir()), false);

  resetLog();
  const auth = labels(hook({ hook_event_name: "StopFailure", error: "AUTHENTICATION_FAILED" }));
  assert.match(auth["agent.stop-at"], /^\d+$/);
  delete auth["agent.stop-at"];
  assert.deepEqual(auth, { "agent.stop": "authentication_failed", "agent.limit": "", "agent.turn-at": "", "agent.mcp": "", "agent.ask": "" });

  resetLog();
  const bad = labels(hook({ hook_event_name: "StopFailure", error: "../bad; rm -rf /" }));
  assert.match(bad["agent.stop-at"], /^\d+$/);
  delete bad["agent.stop-at"];
  assert.deepEqual(bad, { "agent.stop": "error", "agent.limit": "", "agent.turn-at": "", "agent.mcp": "", "agent.ask": "" });

  resetLog();
  const obj = labels(hook({ hook_event_name: "StopFailure", error: { type: "rate_limit" } }));
  assert.match(obj["agent.stop-at"], /^\d+$/);
  delete obj["agent.stop-at"];
  assert.deepEqual(obj, { "agent.stop": "error", "agent.limit": "", "agent.turn-at": "", "agent.mcp": "", "agent.ask": "" });

  // SessionStart, Stop and SessionEnd all clear agent.stop.
  for (const event of ["SessionStart", "Stop", "SessionEnd"]) {
    resetLog();
    assert.equal(labels(hook({ hook_event_name: event }))["agent.stop"], "", event);
  }

  // Outside Herdr: writes StopFailure with sanitized error into Elsewhere note.
  resetLog();
  const outside = (data) => {
    const r = spawnSync("bash", [script], { env: env({ TERM_PROGRAM: "Apple_Terminal", __CFBundleIdentifier: "com.apple.Terminal" }), input: JSON.stringify(data), encoding: "utf8" });
    assert.equal(r.status, 0);
  };
  const notePath = path.join(home, ".local/state/relevo/elsewhere/s-stop.json");
  outside({ hook_event_name: "StopFailure", session_id: "s-stop", cwd: "/w/app", transcript_path: "/w/t.jsonl", error: "rate_limit" });
  const saved = JSON.parse(fs.readFileSync(notePath, "utf8"));
  assert.equal(saved.event, "StopFailure");
  assert.equal(saved.error, "rate_limit");
  assert.equal(fs.existsSync(log), false);
});

test("Notification handles MCP elicitation and quota auto-resume events inside and outside Herdr", () => {
  const resetLog = () => fs.rmSync(log, { force: true });

  assert.deepEqual(labels(hook({ hook_event_name: "Notification", notification_type: "elicitation_dialog" })), { "agent.mcp": "wait", "agent.stop": "", "agent.stop-at": "", "agent.limit": "" });
  resetLog();
  assert.deepEqual(labels(hook({ hook_event_name: "Notification", notification_type: "elicitation_url_dialog" })), { "agent.mcp": "wait", "agent.stop": "", "agent.stop-at": "", "agent.limit": "" });
  resetLog();
  for (const notification_type of ["elicitation_response", "elicitation_complete"]) {
    resetLog();
    assert.deepEqual(labels(hook({ hook_event_name: "Notification", notification_type })), { "agent.mcp": "" }, notification_type);
  }
  resetLog();
  // A new prompt means the agent moved on from a limit cutoff or an MCP wait.
  assert.deepEqual(labels(hook({ hook_event_name: "UserPromptSubmit", prompt: "go on" })), { "agent.stop": "", "agent.stop-at": "", "agent.limit": "", "agent.mcp": "", "agent.ask": "", "agent.ended": "" });
  resetLog();
  assert.deepEqual(labels(hook({ hook_event_name: "Notification", notification_type: "quota_auto_resume_fired" })), { "agent.stop": "", "agent.stop-at": "", "agent.limit": "" });
  resetLog();
  assert.deepEqual(labels(hook({ hook_event_name: "Notification", notification_type: "quota_auto_resume_stale" })), { "agent.stop": "rate_limit" });
  resetLog();
  // Unrelated notifications are ignored cleanly and exit 0.
  assert.deepEqual(hook({ hook_event_name: "Notification", notification_type: "idle_prompt" }), []);

  // SessionStart / Stop / SessionEnd clear agent.mcp.
  for (const event of ["SessionStart", "Stop", "SessionEnd"]) {
    resetLog();
    assert.equal(labels(hook({ hook_event_name: event }))["agent.mcp"], "", event);
  }

  // Outside Herdr: handled notifications update the Elsewhere note, unrelated ones do not clobber it.
  const outside = (data) => {
    const r = spawnSync("bash", [script], { env: env({ TERM_PROGRAM: "ghostty", __CFBundleIdentifier: "com.mitchellh.ghostty" }), input: JSON.stringify(data), encoding: "utf8" });
    assert.equal(r.status, 0);
  };
  const notePath = path.join(home, ".local/state/relevo/elsewhere/s-notif.json");
  const base = { session_id: "s-notif", cwd: "/w/app", transcript_path: "/w/t.jsonl" };
  outside({ hook_event_name: "Notification", notification_type: "elicitation_dialog", ...base });
  assert.equal(JSON.parse(fs.readFileSync(notePath, "utf8")).notification_type, "elicitation_dialog");
  outside({ hook_event_name: "Notification", notification_type: "idle_prompt", ...base });
  assert.equal(JSON.parse(fs.readFileSync(notePath, "utf8")).notification_type, "elicitation_dialog");
  outside({ hook_event_name: "Notification", notification_type: "quota_auto_resume_fired", ...base });
  assert.equal(JSON.parse(fs.readFileSync(notePath, "utf8")).notification_type, "quota_auto_resume_fired");
  outside({ hook_event_name: "UserPromptSubmit", prompt: "go on", ...base });
  assert.equal(JSON.parse(fs.readFileSync(notePath, "utf8")).event, "UserPromptSubmit");
});

test("Notification matcher upgrade flags older matcher as outdated and installs the new one", () => {
  const oldMatcher = "elicitation_dialog|elicitation_url_dialog|elicitation_response|elicitation_complete|quota_auto_resume_fired|quota_auto_resume_stale";
  const hooks = Object.fromEntries(EVENTS.map((e) => [e, [
    e === "Notification"
      ? { matcher: oldMatcher, hooks: [{ type: "command", command: installedCommand() }] }
      : { hooks: [{ type: "command", command: installedCommand(), ...(e === "PermissionRequest" ? { timeout: 600 } : {}) }] },
  ]]));
  write({ hooks });
  const chk = run(["--check"]);
  assert.equal(chk.status, 1);
  assert.match(chk.stdout, /outdated/);
  assert.equal(run(["--install"]).status, 0);
  assert.equal(read().hooks.Notification[0].matcher, NOTIFY_MATCHER);
  assert.equal(run(["--check"]).status, 0);
});

test("background sessions (CLAUDE_JOB_DIR and agent_needs_input/agent_completed) touch .bg-dirty without writing labels or notes", () => {
  const dirtyPath = path.join(home, ".local/state/relevo/elsewhere/.bg-dirty");
  const elsewhereDir = path.join(home, ".local/state/relevo/elsewhere");
  const jobDir = path.join(home, ".claude/jobs/548a2836");
  fs.mkdirSync(jobDir, { recursive: true });
  fs.writeFileSync(path.join(jobDir, "state.json"), JSON.stringify({ sessionId: "548a2836-9d40-415b-9556-8b9529e025ac" }));

  // Matching CLAUDE_JOB_DIR + inherited HC_TERMINAL_ID: only touches .bg-dirty, never labels parent terminal or creates note.
  assert.deepEqual(
    hook({ hook_event_name: "Stop", session_id: "548a2836-9d40-415b-9556-8b9529e025ac", cwd: home }, { CLAUDE_JOB_DIR: jobDir }),
    [],
  );
  assert.equal(fs.existsSync(dirtyPath), true);
  assert.deepEqual(fs.readdirSync(elsewhereDir).filter((f) => f.endsWith(".json")), []);

  // Mismatched CLAUDE_JOB_DIR (inherited by a normal terminal) does NOT suppress normal Herdr labeling.
  fs.rmSync(dirtyPath, { force: true });
  const normal = labels(hook({ hook_event_name: "SessionStart", session_id: "other-session-id", cwd: home }, { CLAUDE_JOB_DIR: jobDir }));
  assert.equal(normal["agent.account"], "personal");
  assert.equal(fs.existsSync(dirtyPath), false);

  // agent_needs_input / agent_completed touch .bg-dirty inside Herdr AND outside with non-cli entrypoint, never writing $id.json.
  for (const notification_type of ["agent_needs_input", "agent_completed"]) {
    fs.rmSync(log, { force: true });
    fs.rmSync(dirtyPath, { force: true });
    assert.deepEqual(hook({ hook_event_name: "Notification", notification_type, session_id: "s-bg" }), []);
    assert.equal(fs.existsSync(dirtyPath), true, `${notification_type} inside Herdr`);

    fs.rmSync(dirtyPath, { force: true });
    const r = spawnSync("bash", [script], {
      env: env({ CLAUDE_CODE_ENTRYPOINT: "claude-agents-view" }),
      input: JSON.stringify({ hook_event_name: "Notification", notification_type, session_id: "s-bg" }),
      encoding: "utf8",
    });
    assert.equal(r.status, 0);
    assert.equal(fs.existsSync(dirtyPath), true, `${notification_type} outside Herdr non-cli entrypoint`);
    assert.deepEqual(fs.readdirSync(elsewhereDir).filter((f) => f.endsWith(".json")), []);
  }
});

test("an inherited CLAUDE_JOB_DIR without a readable job session still labels the Herdr terminal", () => {
  const dirtyPath = path.join(home, ".local/state/relevo/elsewhere/.bg-dirty");
  const noSid = path.join(home, ".claude/jobs/nosid");
  fs.mkdirSync(noSid, { recursive: true });
  fs.writeFileSync(path.join(noSid, "state.json"), "{}");
  for (const dir of [path.join(home, "missing-job"), noSid]) {
    const got = labels(hook({ hook_event_name: "SessionStart", session_id: "s-1", cwd: home }, { CLAUDE_JOB_DIR: dir }));
    assert.equal(got["agent.account"], "personal", dir);
  }
  assert.equal(fs.existsSync(dirtyPath), false);
});

test("StopFailure classifies limit messages, resolves model from JSON/transcript/ps/env, detects resume conflict and validates POSIX model names", () => {
  const resetLog = () => fs.rmSync(log, { force: true });

  // Limit message classification + named family overrides .model.
  for (const [msg, expectedKind, expectedModel] of [
    ["You've reached your Fable weekly limit. Resets Tue.", "model", "fable"],
    ["Weekly Fable cap reached", "model", "fable"],
    ["You hit your Opus usage limit", "model", "opus"],
    ["Request rejected (429): temporary capacity", "throttle", "claude-fable-1-0"],
    ["We are temporarily limiting requests", "throttle", "claude-fable-1-0"],
    ["You've reached your session limit", "session", "claude-fable-1-0"],
    ["You've reached your weekly limit", "weekly", "claude-fable-1-0"],
    ["Rate limit exceeded", "unknown", "claude-fable-1-0"],
  ]) {
    resetLog();
    const got = labels(hook({ hook_event_name: "StopFailure", error: "rate_limit", model: "claude-fable-1-0", last_assistant_message: msg }));
    assert.equal(got["agent.limit"], expectedKind, msg);
    assert.equal(got["agent.model"], expectedModel, msg);
    assert.equal(got["agent.turn-at"], "", msg);
  }

  // POSIX bracket validation accepts fable, claude-fable-5-1, claude-opus-4-6[1m] and rejects <synthetic> / unsafe chars.
  for (const valid of ["fable", "claude-fable-5-1", "claude-opus-4-6[1m]"]) {
    resetLog();
    assert.equal(labels(hook({ hook_event_name: "StopFailure", error: "rate_limit", model: valid }))["agent.model"], valid);
  }
  for (const bad of ["<synthetic>", "bad model", "../evil"]) {
    resetLog();
    assert.equal(labels(hook({ hook_event_name: "StopFailure", error: "rate_limit", model: bad }))["agent.model"], undefined, bad);
  }

  // Transcript tail skips <synthetic> and picks last real assistant model.
  const transcript = path.join(home, "session.jsonl");
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: "assistant", message: { model: "claude-fable-5-1" } }),
    JSON.stringify({ type: "assistant", message: { model: "<synthetic>" } }),
  ].join("\n") + "\n");
  resetLog();
  assert.equal(labels(hook({ hook_event_name: "StopFailure", error: "rate_limit", transcript_path: transcript }))["agent.model"], "claude-fable-5-1");

  // Ancestor ps walk finds claude --model when transcript is absent; ANTHROPIC_MODEL works as fallback.
  resetLog();
  assert.equal(labels(hook({ hook_event_name: "StopFailure", error: "rate_limit" }, { ANTHROPIC_MODEL: "claude-fable-1-0" }))["agent.model"], "claude-fable-1-0");

  fs.writeFileSync(path.join(home, "bin/ps"), "#!/bin/sh\necho '1 /usr/local/bin/claude --model opus'\n", { mode: 0o755 });
  resetLog();
  assert.equal(labels(hook({ hook_event_name: "StopFailure", error: "rate_limit" }))["agent.model"], "opus");

  // Resume conflict: transcript says fable, parent claude process says --model opus -> agent.model=ambiguous on StopFailure.
  resetLog();
  assert.equal(labels(hook({ hook_event_name: "StopFailure", error: "rate_limit", transcript_path: transcript }))["agent.model"], "ambiguous");
  // SessionStart also emits agent.model=ambiguous on conflict (so a reused terminal cannot leak a prior model), without agent.turn-at.
  resetLog();
  const ss = labels(hook({ hook_event_name: "SessionStart", transcript_path: transcript }));
  assert.equal(ss["agent.model"], "ambiguous");
  assert.equal(ss["agent.turn-at"], undefined);
});

test("transcript_model handles real JSONL layout past byte 500, rejects symlinks; parent_claude_model does not glob; Stop emits ambiguous; classify_limit_msg covers 429/throttle and Fable phrasings", () => {
  const resetLog = () => fs.rmSync(log, { force: true });

  // 1) Real Claude JSONL layout: message.content precedes "type":"assistant" past byte 500.
  const realLayout = path.join(home, "real-layout.jsonl");
  fs.writeFileSync(realLayout, JSON.stringify({
    message: {
      model: "claude-fable-5-1",
      id: "msg_1",
      content: [{ type: "text", text: "A".repeat(600) }],
      usage: { input_tokens: 10 },
    },
    type: "assistant",
  }) + "\n");
  resetLog();
  assert.equal(labels(hook({ hook_event_name: "StopFailure", error: "rate_limit", transcript_path: realLayout }))["agent.model"], "claude-fable-5-1");

  // Symlinked transcript is ignored.
  const linkPath = path.join(home, "link.jsonl");
  fs.symlinkSync(realLayout, linkPath);
  resetLog();
  assert.equal(labels(hook({ hook_event_name: "StopFailure", error: "rate_limit", transcript_path: linkPath }))["agent.model"], undefined);

  // 2) parent_claude_model must not pathname-expand [1m] against files in CWD.
  const globDir = path.join(home, "glob-cwd");
  fs.mkdirSync(globDir);
  fs.writeFileSync(path.join(globDir, "claude-fable-5-1m"), "");
  fs.writeFileSync(path.join(home, "bin/ps"), "#!/bin/sh\necho '1 /usr/local/bin/claude --model claude-fable-5-1[1m]'\n", { mode: 0o755 });
  resetLog();
  const globRun = spawnSync("bash", [script], {
    cwd: globDir,
    env: env({ HC_TERMINAL_ID: "t1" }),
    input: JSON.stringify({ hook_event_name: "StopFailure", error: "rate_limit" }),
    encoding: "utf8",
  });
  assert.equal(globRun.status, 0);
  const globLabels = labels(fs.readFileSync(log, "utf8").trim().split("\n"));
  assert.equal(globLabels["agent.model"], "claude-fable-5-1[1m]");

  // 3) Stop emits agent.model=ambiguous on transcript vs --model conflict instead of leaving a stale model label.
  const opusTranscript = path.join(home, "opus-after-switch.jsonl");
  fs.writeFileSync(opusTranscript, JSON.stringify({ message: { model: "claude-opus-4-6" }, type: "assistant" }) + "\n");
  fs.writeFileSync(path.join(home, "bin/ps"), "#!/bin/sh\necho '1 /usr/local/bin/claude --model fable'\n", { mode: 0o755 });
  resetLog();
  assert.equal(labels(hook({ hook_event_name: "Stop", transcript_path: opusTranscript }))["agent.model"], "ambiguous");

  // 4) classify_limit_msg handles generic 429/throttle and additional Fable weekly phrasings.
  fs.writeFileSync(path.join(home, "bin/ps"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  for (const msg of [
    "Rate limit exceeded (429)",
    "429 Too Many Requests",
    "Exceeded tokens per minute limit",
    "Exceeded requests per minute",
    "Anthropic API is overloaded",
  ]) {
    resetLog();
    assert.equal(labels(hook({ hook_event_name: "StopFailure", error: "rate_limit", model: "fable", last_assistant_message: msg }))["agent.limit"], "throttle", msg);
  }
  for (const msg of [
    "You've hit the weekly limit for Claude Fable",
    "You've reached Fable's weekly limit",
    "You've reached Fable’s weekly limit",
    "API Error: 429 You've hit your Fable weekly limit",
  ]) {
    resetLog();
    const got = labels(hook({ hook_event_name: "StopFailure", error: "rate_limit", model: "opus", last_assistant_message: msg }));
    assert.equal(got["agent.limit"], "model", msg);
    assert.equal(got["agent.model"], "fable", msg);
  }
  resetLog();
  assert.equal(labels(hook({ hook_event_name: "StopFailure", error: "rate_limit", model: "fable", last_assistant_message: "API Error: 429 You've reached your session limit" }))["agent.limit"], "session");
  resetLog();
  assert.equal(labels(hook({ hook_event_name: "StopFailure", error: "rate_limit", model: "fable", last_assistant_message: "API Error: 429 You've reached your weekly limit" }))["agent.limit"], "weekly");
});
