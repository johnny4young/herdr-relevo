import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GUARDED_BINS, ensureGuardDir, guardDir } from "../runtime/guard.mjs";

let home, fakeBin, logFile;

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-guard-")));
  fakeBin = path.join(home, "real-bin");
  fs.mkdirSync(fakeBin, { recursive: true });
  logFile = path.join(home, "real.log");
  for (const name of GUARDED_BINS) {
    fs.writeFileSync(path.join(fakeBin, name), `#!/bin/sh\nprintf '%s:%s\\n' "${name}" "$*" >> '${logFile}'\n`, { mode: 0o755 });
  }
});

afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const runGuarded = (bin, args, extraEnv = {}) => {
  const dir = ensureGuardDir(home);
  return spawnSync(path.join(dir, bin), args, {
    env: { PATH: `${dir}:${fakeBin}:/usr/bin:/bin`, HOME: home, HERDR_GUARD_SESSION: "default", ...extraEnv },
    encoding: "utf8",
  });
};

test("ensureGuardDir creates executable guard.sh and symlinks atomically and idempotently", () => {
  const dir = ensureGuardDir(home);
  assert.equal(dir, guardDir(home));
  assert.ok((fs.statSync(path.join(dir, "guard.sh")).mode & 0o111) !== 0);
  for (const name of GUARDED_BINS) {
    assert.equal(fs.readlinkSync(path.join(dir, name)), "guard.sh");
  }
  assert.equal(ensureGuardDir(home), dir);
});

test("blocks destructive hc commands on live sessions including flag-shifted session overrides", () => {
  for (const args of [
    ["server", "stop"],
    ["server", "restart"],
    ["update"],
    ["serve"],
    ["hold"],
    ["--session", "default", "server", "stop"],
    ["-s", "default", "server", "restart"],
    ["-sdefault", "server", "stop"],
    ["--session=", "server", "stop"],
    ["server", "stop", "--session=default"],
    ["server", "stop", "help"],
  ]) {
    const r = runGuarded("hc", args, { HC_SESSION: args.some((a) => a.includes("default")) ? "throwaway" : "default" });
    assert.equal(r.status, 77, `hc ${args.join(" ")} must exit 77`);
    assert.match(r.stderr, /Relevo guard refused/);
    assert.match(r.stderr, /HC_SESSION=/);
  }
  assert.equal(fs.existsSync(logFile), false);
});

test("allows hc server stop on a throwaway session and read-only hc commands on default", () => {
  assert.equal(runGuarded("hc", ["server", "stop"], { HC_SESSION: "test-123" }).status, 0);
  assert.equal(runGuarded("hc", ["--session", "test-123", "server", "stop"]).status, 0);
  assert.equal(runGuarded("hc", ["ls", "--json"]).status, 0);
  assert.equal(runGuarded("hc", ["server", "--help"]).status, 0);
  assert.deepEqual(fs.readFileSync(logFile, "utf8").trim().split("\n"), [
    "hc:server stop",
    "hc:--session test-123 server stop",
    "hc:ls --json",
    "hc:server --help",
  ]);
});

test("blocks pkill/killall targeting herdr or relevo runtime, allows unrelated processes", () => {
  assert.equal(runGuarded("pkill", ["-f", "herdr-core"]).status, 77);
  assert.equal(runGuarded("pkill", ["herdr"]).status, 77);
  assert.equal(runGuarded("pkill", ["-f", "hc serve"]).status, 77);
  assert.equal(runGuarded("killall", ["herdr-app"]).status, 77);
  assert.equal(runGuarded("pkill", ["-f", "runtime/cli.mjs"]).status, 77);
  assert.equal(runGuarded("pkill", ["-f", "vite"]).status, 0);
  assert.equal(runGuarded("pkill", ["-f", "vitest herdr-relevo"]).status, 0);
  assert.deepEqual(fs.readFileSync(logFile, "utf8").trim().split("\n"), ["pkill:-f vite", "pkill:-f vitest herdr-relevo"]);
});
