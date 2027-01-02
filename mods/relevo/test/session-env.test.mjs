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

function run([cmd, ...args], env) {
  const r = spawnSync(cmd, args, { cwd: dir, env: { HOME: dir, TERM: "dumb", ...env }, encoding: "utf8", timeout: 15_000 });
  return { ...r, stdout: r.stdout.trim() };
}

test("macOS keeps zsh; Linux takes $SHELL when it is zsh or bash, then zsh, bash and sh", () => {
  const started = (mac, bin, shell = "") => run(shellArgv('echo "$0 $1"', "a  b").map((w) => (w === SHELL_DISPATCH ? w.replace(MAC_MARK, mac ? "/" : "/none") : w)),
    { PATH: path.join(dir, bin), SHELL: shell.replace("~", dir) }).stdout;
  const ran = (name) => `${name} -ilc echo "$0 $1" ${path.basename(name)} a  b`;
  assert.equal(started(true, "both", "~/own/bash"), ran("both/zsh"));
  assert.equal(started(false, "both", "~/own/bash"), ran("own/bash"));
  for (const other of ["", "~/own/fish", "~/folder/zsh", "~/missing/bash", "own/bash"]) assert.equal(started(false, "both", other), ran("both/zsh"), other);
  assert.equal(started(false, "bash-only"), ran("bash-only/bash"));
  assert.equal(started(false, "none"), "sh a  b");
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

for (const [name, tools] of [["bash", { bash: BASH }], ["sh", {}]]) {
  test(`${name} runs codex app-server from / with its exit code`, { skip: tools.bash === "" && "needs bash" }, () => {
    const bin = `${name}-bin`;
    fs.mkdirSync(path.join(dir, bin));
    for (const [tool, target] of Object.entries(tools)) fs.symlinkSync(target, path.join(dir, bin, tool));
    put(".profile", 'cd() { echo "cd hook"; }\ncommand cd "$HOME"\n');
    const r = run(wrapServerLaunch(shellArgv('echo "$PWD $1"; exit 42', "a  b")), { PATH: path.join(dir, bin) });
    assert.equal(r.status, 42, r.stderr);
    assert.match(r.stdout, /^relevo-server=\d+\n\/ a {2}b$/);
  });
}

test("what bash says without a terminal is not a command's error", () => {
  const noise = "bash: cannot set terminal process group (-1): Inappropriate ioctl for device\nbash: no job control in this shell\n";
  assert.equal(cleanShellStderr(noise), "");
  assert.equal(cleanShellStderr(`${noise}bash: codex: command not found\n`), "bash: codex: command not found");
});
