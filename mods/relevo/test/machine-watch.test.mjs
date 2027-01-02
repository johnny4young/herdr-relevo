// A machine back on the network logs in again by itself once its SSH key works; otherwise Spaces says why it waits.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fake, resetFake, calls } from "./fake/herdr.mjs";

const { MachineWatch, MACHINES } = await import("../machine-watch.js");
const ls = (...machines) => ({ stdout: JSON.stringify({ machines }) });
const lab = { name: "lab", state: "needs_login", target: "me@10.0.0.6", via: false };

beforeEach(() => resetFake());

test("nothing is asked while every machine is there, and what was away is cleared", async () => {
  fake.machines = [{ name: null, layout: "ready" }, { name: "lab", layout: "ready" }];
  fake.stored[MACHINES] = { lab: { state: "needs_login" } };
  await new MachineWatch().tick();
  assert.equal(calls(/^hc /).length, 0);
  assert.deepEqual(fake.stored[MACHINES], {});
});

test("a machine that needs a login is logged in when its key works, and retried only every two minutes", async () => {
  const captured = [];
  fake.machines = [{ name: "lab", layout: "unavailable" }];
  fake.exec = (cmd, args) => {
    captured.push([cmd, args]);
    return cmd === "hc" && args[0] === "machine" ? ls(lab) : null;
  };
  const watch = new MachineWatch();
  await watch.tick(1_000_000);
  assert.deepEqual(calls(/^(ssh|script) /), ["ssh -o BatchMode=yes -o ConnectTimeout=5 me@10.0.0.6 true", "script -q /dev/null hc machine login lab"]);
  assert.deepEqual(captured.find(([cmd]) => cmd === "script")?.[1], ["-q", "/dev/null", "hc", "machine", "login", "lab"]);
  assert.equal(fake.stored[MACHINES].lab.state, "connecting");
  await watch.tick(1_060_000);
  assert.equal(calls(/^ssh /).length, 1);
  await watch.tick(1_130_000);
  assert.equal(calls(/^ssh /).length, 2);
});

test("without a working key nothing is typed: it stays needs login for a person; an unreachable one only says why", async () => {
  fake.machines = [{ name: "lab", layout: "unavailable" }, { name: "box", layout: "unavailable" }];
  fake.exec = (cmd, args) => (cmd === "hc" && args[0] === "machine" ? ls(lab, { name: "box", state: "unreachable", why: "No route to host", target: "me@box" })
    : cmd === "ssh" ? { code: 255 } : null);
  await new MachineWatch().tick();
  assert.equal(calls(/^script /).length, 0);
  assert.deepEqual(fake.stored[MACHINES], { lab: { state: "needs_login", why: null }, box: { state: "unreachable", why: "No route to host" } });
  assert.equal(calls(/^ssh .*me@box/).length, 0);
});

test("on Linux, login uses util-linux script -q -e -c with a single quoted command and propagates failure", async () => {
  fake.window = { platform: "linux" };
  fake.machines = [{ name: "lab", layout: "unavailable" }];
  const captured = [];
  let scriptCode = 0;
  fake.exec = (cmd, args) => {
    captured.push([cmd, args]);
    if (cmd === "hc" && args[0] === "machine") return ls(lab);
    if (cmd === "script") return { code: scriptCode };
    return null;
  };
  await new MachineWatch().tick(1_000_000);
  assert.deepEqual(
    captured.find(([cmd]) => cmd === "script")?.[1],
    ["-q", "-e", "-c", "hc machine login 'lab'", "/dev/null"],
  );
  assert.equal(fake.stored[MACHINES].lab.state, "connecting");

  scriptCode = 1;
  await new MachineWatch().tick(1_000_000);
  assert.equal(fake.stored[MACHINES].lab.state, "needs_login");
});

test("invalid machine names or targets never invoke ssh or script", async () => {
  for (const platform of ["macos", "linux"]) {
    resetFake();
    fake.window = { platform };
    const watch = new MachineWatch();
    for (const bad of [
      { name: "lab; id", target: "me@10.0.0.6" },
      { name: "-lab", target: "me@10.0.0.6" },
      { name: "a'b", target: "me@10.0.0.6" },
      { name: "lab", target: "-oProxyCommand=evil" },
    ]) {
      assert.equal(await watch.login(bad), false);
    }
    assert.equal(calls(/^(ssh|script) /).length, 0);
  }
});

test("util-linux script -q -e -c gives hc a tty and propagates non-zero exit codes", { skip: process.platform !== "linux" }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relevo-script-linux-"));
  const stubDir = path.join(dir, "bin");
  fs.mkdirSync(stubDir);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seenFile = path.join(dir, "seen");
  fs.writeFileSync(
    path.join(stubDir, "hc"),
    `#!/bin/sh\n[ -t 0 ] || exit 99\nprintf '%s' "$*" > "${seenFile}"\nexit "\${STUB_CODE:-0}"\n`,
    { mode: 0o755 },
  );
  const baseEnv = { SHELL: "/bin/sh", HOME: dir, PATH: `${stubDir}:/usr/bin:/bin` };
  const ok = spawnSync("script", ["-q", "-e", "-c", "hc machine login 'lab'", "/dev/null"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...baseEnv, STUB_CODE: "0" },
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(ok.status, 0);
  assert.equal(fs.readFileSync(seenFile, "utf8"), "machine login lab");

  const fail = spawnSync("script", ["-q", "-e", "-c", "hc machine login 'lab'", "/dev/null"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...baseEnv, STUB_CODE: "3" },
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(fail.status, 3);
});
