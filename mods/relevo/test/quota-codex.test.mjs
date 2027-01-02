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

const { CLI_FOUND, CODEX: ACCOUNT } = await import("../accounts.js");
const { collectQuotas, codexHomeScript, resetQuotaCaches } = await import("../quota.js");
const HELPER = fileURLToPath(new URL("../runtime/codex-quota.mjs", import.meta.url));
const noZsh = spawnSync("zsh", ["-fc", "true"]).status !== 0 && "needs zsh";
const noBash = spawnSync("bash", ["-c", "true"]).status !== 0 && "needs bash";
const noDash = spawnSync("dash", ["-c", "true"]).status !== 0 && "needs dash";
const ENTRY = "lib/node_modules/@openai/codex/bin/codex.js";

const CODEX = `#!/usr/bin/env node
const fs = require("fs"), home = process.env.HOME;
const mode = fs.readFileSync(home + "/mode", "utf8");
fs.appendFileSync(home + "/seen", JSON.stringify({ cwd: process.cwd(), codexHome: process.env.CODEX_HOME ?? null, args: process.argv.slice(2) }) + "\\n");
fs.writeFileSync(home + "/pid", String(process.pid));
if (/^-p|^--profile/m.test(process.argv.slice(2).join("\\n"))) { console.error("Error: --profile only applies to runtime commands"); process.exit(1); }
if (mode === "unsupported") { console.error("error: unrecognized subcommand 'app-server'"); process.exit(2); }
if (mode === "deaf" || mode === "stubborn") setInterval(() => {}, 1000);
if (mode === "stubborn") process.on("SIGTERM", () => {});
if (mode === "refreshing") setTimeout(() => { fs.writeFileSync(home + "/saved", "new login"); process.exit(0); }, 2500);
const reply = (msg) => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  for (let i; (i = buf.indexOf("\\n")) >= 0; ) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (mode === "refreshing") continue;
    if (msg.id === 1) reply({ id: 1, result: {} });
    if (msg.id === 2 && mode === "refused") reply({ id: 2, error: { code: -32603, message: "ana@example.com: bad token sk-secret-1" } });
    else if (msg.id === 2) reply({ id: 2, result: { rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1799000000 } } } });
  }
});
process.stdin.on("end", () => { if (mode !== "ok") return; fs.writeFileSync(home + "/ended", "by itself"); process.exit(0); });
`;

const origFetch = globalThis.fetch;
let dir, fetched, wait;
const put = (name, text, mode = 0o644) => {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), text, { mode });
};
// As npm installs it: a link to the package's entry point.
const install = () => {
  fs.rmSync(path.join(dir, "bin/codex"), { force: true });
  put(ENTRY, CODEX, 0o755);
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  fs.symlinkSync(path.join(dir, ENTRY), path.join(dir, "bin/codex"));
};
const replace = (text) => {
  fs.rmSync(path.join(dir, "bin/codex"));
  put("bin/codex", text, 0o755);
};
const pidIn = async (name) => {
  for (let i = 0; i < 1000 && !(fs.existsSync(path.join(dir, name)) && fs.statSync(path.join(dir, name)).size); i++) await sleep(20);
  return Number(fs.readFileSync(path.join(dir, name), "utf8"));
};
const seen = () => fs.readFileSync(path.join(dir, "seen"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
// The shell files set PATH last, so a codex installed on this machine is never found.
const shell = (extra = "") => put(".zshrc", `PATH="$HOME/bin:/usr/bin:/bin"\nrehash\n${extra}\n`);

beforeEach(() => {
  resetFake();
  resetQuotaCaches();
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-codex-")));
  install();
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
  wait = null;
  // The app runs commands from a worktree here, the worst folder it could be in.
  fake.exec = (cmd, args, { timeout } = {}) => {
    if (cmd !== "/usr/bin/env" && cmd !== "node") return { code: 1 };
    if (cmd === "node") args = [HELPER, ...(wait ?? args.slice(1, 3)), ...args.slice(3)];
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
  "a shell wrapper": () => replace(`#!/bin/sh\nCODEX_HOME="$HOME/.codex-work" exec node "$HOME/${ENTRY}" "$@"\n`),
  "a wrapper with no #! line": () => replace(`export CODEX_HOME="$HOME/.codex-work"\nexec node "$HOME/${ENTRY}" "$@"\n`),
  "a Node wrapper": () => replace(`#!/usr/bin/env node\nprocess.env.CODEX_HOME = process.env.HOME + "/.codex-work";\nrequire(process.env.HOME + "/${ENTRY}");\n`),
  "a binary OpenAI didn't sign": () => { shell("codex() { echo 'unknown command' >&2; return 2; }; [[ $ZSH_EXECUTION_STRING == *whence* ]] && unfunction codex"); replace(fs.readFileSync("/bin/ls")); },
  "a version manager's shim": () => {
    fs.renameSync(path.join(dir, ENTRY), path.join(dir, "shim"));
    fs.rmSync(path.join(dir, "bin/codex"));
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

test("a launcher with a profile still has its own login's quota read", { skip: noZsh }, async (t) => {
  const launcher = ACCOUNT.launcher;
  t.after(() => { ACCOUNT.launcher = launcher; });
  ACCOUNT.launcher = "CODEX_HOME=$HOME/.codex-work codex -p work";
  assert.equal((await read("passive")).rate_limits?.five_hour.used_percentage, 12);
  assert.deepEqual(seen().map((s) => [s.codexHome, s.args]), [[`${dir}/.codex-work`, ["app-server"]]]);
});

test("an answer that only allows usage still asks the endpoint in direct mode, and says it has no limits", { skip: noZsh }, async () => {
  const clear = JSON.stringify({ id: 2, result: { ordinaryUsageAllowed: true, rateLimits: { primary: null, secondary: null } } });
  put(ENTRY, `#!/usr/bin/env node
process.stdin.on("data", (d) => { if (String(d).includes("rateLimits")) console.log(${JSON.stringify(clear)}); else console.log('{"id":1,"result":{}}'); });
process.stdin.on("end", () => process.exit(0));
`, 0o755);
  const passive = await read("passive");
  assert.deepEqual([passive.error, passive.rate_limits.five_hour], ["no rate limits", undefined]);
  resetQuotaCaches();
  const direct = await read();
  assert.deepEqual([direct.error, direct.rate_limits.five_hour?.used_percentage], [undefined, 77]);
  resetQuotaCaches();
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ rate_limit: { allowed: true } }) });
  assert.equal((await read()).error, "no rate limits");
  // It still lifts the block that was kept.
  const { mergeApiQuotas } = await import("../accounts.js");
  const kept = { codex: { updated: 1, rate_limits: { blocked: { reason: "x", denied: { ordinary: "x" } } } } };
  assert.equal(mergeApiQuotas(kept, { codex: passive }).codex.rate_limits.blocked, undefined);
});

test("direct mode reads auth.json for a binary codesign says OpenAI signed", { skip: noZsh }, async () => {
  put("mode", "unsupported");
  fs.renameSync(path.join(dir, ENTRY), path.join(dir, "signed-codex"));
  fs.rmSync(path.join(dir, "bin/codex"));
  fs.symlinkSync(path.join(dir, "signed-codex"), path.join(dir, "bin/codex"));
  put("bin/codesign", `#!/bin/sh\ncase "$*" in "-v -R=identifier "*'"2DC432GLL2"'" $HOME/signed-codex") exit 0;; esac\nexit 1\n`, 0o755);
  assert.equal((await read()).rate_limits?.five_hour.used_percentage, 77);
});

for (const [name, line] of Object.entries({
  "a cursor escape": "echo -ne '\\e[5 q'",
  "a title escape": "print -Pn '\\e]0;%~\\a'",
  "a word": "print -n hello",
  "a launcher's own text": "codex() { print -n 'one moment'; command codex \"$@\"; }",
})) {
  test(`${name} with no line end hides neither the answer nor the login's folder`, { skip: noZsh }, async () => {
    wait = ["10000", "100"];
    shell(line);
    assert.equal((await read("passive")).rate_limits?.five_hour.used_percentage, 12);
    if (line.startsWith("codex()")) return;
    put("mode", "unsupported");
    assert.equal((await read()).rate_limits?.five_hour.used_percentage, 77);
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

const alive = (pid) => { try { return process.kill(pid, 0); } catch { return false; } };
const gone = async (pid) => {
  for (let i = 0; i < 1000 && alive(pid); i++) await sleep(20);
  return !alive(pid);
};

const stop = (...pids) => { for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL"); };
const JOB = "sleep 60 >/dev/null 2>&1 </dev/null & print $! > $HOME/job";

test("the server ends by itself after it answers, and the shell files' own jobs go on", { skip: noZsh }, async () => {
  shell(JOB);
  assert.equal((await read()).rate_limits.five_hour.used_percentage, 12);
  const job = await pidIn("job");
  try {
    assert.equal(await gone(await pidIn("pid")), true);
    assert.equal(fs.readFileSync(path.join(dir, "ended"), "utf8"), "by itself");
    await sleep(300);
    assert.equal(alive(job), true);
  } finally {
    stop(job);
  }
});

for (const mode of ["deaf", "stubborn"]) {
  test(`a ${mode} server is stopped after the grace period, without the shell files' jobs`, { skip: noZsh }, async () => {
    wait = ["10000", "2000"];
    put("mode", mode);
    shell(JOB);
    assert.equal((await read()).rate_limits.five_hour.used_percentage, 12);
    const job = await pidIn("job"), server = await pidIn("pid");
    try {
      assert.equal(alive(server), true, "the answer doesn't wait for the server");
      await sleep(400);
      assert.equal(alive(server), true);
      assert.equal(await gone(server), true);
      await sleep(500);
      assert.equal(alive(job), true);
    } finally {
      stop(job, server);
    }
  });
}

test("a job that keeps the shell's output open doesn't hold a failed read", { skip: noZsh }, async () => {
  put("mode", "unsupported");
  shell("sleep 60 & print $! > $HOME/job");
  const start = Date.now();
  try {
    assert.match((await read("passive")).error, /unsupported/);
    assert.ok(Date.now() - start < 15000);
  } finally {
    stop(await pidIn("job"));
  }
});

test("a timeout answers at once and lets a login refresh finish", { skip: noZsh }, async () => {
  wait = ["1000", "10000"];
  put("mode", "refreshing");
  const out = await read("passive");
  assert.equal(out.error, "codex app-server timed out");
  assert.equal(fs.existsSync(path.join(dir, "saved")), false);
  assert.equal(await gone(await pidIn("pid")), true);
  assert.equal(fs.readFileSync(path.join(dir, "saved"), "utf8"), "new login");
});

test("a reload of the mods starts no new read while the last one can still be ending", { skip: noZsh }, async () => {
  const reads = () => fake.execs.filter((line) => line.includes("codex-quota.mjs")).length;
  await read("passive");
  const again = await import("../quota.js?reloaded");
  assert.equal((await again.collectQuotas({ QUOTA_POLLING: "passive" })).codex.rate_limits.five_hour.used_percentage, 12);
  assert.equal(reads(), 1);
});

for (const signal of ["SIGTERM", "SIGHUP", "SIGKILL"]) {
  test(`a helper stopped by ${signal} still ends its server, after the grace period`, async () => {
    put("mode", "refreshing");
    const env = { HOME: dir, PATH: "/usr/bin:/bin" };
    const start = (grace) => spawn(process.execPath, [HELPER, "20000", grace, process.execPath, path.join(dir, ENTRY)], { stdio: "ignore", env });
    const helper = start("10000"), refreshing = await pidIn("pid");
    helper.kill(signal);
    assert.equal(await gone(refreshing), true);
    assert.equal(fs.existsSync(path.join(dir, "saved")), true);

    fs.rmSync(path.join(dir, "pid"));
    put("mode", "stubborn");
    const other = start("300"), stubborn = await pidIn("pid");
    try {
      other.kill(signal);
      assert.equal(await gone(stubborn), true);
    } finally {
      stop(stubborn);
    }
  });
}

test("a timeout ends the server and what it started, and nothing else", async () => {
  // Both ignore the polite stop, and the child keeps none of the server's pipes.
  const stuck = 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);';
  put("stuck.js", `${stuck} const c = require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(stuck)}], { stdio: "ignore" });
    require("fs").writeFileSync(${JSON.stringify(path.join(dir, "pids"))}, process.pid + " " + c.pid);`);
  const other = spawn(process.execPath, ["-e", stuck], { stdio: "ignore", detached: true });
  try {
    const code = await new Promise((resolve) => {
      execFile(process.execPath, [HELPER, "1500", "200", process.execPath, path.join(dir, "stuck.js")], { timeout: 20000 }, (err) => resolve(err?.code));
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

test("codex app-server retries once without params on older Codex CLI and parses blocked responses", { skip: noZsh }, async () => {
  put("mode", "old-codex");
  replace(`#!/usr/bin/env node
const fs = require("fs"), home = process.env.HOME;
const reply = (msg) => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  for (let i; (i = buf.indexOf("\\n")) >= 0; ) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (msg.id === 1) reply({ id: 1, result: {} });
    else if (msg.id === 2) {
      fs.writeFileSync(home + "/req2", JSON.stringify(msg));
      reply({ id: 2, error: { code: -32600, message: "Invalid request: invalid type: map, expected unit" } });
    } else if (msg.id === 3) {
      fs.writeFileSync(home + "/req3", JSON.stringify(msg));
      reply({ id: 3, result: { ordinaryUsageAllowed: false, rateLimits: { primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 1799000000 }, rateLimitReachedType: "workspace_owner_credits_depleted" } } });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`);
  const out = await read("passive");
  assert.equal(out.rate_limits.five_hour.used_percentage, 20);
  assert.deepEqual(out.rate_limits.blocked, { reason: "workspace out of credits", denied: { ordinary: "workspace out of credits" } });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "req2"), "utf8")).params, { excludeResetCreditDetails: true });
  assert.equal("params" in JSON.parse(fs.readFileSync(path.join(dir, "req3"), "utf8")), false);
});

const linesOf = (stdout) => String(stdout ?? "").replace(/\r/g, "").split("\n");
const hasHomeMark = (stdout) => linesOf(stdout).some((line) => line.startsWith("relevo-codex-home="));

test("codexHomeScript({ allowCodesign: false }) passes valid stock npm codex under bash -ilc", { skip: noBash }, () => {
  const script = codexHomeScript({ allowCodesign: false });
  const runBash = (profile, bashrc = null) => {
    put(".bash_profile", `PATH="$HOME/bin:/usr/bin:/bin"\n${bashrc !== null ? '[ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc"\n' : ""}${profile}\n`);
    if (bashrc !== null) put(".bashrc", `${bashrc}\n`);
    return spawnSync("bash", ["-ilc", script], {
      cwd: path.join(dir, "worktree"),
      env: { HOME: dir, PATH: `${dir}/bin:/usr/bin:/bin`, TERM: "dumb" },
      encoding: "utf8",
      timeout: 10_000,
    });
  };

  for (const [label, profile, bashrc] of [
    ["default HOME", "", null],
    ["explicit CODEX_HOME=$HOME/.codex", 'export CODEX_HOME="$HOME/.codex"', null],
    ["RC output without trailing newline", "printf 'hello'", null],
    ["set -u in RC", "set -u", null],
    ["auto-hashed stock codex in .bashrc", "", 'codex >/dev/null 2>&1; builtin hash -t codex >/dev/null'],
  ]) {
    install();
    if (label.includes("auto-hashed")) put(ENTRY, "#!/bin/sh\nexit 0\n", 0o755);
    const r = runBash(profile, bashrc);
    assert.equal(linesOf(r.stdout).includes(`relevo-codex-home=${dir}/.codex`), true, `${label}: stdout=${JSON.stringify(r.stdout)} stderr=${JSON.stringify(r.stderr)}`);
  }
});

test("codexHomeScript({ allowCodesign: false }) fails closed for wrappers, overrides, and unsigned binaries under bash -ilc", { skip: noBash }, () => {
  const script = codexHomeScript({ allowCodesign: false });
  const runBash = (profile = "") => {
    put(".bash_profile", `PATH="$HOME/bin:/usr/bin:/bin"\n${profile}\n`);
    return spawnSync("bash", ["-ilc", script], {
      cwd: path.join(dir, "worktree"),
      env: { HOME: dir, PATH: `${dir}/bin:/usr/bin:/bin`, TERM: "dumb" },
      encoding: "utf8",
      timeout: 10_000,
    });
  };

  const cases = {
    "a function": () => runBash('codex() { CODEX_HOME="$HOME/.codex-work" command codex "$@"; }'),
    "an alias": () => runBash("alias codex='CODEX_HOME=$HOME/.codex-work codex'"),
    "hash -p to a wrapper": () => {
      put("wrapper", `#!/bin/sh\nexec node "$HOME/${ENTRY}" "$@"\n`, 0o755);
      return runBash('hash -p "$HOME/wrapper" codex');
    },
    "a shell wrapper": () => {
      replace(`#!/bin/sh\nCODEX_HOME="$HOME/.codex-work" exec node "$HOME/${ENTRY}" "$@"\n`);
      return runBash();
    },
    "a Node wrapper": () => {
      replace(`#!/usr/bin/env node\nprocess.env.CODEX_HOME = process.env.HOME + "/.codex-work";\nrequire(process.env.HOME + "/${ENTRY}");\n`);
      return runBash();
    },
    "a version manager shim": () => {
      fs.renameSync(path.join(dir, ENTRY), path.join(dir, "shim"));
      fs.rmSync(path.join(dir, "bin/codex"));
      fs.symlinkSync(path.join(dir, "shim"), path.join(dir, "bin/codex"));
      return runBash();
    },
    "an unsigned binary with set -- spoofed and fake codesign": () => {
      replace(fs.readFileSync("/bin/ls"));
      put("bin/codesign", '#!/bin/sh\ntouch "$HOME/codesign-called"\nexit 0\n', 0o755);
      return runBash("set -- spoofed");
    },
    "missing codex": () => {
      fs.rmSync(path.join(dir, "bin/codex"));
      return runBash();
    },
    "early exit 0 in RC": () => runBash("exit 0"),
  };

  for (const [label, fn] of Object.entries(cases)) {
    install();
    fs.rmSync(path.join(dir, "codesign-called"), { force: true });
    fs.rmSync(path.join(dir, "bin/codesign"), { force: true });
    const r = fn();
    assert.equal(hasHomeMark(r.stdout), false, `${label}: unexpected mark in ${JSON.stringify(r.stdout)}`);
    assert.equal(fs.existsSync(path.join(dir, "codesign-called")), false, `${label}: codesign must never run`);
  }

  install();
  const nonDefaultHome = runBash('export CODEX_HOME="$HOME/.codex-work"');
  assert.equal(linesOf(nonDefaultHome.stdout).includes(`relevo-codex-home=${dir}/.codex`), false);
  assert.equal(linesOf(nonDefaultHome.stdout).includes(`relevo-codex-home=${dir}/.codex-work`), true);

  install();
  const otherHome = runBash('export HOME="$HOME/other"');
  assert.equal(linesOf(otherHome.stdout).includes(`relevo-codex-home=${dir}/.codex`), false);
  assert.equal(linesOf(otherHome.stdout).includes(`relevo-codex-home=${dir}/other/.codex`), true);
});

for (const [shellName, shellBin, skip] of [
  ["/bin/sh", "/bin/sh", false],
  ["dash", "dash", noDash],
]) {
  test(`codexHomeScript({ allowCodesign: false }) works in POSIX ${shellName} else branch`, { skip }, () => {
    const script = codexHomeScript({ allowCodesign: false });
    const runPosix = (prelude = "") => spawnSync(
      shellBin,
      ["-c", `unset ZSH_VERSION BASH_VERSION; [ -z "\${ZSH_VERSION:-}" ] && [ -z "\${BASH_VERSION:-}" ] && ${prelude}${script}`],
      { cwd: path.join(dir, "worktree"), env: { HOME: dir, PATH: `${dir}/bin:/usr/bin:/bin`, TERM: "dumb" }, encoding: "utf8", timeout: 10_000 },
    );

    install();
    const ok = runPosix();
    assert.equal(linesOf(ok.stdout).includes(`relevo-codex-home=${dir}/.codex`), true, `${shellName} stock npm: ${JSON.stringify(ok.stdout)} ${JSON.stringify(ok.stderr)}`);

    const fn = runPosix('codex() { command codex "$@"; }; ');
    assert.equal(hasHomeMark(fn.stdout), false, `${shellName} function`);

    replace(`#!/bin/sh\nexec node "$HOME/${ENTRY}" "$@"\n`);
    assert.equal(hasHomeMark(runPosix().stdout), false, `${shellName} wrapper`);

    replace(fs.readFileSync("/bin/ls"));
    assert.equal(hasHomeMark(runPosix().stdout), false, `${shellName} unsigned binary`);
  });
}

test("codexHomeScript({ allowCodesign: false }) under zsh PTY handles monitor mode and background jobs without exiting", { skip: noZsh }, (t) => {
  const script = codexHomeScript({ allowCodesign: false });
  const runUnderPty = (cmd) => {
    const args = process.platform === "linux"
      ? ["-q", "-e", "-c", `zsh -ilc '${cmd.replaceAll("'", "'\\''")}'`, "/dev/null"]
      : ["-q", "/dev/null", "zsh", "-ilc", cmd];
    return spawnSync("script", args, {
      cwd: path.join(dir, "worktree"),
      stdio: ["ignore", "pipe", "pipe"],
      env: { HOME: dir, ZDOTDIR: dir, PATH: `${dir}/bin:/usr/bin:/bin`, TERM: "dumb" },
      encoding: "utf8",
      timeout: 10_000,
    });
  };

  // Positive control: verify monitor option is active under the PTY and stock codex prints the mark.
  install();
  shell("[[ -o monitor ]] && print -r -- $'\\nmonitor-on'");
  const ok = runUnderPty(script);
  assert.equal(linesOf(ok.stdout).includes("monitor-on"), true, `monitor option not active: ${JSON.stringify(ok.stdout)}`);
  assert.equal(linesOf(ok.stdout).includes(`relevo-codex-home=${dir}/.codex`), true, `positive control failed: ${JSON.stringify(ok.stdout)}`);

  // With a background job and a codex function, the script must fail closed without printing the mark or stalling.
  shell('sleep 60 >/dev/null 2>&1 </dev/null & print $! > "$HOME/bg-job"\ncodex() { command codex "$@"; }');
  t.after(() => {
    const p = path.join(dir, "bg-job");
    if (fs.existsSync(p)) stop(Number(fs.readFileSync(p, "utf8").trim()));
  });
  const blocked = runUnderPty(script);
  assert.equal(hasHomeMark(blocked.stdout), false, `unexpected mark with bg job: ${JSON.stringify(blocked.stdout)}`);
});

test("direct mode on Linux never invokes codesign or reads auth.json for an unsigned binary even with set -- in RC", { skip: noZsh }, async () => {
  fake.window = { platform: "linux" };
  put("mode", "unsupported");
  fs.renameSync(path.join(dir, ENTRY), path.join(dir, "signed-codex"));
  fs.rmSync(path.join(dir, "bin/codex"));
  fs.symlinkSync(path.join(dir, "signed-codex"), path.join(dir, "bin/codex"));
  put("bin/codesign", '#!/bin/sh\ntouch "$HOME/codesign-called"\nexit 0\n', 0o755);
  shell("set -- spoofed");
  const out = await read();
  assert.equal(out.rate_limits, undefined);
  assert.match(out.error, /; the launcher may use another account$/);
  assert.equal(readLogin(), false);
  assert.equal(fs.existsSync(path.join(dir, "codesign-called")), false);
  assert.deepEqual(fetched, []);
});
