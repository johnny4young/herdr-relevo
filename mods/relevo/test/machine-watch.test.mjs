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

test("an SSH machine keeps its own state when a herd member has the same name", async () => {
  const ssh = { name: "vps", state: "needs_login", target: "me@vps", via: false };
  const herd = { name: "vps", state: "blocked", target: "net:abc", via: false, network: true };
  const peer = { name: "peer", state: "inbound_only", target: "net:def", via: false, network: true };
  fake.machines = [{ name: "vps", layout: "unavailable" }, { name: "peer", layout: "unavailable" }];
  let list;
  fake.exec = (cmd) => (cmd === "hc" ? ls(...list) : cmd === "ssh" ? { code: 255 } : null);
  const needsLogin = { state: "needs_login", why: null }, inbound = { state: "inbound_only", why: null };
  for (const [order, expected] of [
    [[ssh, herd, peer], { vps: needsLogin, peer: inbound }],
    [[herd, ssh, peer], { vps: needsLogin, peer: inbound }],
    [[{ ...ssh, state: "connected" }, herd, peer], { peer: inbound }],
  ]) {
    list = order;
    await new MachineWatch().tick(1_000_000);
    assert.deepEqual(fake.stored[MACHINES], expected);
  }
});

test("on Linux, login passes script its command with -c, and a failed login stays needs login", async () => {
  fake.window = { platform: "linux" };
  fake.machines = [{ name: "lab", layout: "unavailable" }];
  let code = 0, args;
  fake.exec = (cmd, a) => {
    if (cmd === "script") { args = a; return { code }; }
    return cmd === "hc" ? ls(lab) : null;
  };
  await new MachineWatch().tick(1_000_000);
  assert.deepEqual(args, ["-q", "-e", "-c", "hc machine login 'lab'", "/dev/null"]);
  assert.equal(fake.stored[MACHINES].lab.state, "connecting");
  code = 1;
  await new MachineWatch().tick(1_000_000);
  assert.equal(fake.stored[MACHINES].lab.state, "needs_login");
});

test("the real util-linux script gives hc a terminal and returns its exit code", { skip: process.platform !== "linux" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relevo-script-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "hc"), `#!/bin/sh\n[ -t 0 ] && [ "$*" = "machine login lab" ] && exit "$CODE"\nexit 99\n`, { mode: 0o755 });
  fake.window = { platform: "linux" };
  for (const CODE of ["0", "3"]) {
    let status;
    fake.exec = (cmd, args) => {
      if (cmd !== "script") return { code: 0 };
      ({ status } = spawnSync(cmd, args, { stdio: "ignore", env: { SHELL: "/bin/sh", PATH: `${dir}:/usr/bin:/bin`, CODE }, timeout: 5000 }));
      return { code: status };
    };
    assert.equal(await new MachineWatch().login(lab), CODE === "0");
    assert.equal(status, Number(CODE));
  }
});

test("a machine whose name or target could be read as shell text or a flag is never logged in", async () => {
  for (const bad of [{ name: "lab; id" }, { name: "a'b" }, { name: "-lab" }, { target: "-oProxyCommand=evil" }]) {
    assert.equal(await new MachineWatch().login({ ...lab, ...bad }), false);
  }
  assert.deepEqual(calls(/^(ssh|script) /), []);
});

test("overlapping tick() calls are dropped while a tick is in flight and exec calls pass timeouts", async () => {
  fake.machines = [{ name: "lab", layout: "unavailable" }];
  let release;
  const opts = [];
  fake.exec = (cmd, args, o) => {
    opts.push([cmd, o?.timeout]);
    if (cmd === "hc" && args[0] === "machine") return new Promise((resolve) => { release = () => resolve(ls(lab)); });
    return { code: 0 };
  };
  const watch = new MachineWatch();
  const first = watch.tick(1_000_000);
  const second = watch.tick(1_000_100);
  await second;
  assert.equal(calls(/^hc machine ls/).length, 1);
  release();
  await first;
  assert.deepEqual(opts, [["hc", 10000], ["ssh", 10000], ["script", 15000]]);
});

test("this.tried Map throttles special keys without prototype collisions", async () => {
  fake.machines = [{ name: "__proto__", layout: "unavailable" }];
  const protoLab = { name: "__proto__", state: "needs_login", target: "me@10.0.0.6", via: false };
  fake.exec = (cmd) => (cmd === "hc" ? ls(protoLab) : cmd === "ssh" ? { code: 255 } : null);
  const watch = new MachineWatch();
  await watch.tick(1_000_000);
  await watch.tick(1_020_000);
  assert.equal(watch.tried instanceof Map, true);
  assert.equal(calls(/^ssh /).length, 0); // leading underscore fails name check, Map stays clean
  const named = { name: "constructor", state: "needs_login", target: "me@10.0.0.6", via: false };
  fake.machines = [{ name: "constructor", layout: "unavailable" }];
  fake.exec = (cmd) => (cmd === "hc" ? ls(named) : cmd === "ssh" ? { code: 255 } : null);
  await watch.tick(1_000_000);
  await watch.tick(1_020_000);
  assert.equal(calls(/^ssh /).length, 1);
});
