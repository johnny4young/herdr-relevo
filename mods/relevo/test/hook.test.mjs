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
const EVENTS = ["SessionStart", "Stop", "SessionEnd", "PermissionRequest"];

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
  assert.deepEqual(labels(got), {
    "agent.wait": "watch", "agent.bg": "⧗ 2 shells · 1 agent · 1 task", "agent.account": "work",
    "agent.jira": "ABC-12", "agent.transcript": "/t.jsonl",
  });
});

test("wakeups alone, the default account and a branch without a ticket", () => {
  const cwd = repo("feat/trim-ABC-12x");
  assert.deepEqual(labels(hook({ hook_event_name: "Stop", cwd, session_crons: [{}, {}] })), {
    "agent.wait": "timer", "agent.bg": "⏰ 2 wakeups", "agent.account": "personal", "agent.jira": "", "agent.transcript": "",
  });
});

test("an account folder that isn't in config.js leaves the account empty", () => {
  assert.equal(labels(hook({ hook_event_name: "SessionStart" }, { CLAUDE_CONFIG_DIR: `${home}/.other` }))["agent.account"], "");
});

test("session end clears every label", () => {
  const got = labels(hook({ hook_event_name: "SessionEnd", transcript_path: "/t.jsonl", background_tasks: [{}] }));
  assert.deepEqual(Object.keys(got), ["agent.wait", "agent.bg", "agent.account", "agent.jira", "agent.transcript"]);
  assert.deepEqual(new Set(Object.values(got)), new Set([""]));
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
  assert.equal(backups().length, 1);
  assert.equal(run(["--check"]).status, 0);
  run(["--install"]);
  assert.equal(fs.readFileSync(settingsPath, "utf8"), first);
  assert.equal(backups().length, 1);
});

test("PermissionRequest without timeout 600 is detected as outdated and migrated cleanly", () => {
  const entry = (extra = {}) => ({ hooks: [{ type: "command", command: installedCommand(), ...extra }] });
  write({ hooks: {
    SessionStart: [entry()],
    Stop: [entry()],
    SessionEnd: [entry()],
    PermissionRequest: [entry()],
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
  } });
  const shortTimeout = run(["--check"]);
  assert.equal(shortTimeout.status, 1);
  assert.match(shortTimeout.stdout, /personal \(\.claude\): outdated/);
  assert.equal(run(["--install"]).status, 0);
  assert.equal(run(["--check"]).status, 0);
  assert.equal(read().hooks.PermissionRequest[0].hooks[0].timeout, 600);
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
