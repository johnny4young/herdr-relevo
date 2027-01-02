// Which login shell runs a launch, and what its script sees.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { SHELL_DISPATCH, cleanShellStderr, shellArgs, shellArgv, shellScript, withoutProfile, wrapServerLaunch } from "../lib/session-env.js";

const MAC_MARK = "/System/Library/CoreServices/SystemVersion.plist";
const BASH = spawnSync("sh", ["-c", "command -v bash"], { encoding: "utf8" }).stdout.trim();
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-shell-")));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const put = (file, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text, { mode: 0o755 });
};
// Stand-ins that say which shell was started, and how.
for (const shell of ["both/zsh", "both/bash", "bash-only/bash", "own/bash", "own/fish"]) put(shell, `#!/bin/sh\necho "${shell} $*"\n`);
fs.mkdirSync(path.join(dir, "folder/zsh"), { recursive: true });
fs.mkdirSync(path.join(dir, "none"));

// Detached, as codex-rpc.mjs starts it: a shell's hangup goes to its whole process group.
function run([cmd, ...args], env) {
  const r = spawnSync(cmd, args, { cwd: dir, env: { HOME: dir, TERM: "dumb", ...env }, encoding: "utf8", timeout: 15_000, detached: true });
  return { ...r, stdout: r.stdout.trim() };
}

test("macOS keeps zsh; Linux takes $SHELL when it is zsh or bash, then zsh and bash", () => {
  const started = (mac, bin, shell = "") => run(shellArgv('echo "$0 $1"', "a  b").map((w) => (w === SHELL_DISPATCH ? w.replace(MAC_MARK, mac ? "/" : "/none") : w)),
    { PATH: path.join(dir, bin), SHELL: shell.replace("~", dir) }).stdout;
  const ran = (name) => `${name} -ilc echo "$0 $1" ${path.basename(name)} a  b`;
  assert.equal(started(true, "both", "~/own/bash"), ran("both/zsh"));
  assert.equal(started(false, "both", "~/own/bash"), ran("own/bash"));
  for (const other of ["", "~/own/fish", "~/folder/zsh", "~/missing/bash", "own/bash"]) assert.equal(started(false, "both", other), ran("both/zsh"), other);
  assert.equal(started(false, "bash-only"), ran("bash-only/bash"));
  const none = run(shellArgv("echo ran"), { PATH: path.join(dir, "none"), SHELL: "" });
  assert.deepEqual([none.status, none.stdout, none.stderr], [127, "", "Relevo needs zsh or bash to run this.\n"]);
});

test("the launch keeps the person's own variables", { skip: !BASH && "needs bash" }, () => {
  assert.equal(run(shellArgv('echo "$s $b"'), { PATH: "/usr/bin:/bin", SHELL: "", s: "x", b: "y" }).stdout, "x y");
});

test("a shellArgv launch gives back its script and arguments, and any other command gives none", () => {
  const launch = shellArgv('codex -p work "$1"', "a");
  assert.equal(shellScript(launch), 'codex -p work "$1"');
  assert.deepEqual(shellArgs(launch), ["a"]);
  assert.equal(shellScript(withoutProfile(launch)), 'codex  "$1"');
  const other = ["codex", "--yolo", "-ilc", "codex -p work"];
  assert.equal(shellScript(other), null);
  assert.deepEqual(shellArgs(other), []);
  assert.deepEqual(wrapServerLaunch(withoutProfile(other)), other);
});

test("bash runs codex app-server from / with its exit code, and leaves the shell files' own jobs running", { skip: !BASH && "needs bash" }, () => {
  fs.mkdirSync(path.join(dir, "bin"));
  fs.symlinkSync(BASH, path.join(dir, "bin/bash"));
  put(".bash_profile", `shopt -s huponexit
(trap 'echo hup > "$HOME/hup"; exit' HUP; : > "$HOME/ready"; i=0; while [ $i -lt 20 ]; do /bin/sleep 0.1; i=$((i + 1)); done) >/dev/null 2>&1 &
while [ ! -e "$HOME/ready" ]; do /bin/sleep 0.1; done
cd() { echo "cd hook"; }
builtin cd "$HOME"
`);
  const r = run(wrapServerLaunch(shellArgv('echo "$PWD $1"; exit 42', "a  b")), { PATH: path.join(dir, "bin"), SHELL: "" });
  fs.rmSync(path.join(dir, ".bash_profile"));
  assert.equal(r.status, 42, r.stderr);
  assert.match(r.stdout, /^relevo-server=\d+\n\/ a {2}b$/);
  spawnSync("sleep", ["0.5"]);
  assert.equal(fs.existsSync(path.join(dir, "hup")), false);
});

test("what bash says without a terminal is not a command's error", () => {
  const noise = "bash: cannot set terminal process group (-1): Inappropriate ioctl for device\nbash: no job control in this shell\n";
  assert.equal(cleanShellStderr(noise), "");
  assert.equal(cleanShellStderr(`${noise}bash: codex: command not found\n`), "bash: codex: command not found");
});

test("GPUI mod sources across all mods avoid process.platform and unguarded zsh-only builtins", () => {
  const modsRoot = path.resolve(import.meta.dirname, "../..");
  const hits = [];
  for (const mod of fs.readdirSync(modsRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)) {
    const modDir = path.join(modsRoot, mod);
    for (const rel of fs.readdirSync(modDir, { recursive: true }).filter((f) => f.endsWith(".js") && !/(^|\/)(test|runtime)\//.test(f))) {
      const full = path.join(modDir, rel);
      if (fs.lstatSync(full).isSymbolicLink()) continue;
      const lines = fs.readFileSync(full, "utf8").split(/\r?\n/);
      lines.forEach((line, idx) => {
        if (/^\s*\/\//.test(line)) return;
        if (/\bprocess\.platform\b/.test(line)) hits.push(`${mod}/${rel}:${idx + 1}: process.platform`);
        if (/\bbuiltin\s+(?:print|setopt|cd\s+-q)\b/.test(line) && !/ZSH_VERSION/.test(line) && rel !== "lib/session-env.js") {
          hits.push(`${mod}/${rel}:${idx + 1}: zsh builtin`);
        }
      });
    }
  }
  assert.deepEqual(hits, []);
});
