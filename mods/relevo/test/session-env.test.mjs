// Login shell dispatch, server launch wrapping, stderr cleanup, and cross-platform invariants.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { URL, fileURLToPath } from "node:url";
import {
  SHELL_DISPATCH,
  cleanShellStderr,
  shellArgs,
  shellArgv,
  shellScript,
  withoutProfile,
  wrapServerLaunch,
} from "../lib/session-env.js";

const RELEVO_DIR = fileURLToPath(new URL("..", import.meta.url));
const which = (name) => {
  const r = spawnSync("sh", ["-c", 'command -v "$1"', "sh", name], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
};
const BASH = which("bash");
const ZSH = which("zsh");
const DASH = fs.existsSync("/bin/dash") ? "/bin/dash" : which("dash");

function makeBinDir(t, tools) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-shell-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(bin, "node"));
  for (const [name, target] of Object.entries(tools)) {
    if (target) fs.symlinkSync(target, path.join(bin, name));
  }
  return { dir, bin };
}

test("SHELL_DISPATCH is a single line free of control characters", () => {
  assert.equal(typeof SHELL_DISPATCH, "string");
  assert.ok(SHELL_DISPATCH.length > 0);
  assert.equal(/[\x00-\x1f\x7f]/.test(SHELL_DISPATCH), false);
});

test("macOS prefers zsh even when SHELL points to bash", { skip: process.platform !== "darwin" || !ZSH || !BASH }, (t) => {
  const { dir } = makeBinDir(t, {});
  const argv = shellArgv('printf "zsh=%s" "${ZSH_VERSION:-}"');
  const r = spawnSync(argv[0], argv.slice(1), {
    cwd: dir,
    env: { HOME: dir, ZDOTDIR: dir, PATH: "/usr/bin:/bin", SHELL: BASH, TERM: "dumb" },
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /zsh=.+/);
});

test("shellArgv falls back to bash via $SHELL, strips PARENT_SESSION, sources interactive rc, and preserves tricky args", { skip: !BASH }, (t) => {
  const { dir, bin } = makeBinDir(t, { bash: BASH });
  fs.writeFileSync(path.join(dir, ".bashrc"), 'case $- in *i*) ;; *) return;; esac\nexport FROM_BASHRC=loaded\n');
  fs.writeFileSync(path.join(dir, ".bash_profile"), 'PATH="$HOME/bin:$PATH"\n[ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc"\n');
  fs.writeFileSync(path.join(dir, ".profile"), 'PATH="$HOME/bin:$PATH"\n[ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc"\n');

  const sentinel = path.join(dir, "pwned");
  const tricky = `hello 'world' "x" $(touch ${sentinel})`;
  const script = 'BASH_VER="${BASH_VERSION:-}" node -e \'console.log(JSON.stringify({ shell: process.env.BASH_VER ? "bash" : "other", rc: process.env.FROM_BASHRC ?? null, claude: process.env.CLAUDE_CONFIG_DIR ?? null, keep: process.env.KEEP_ME ?? null, args: process.argv.slice(1) }))\' -- "$@"';
  const argv = shellArgv(script, "a b", tricky);
  const r = spawnSync(argv[0], argv.slice(1), {
    cwd: dir,
    env: {
      HOME: dir,
      PATH: bin,
      SHELL: BASH,
      TERM: "dumb",
      CLAUDE_CONFIG_DIR: "/leaked",
      CLAUDE_CODE_CHILD_SESSION: "1",
      KEEP_ME: "yes",
    },
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(sentinel), false, "metacharacters in args must never execute");
  const seen = JSON.parse(r.stdout.trim().split("\n").at(-1));
  assert.equal(seen.shell, "bash");
  assert.equal(seen.rc, "loaded");
  assert.equal(seen.claude, null);
  assert.equal(seen.keep, "yes");
  assert.deepEqual(seen.args, ["a b", tricky]);
});

test("shellArgv ignores relative, directory, and non-POSIX $SHELL and falls back to bash then /bin/sh", { skip: !BASH }, (t) => {
  const { dir, bin } = makeBinDir(t, { bash: BASH });
  const fakeRel = path.join(dir, "zsh");
  fs.writeFileSync(fakeRel, "#!/bin/sh\necho HIJACKED\n", { mode: 0o755 });
  const dirNamedZsh = path.join(dir, "dir-zsh");
  fs.mkdirSync(dirNamedZsh);
  fs.mkdirSync(path.join(dirNamedZsh, "zsh"));

  const probe = 'printf "v=%s|%s|%s" "${BASH_VERSION:+bash}" "$0" "$#"';
  for (const badShell of ["./zsh", path.join(dirNamedZsh, "zsh"), "/usr/bin/fish", ""]) {
    const argv = shellArgv(probe);
    const r = spawnSync(argv[0], argv.slice(1), {
      cwd: dir,
      env: { HOME: dir, PATH: bin, SHELL: badShell, TERM: "dumb" },
      encoding: "utf8",
      timeout: 15000,
    });
    assert.equal(r.status, 0, `${badShell}: ${r.stderr}`);
    assert.equal(r.stdout.includes("HIJACKED"), false, badShell);
    assert.match(r.stdout, /v=bash\|bash\|0/, badShell);
  }

  // Without zsh or bash on PATH and non-POSIX $SHELL, falls back to /bin/sh -lc with $0 === "sh".
  const { dir: shDir, bin: shBin } = makeBinDir(t, {});
  const argv0 = shellArgv('printf "sh0=%s|n=%s" "$0" "$#"');
  const r0 = spawnSync(argv0[0], argv0.slice(1), {
    cwd: shDir,
    env: { HOME: shDir, PATH: shBin, SHELL: "/usr/bin/fish", TERM: "dumb" },
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(r0.status, 0, r0.stderr);
  assert.match(r0.stdout, /sh0=sh\|n=0/);

  const argv2 = shellArgv('printf "sh0=%s|a=%s|b=%s" "$0" "$1" "$2"', "x y", "$(echo nope)");
  const r2 = spawnSync(argv2[0], argv2.slice(1), {
    cwd: shDir,
    env: { HOME: shDir, PATH: shBin, SHELL: "", TERM: "dumb" },
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(r2.stdout, /sh0=sh\|a=x y\|b=\$\(echo nope\)/);
});

test("wrapServerLaunch runs from /, bypasses cd hooks, preserves exit status and args across zsh, bash, and dash", (t) => {
  const payload = 'node -e \'console.log(JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(1) })); process.exit(42)\' -- "$@"';
  const wrapped = wrapServerLaunch(shellArgv(payload, "one two", "--flag"));

  if (ZSH) {
    const { dir, bin } = makeBinDir(t, { zsh: ZSH });
    fs.writeFileSync(path.join(dir, ".zshrc"), `PATH="${bin}:/usr/bin:/bin"\nbuiltin cd "${dir}"\nchpwd() { echo CHPWD_RAN >&2; }\ncd() { echo CD_FN_RAN >&2; }\n`);
    const r = spawnSync(wrapped[0], wrapped.slice(1), {
      cwd: dir,
      env: { HOME: dir, ZDOTDIR: dir, PATH: `${bin}:/usr/bin:/bin`, TERM: "dumb" },
      encoding: "utf8",
      timeout: 15000,
    });
    assert.equal(r.status, 42, r.stderr);
    assert.equal(r.stderr.includes("CHPWD_RAN"), false, "zsh chpwd hook must be skipped");
    assert.equal(r.stderr.includes("CD_FN_RAN"), false, "zsh cd function must be bypassed");
    assert.match(r.stdout, /^relevo-server=\d+$/m);
    assert.deepEqual(JSON.parse(r.stdout.trim().split("\n").at(-1)), { cwd: "/", args: ["one two", "--flag"] });
  }

  if (BASH) {
    const { dir, bin } = makeBinDir(t, { bash: BASH });
    fs.writeFileSync(path.join(dir, ".bash_profile"), `PATH="${bin}:/usr/bin:/bin"\ncd() { echo CD_FN_RAN >&2; }\nbuiltin cd "${dir}"\n`);
    fs.writeFileSync(path.join(dir, ".profile"), `PATH="${bin}:/usr/bin:/bin"\ncd() { echo CD_FN_RAN >&2; }\nbuiltin cd "${dir}"\n`);
    const r = spawnSync(wrapped[0], wrapped.slice(1), {
      cwd: dir,
      env: { HOME: dir, PATH: bin, SHELL: BASH, TERM: "dumb" },
      encoding: "utf8",
      timeout: 15000,
    });
    assert.equal(r.status, 42, r.stderr);
    assert.equal(r.stderr.includes("CD_FN_RAN"), false, "bash cd function must be bypassed");
    assert.match(r.stdout, /^relevo-server=\d+$/m);
    assert.deepEqual(JSON.parse(r.stdout.trim().split("\n").at(-1)), { cwd: "/", args: ["one two", "--flag"] });
  }

  if (DASH) {
    const { dir, bin } = makeBinDir(t, {});
    const script = shellScript(wrapped);
    const r = spawnSync(DASH, ["-lc", script, "sh", "one two", "--flag"], {
      cwd: dir,
      env: { HOME: dir, PATH: `${bin}:/usr/bin:/bin`, TERM: "dumb" },
      encoding: "utf8",
      timeout: 15000,
    });
    assert.equal(r.status, 42, r.stderr);
    assert.match(r.stdout, /^relevo-server=\d+$/m);
    assert.deepEqual(JSON.parse(r.stdout.trim().split("\n").at(-1)), { cwd: "/", args: ["one two", "--flag"] });
  }

  // Non-shell argv is a safe no-op.
  assert.deepEqual(wrapServerLaunch(["echo", "hi"]), ["echo", "hi"]);
});

test("shellScript, shellArgs, and withoutProfile handle new, legacy, and unrecognized argvs", () => {
  const fresh0 = shellArgv("codex -p work app-server");
  assert.equal(shellScript(fresh0), "codex -p work app-server");
  assert.deepEqual(shellArgs(fresh0), []);
  assert.equal(shellScript(withoutProfile(fresh0)), "codex  app-server");

  const fresh2 = shellArgv('codex "$1" "$2"', "a", "b");
  assert.equal(shellScript(fresh2), 'codex "$1" "$2"');
  assert.deepEqual(shellArgs(fresh2), ["a", "b"]);
  // Works on exec's args slice (without leading /usr/bin/env) as well.
  assert.equal(shellScript(fresh2.slice(1)), 'codex "$1" "$2"');
  assert.deepEqual(shellArgs(fresh2.slice(1)), ["a", "b"]);

  const legacy0 = ["/usr/bin/env", "zsh", "-ilc", "codex -p work"];
  assert.equal(shellScript(legacy0), "codex -p work");
  assert.deepEqual(shellArgs(legacy0), []);
  assert.equal(shellScript(withoutProfile(legacy0)), "codex ");

  const legacy2 = ["/usr/bin/env", "zsh", "-ilc", 'codex "$1" "$2"', "zsh", "a", "b"];
  assert.equal(shellScript(legacy2), 'codex "$1" "$2"');
  assert.deepEqual(shellArgs(legacy2), ["a", "b"]);

  const legacyBash = ["/bin/bash", "-ilc", "codex -p work"];
  assert.equal(shellScript(legacyBash), "codex -p work");
  assert.deepEqual(shellArgs(legacyBash), []);

  for (const bogus of [
    ["echo", "hi"],
    ["-ilc", "codex"],
    ["codex", "--yolo", "-ilc", "codex"],
    ["codex", SHELL_DISPATCH, "sh", "codex"],
    ["codex", "--yolo", "-c", SHELL_DISPATCH, "sh", "codex"],
  ]) {
    assert.equal(shellScript(bogus), null, JSON.stringify(bogus));
    assert.deepEqual(shellArgs(bogus), [], JSON.stringify(bogus));
    assert.deepEqual(withoutProfile(bogus), bogus, JSON.stringify(bogus));
  }
});

test("cleanShellStderr strips non-TTY bash job-control warnings and keeps real errors", () => {
  const noise = [
    "bash: cannot set terminal process group (12345): Inappropriate ioctl for device",
    "bash: no job control in this shell",
  ].join("\n");
  assert.equal(cleanShellStderr(noise), "");
  assert.equal(cleanShellStderr(`-bash: cannot set terminal process group (-1): Inappropriate ioctl for device\n-bash: no job control in this shell\n`), "");
  assert.equal(
    cleanShellStderr(`${noise}\nbash: codex: command not found\n`),
    "bash: codex: command not found",
  );
  assert.equal(cleanShellStderr(""), "");
  assert.equal(cleanShellStderr(null), "");
});

test("class-of-defect invariant: no stray zsh builtins or process.platform in GPUI mod code", () => {
  const walk = (dir) => {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === "test" || ent.name === "runtime" || ent.name === "node_modules") continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) out.push(...walk(full));
      else if (ent.name.endsWith(".js")) out.push(full);
    }
    return out;
  };
  const files = walk(RELEVO_DIR);
  assert.ok(files.length > 0);
  for (const file of files) {
    const rel = path.relative(RELEVO_DIR, file);
    const src = fs.readFileSync(file, "utf8");
    assert.equal(/\bprocess\.platform\b/.test(src), false, `${rel} must use lib/platform.js instead of process.platform`);
    // quota.js is tracked separately by #359; lib/session-env.js guards zsh builtins on ZSH_VERSION and is execution-tested above.
    if (rel === "quota.js" || rel === path.join("lib", "session-env.js")) continue;
    assert.equal(/\bbuiltin\s+(?:print|setopt)\b|\bcd\s+-q\b/.test(src), false, `${rel} must not use zsh-only builtins`);
  }
});
