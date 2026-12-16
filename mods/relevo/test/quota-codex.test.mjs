// Codex's quota through real shells: a fake codex, a temp home, never this machine's.
import "./fake/register.mjs";
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn, spawnSync } from "node:child_process";
import { URL, fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { fake, resetFake } from "./fake/herdr.mjs";

const { CLI_FOUND } = await import("../accounts.js");
const { collectQuotas, resetQuotaCaches } = await import("../quota.js");
const HELPER = fileURLToPath(new URL("../runtime/codex-quota.mjs", import.meta.url));
const noZsh = spawnSync("zsh", ["-fc", "true"]).status !== 0 && "needs zsh";

const CODEX = `#!/usr/bin/env node
const fs = require("fs"), home = process.env.HOME;
const mode = fs.readFileSync(home + "/mode", "utf8");
fs.appendFileSync(home + "/seen", JSON.stringify({ cwd: process.cwd(), codexHome: process.env.CODEX_HOME ?? null, args: process.argv.slice(2) }) + "\\n");
if (mode === "unsupported") { console.error("error: unrecognized subcommand 'app-server'"); process.exit(2); }
const reply = (msg) => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  for (let i; (i = buf.indexOf("\\n")) >= 0; ) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (msg.id === 1) reply({ id: 1, result: {} });
    if (msg.id === 2 && mode === "refused") reply({ id: 2, error: { code: -32603, message: "ana@example.com: bad token sk-secret-1" } });
    else if (msg.id === 2) reply({ id: 2, result: { rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1799000000 } } } });
  }
});
process.stdin.on("end", () => { fs.writeFileSync(home + "/ended", "by itself"); process.exit(0); });
`;

const origFetch = globalThis.fetch;
let dir, fetched;
const put = (name, text, mode = 0o644) => {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), text, { mode });
};
const seen = () => fs.readFileSync(path.join(dir, "seen"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
// The shell files set PATH last, so a codex installed on this machine is never found.
const shell = (extra = "") => put(".zshrc", `PATH="$HOME/bin:/usr/bin:/bin"\nrehash\n${extra}\n`);

beforeEach(() => {
  resetFake();
  resetQuotaCaches();
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-codex-")));
  put("bin/codex", CODEX, 0o755);
  fs.symlinkSync(process.execPath, path.join(dir, "bin/node"));
  put("mode", "ok");
  put(".codex/auth.json", JSON.stringify({ tokens: { access_token: "default-login" } }));
  put("worktree/.env", "CODEX_HOME=/elsewhere\n");
  shell();
  fake.home = dir;
  fake.stored[CLI_FOUND] = { codex: true };
  fake.reads.paths = [];
  fake.read = (file) => {
    fake.reads.paths.push(file);
    return file.startsWith(`${dir}/`) && fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  };
  // The app runs commands from a worktree here, the worst folder it could be in.
  fake.exec = (cmd, args, { timeout } = {}) => {
    if (cmd !== "/usr/bin/env" && cmd !== "node") return { code: 1 };
    if (cmd === "node") args = [HELPER, ...args.slice(1)];
    return new Promise((resolve) => {
      execFile(cmd === "node" ? process.execPath : cmd, args, {
        cwd: path.join(dir, "worktree"), timeout, env: { HOME: dir, ZDOTDIR: dir, PATH: `${dir}/bin:/usr/bin:/bin`, TERM: "dumb" },
      }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr }));
    });
  };
  fetched = [];
  globalThis.fetch = async (url) => {
    fetched.push(url);
    return { ok: true, json: async () => ({ rate_limit: { primary_window: { used_percent: 77, limit_window_seconds: 18000, reset_at: 1799000000 } } }) };
  };
});
afterEach(() => {
  globalThis.fetch = origFetch;
  fs.rmSync(dir, { recursive: true, force: true });
});

const read = async (mode = "direct") => {
  resetQuotaCaches();
  return (await collectQuotas({ QUOTA_POLLING: mode })).codex;
};
const readLogin = () => fake.reads.paths.some((file) => file.endsWith("auth.json"));

test("direct mode reads ~/.codex/auth.json for a plain codex with no CODEX_HOME", { skip: noZsh }, async () => {
  put("mode", "unsupported");
  assert.equal((await read()).rate_limits?.five_hour.used_percentage, 77);
  shell("export CODEX_HOME=$HOME/.codex");
  assert.equal((await read()).rate_limits?.five_hour.used_percentage, 77);
});

for (const [name, setUp] of Object.entries({
  "a function": () => shell("codex() { CODEX_HOME=$HOME/.codex-work command codex \"$@\"; }"),
  "an alias": () => shell("alias codex='CODEX_HOME=$HOME/.codex-work codex'"),
  "a global alias": () => shell("alias -g codex='codex --profile work'"),
  "a hashed path": () => shell("hash codex=$HOME/bin/codex"),
  "an exported CODEX_HOME": () => shell("export CODEX_HOME=$HOME/.codex-work"),
  "another HOME": () => { put("other/mode", "unsupported"); shell("export HOME=$HOME/other"); },
  "a shell wrapper": () => {
    fs.renameSync(path.join(dir, "bin/codex"), path.join(dir, "codex.js"));
    put("bin/codex", '#!/bin/sh\nCODEX_HOME="$HOME/.codex-work" exec node "$HOME/codex.js" "$@"\n', 0o755);
  },
  "a version manager's shim": () => {
    fs.renameSync(path.join(dir, "bin/codex"), path.join(dir, "shim"));
    fs.symlinkSync(path.join(dir, "shim"), path.join(dir, "bin/codex"));
  },
  "no codex on PATH": () => fs.rmSync(path.join(dir, "bin/codex")),
  "shell files that stop early": () => shell("exit 0"),
})) {
  test(`direct mode never reads auth.json when codex is ${name}`, { skip: noZsh }, async () => {
    put("mode", "unsupported");
    setUp();
    const out = await read();
    assert.equal(out.rate_limits, undefined);
    assert.match(out.error, /; the launcher may use another account$/);
    assert.equal(readLogin(), false);
    assert.deepEqual(fetched, []);
  });
}

test("a codex function's own account is the one app-server reads", { skip: noZsh }, async () => {
  shell("codex() { CODEX_HOME=$HOME/.codex-work command codex \"$@\"; }");
  assert.equal((await read()).rate_limits.five_hour.used_percentage, 12);
  assert.equal(seen()[0].codexHome, path.join(dir, ".codex-work"));
});

test("passive mode never asks for the login, whatever app-server answers", { skip: noZsh }, async () => {
  for (const mode of ["ok", "unsupported", "refused"]) {
    put("mode", mode);
    await read("passive");
  }
  fs.rmSync(path.join(dir, "bin/codex"));
  assert.ok((await read("passive")).error);
  assert.equal(readLogin(), false);
  assert.deepEqual(fetched, []);
  assert.equal(fake.execs.filter((line) => line.startsWith("/usr/bin/env")).length, 0);
});

test("codex runs in /, not in the app's folder or where the shell files go", { skip: noZsh }, async () => {
  await read();
  shell("cd $HOME/worktree\nchpwd() { touch $HOME/hooked; }");
  await read();
  assert.deepEqual(seen().map((s) => s.cwd), ["/", "/"]);
  assert.equal(fs.existsSync(path.join(dir, "hooked")), false);
});

test("a server's or a shell's own words never reach the error", { skip: noZsh }, async () => {
  put("mode", "refused");
  assert.equal((await read()).error, "codex app-server error -32603");
  shell("codex() { echo 'sk-secret-1 of ana@example.com' >&2; return 3; }");
  assert.equal((await read("passive")).error, "codex app-server exited 3");
});

test("a login or an answer that can't be read isn't quoted in the error", { skip: noZsh }, async () => {
  put("mode", "unsupported");
  put(".codex/auth.json", "sk-secret-1");
  assert.equal((await read()).error, "unreadable login");
  put(".codex/auth.json", JSON.stringify({ tokens: { access_token: "sk-secret-1" } }));
  globalThis.fetch = async () => { throw new TypeError('"Bearer sk-secret-1" is an invalid header value'); };
  assert.equal((await read()).error, "usage endpoint unreachable");
  globalThis.fetch = async () => ({ ok: true, json: async () => JSON.parse("ana@example.com") });
  assert.equal((await read()).error, "unreadable usage answer");
});

test("the server ends by itself after it answers", { skip: noZsh }, async () => {
  assert.equal((await read()).rate_limits.five_hour.used_percentage, 12);
  assert.equal(fs.readFileSync(path.join(dir, "ended"), "utf8"), "by itself");
});

const alive = (pid) => { try { return process.kill(pid, 0); } catch { return false; } };
const gone = async (pid) => {
  for (let i = 0; i < 100 && alive(pid); i++) await sleep(20);
  return !alive(pid);
};

test("a timeout ends the server and what it started, and nothing else", async () => {
  // Both ignore the polite stop, and the child keeps none of the server's pipes.
  const stuck = 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);';
  put("stuck.js", `${stuck} const c = require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(stuck)}], { stdio: "ignore" });
    require("fs").writeFileSync(${JSON.stringify(path.join(dir, "pids"))}, process.pid + " " + c.pid);`);
  const other = spawn(process.execPath, ["-e", stuck], { stdio: "ignore", detached: true });
  try {
    const code = await new Promise((resolve) => {
      execFile(process.execPath, [HELPER, "1500", process.execPath, path.join(dir, "stuck.js")], { timeout: 20000 }, (err) => resolve(err?.code));
    });
    assert.equal(code, 124);
    const pids = fs.readFileSync(path.join(dir, "pids"), "utf8").split(" ").map(Number);
    assert.equal(pids.length, 2);
    for (const pid of pids) assert.equal(await gone(pid), true);
    assert.equal(alive(other.pid), true);
  } finally {
    other.kill("SIGKILL");
  }
});
