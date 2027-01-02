// A machine back on the network logs in again by itself once its SSH key works; otherwise Spaces says why it waits.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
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
  fake.machines = [{ name: "lab", layout: "unavailable" }];
  fake.exec = (cmd, args) => (cmd === "hc" && args[0] === "machine" ? ls(lab) : null);
  const watch = new MachineWatch();
  await watch.tick(1_000_000);
  assert.deepEqual(calls(/^(ssh|script) /), ["ssh -o BatchMode=yes -o ConnectTimeout=5 me@10.0.0.6 true", "script -q /dev/null hc machine login lab"]);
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

test("route_id keys away entries alongside name, survives renames for retry throttling, and passes m.name to login", async () => {
  let currentName = "lab";
  fake.machines = [{ name: "lab", layout: "unavailable" }];
  fake.exec = (cmd, args) => (cmd === "hc" && args[0] === "machine"
    ? ls({ name: currentName, id: "c2", route_id: "core:c2", state: "needs_login", target: "me@10.0.0.6", via: false })
    : null);
  const watch = new MachineWatch();
  await watch.tick(1_000_000);
  assert.deepEqual(calls(/^(ssh|script) /), [
    "ssh -o BatchMode=yes -o ConnectTimeout=5 me@10.0.0.6 true",
    "script -q /dev/null hc machine login lab",
  ]);
  assert.deepEqual(fake.stored[MACHINES], {
    "core:c2": { state: "connecting", why: null, name: "lab" },
    lab: { state: "connecting", why: null, name: "lab" },
  });

  // Renaming the machine keeps the 120s throttle anchored on route_id.
  currentName = "lab-renamed";
  fake.machines = [{ name: "lab-renamed", layout: "unavailable" }];
  await watch.tick(1_060_000);
  assert.equal(calls(/^ssh /).length, 1);
  assert.deepEqual(fake.stored[MACHINES]["core:c2"], { state: "needs_login", why: null, name: "lab-renamed" });
  assert.deepEqual(fake.stored[MACHINES]["lab-renamed"], { state: "needs_login", why: null, name: "lab-renamed" });
});

test("SSH and herd peers sharing a name do not overwrite each other under the bare name key", async () => {
  const netId = `net:${"b".repeat(64)}`;
  fake.machines = [{ name: "vps", layout: "unavailable" }];
  fake.exec = (cmd, args) => (cmd === "hc" && args[0] === "machine"
    ? ls(
      { name: "vps", id: "c1", route_id: "core:c1", state: "needs_login", target: "me@vps", via: false },
      { name: "vps", id: "n1", route_id: netId, network: true, state: "connected", target: netId },
    )
    : cmd === "ssh" ? { code: 255 } : null);
  await new MachineWatch().tick(1_000_000);
  assert.deepEqual(fake.stored[MACHINES], {
    "core:c1": { state: "needs_login", why: null, name: "vps" },
  });
  assert.equal("vps" in fake.stored[MACHINES], false);
});

test("herd network peers record away with network: true without invoking ssh", async () => {
  const netId = `net:${"c".repeat(64)}`;
  fake.machines = [{ name: "peer1", layout: "unavailable" }, { name: "peer2", layout: "unavailable" }, { name: "peer3", layout: "unavailable" }];
  fake.exec = (cmd, args) => (cmd === "hc" && args[0] === "machine"
    ? ls(
      { name: "peer1", route_id: netId, network: true, state: "needs_login", target: "me@10.0.0.6", via: false },
      { name: "peer2", route_id: "net:peer2", state: "needs_login", target: "me@10.0.0.7", via: false },
      { name: "peer3", state: "needs_login", target: "net:peer3", via: false },
    )
    : null);
  await new MachineWatch().tick(1_000_000);
  assert.equal(calls(/^(ssh|script) /).length, 0);
  assert.deepEqual(fake.stored[MACHINES][netId], { state: "needs_login", why: null, name: "peer1", network: true });
  assert.deepEqual(fake.stored[MACHINES].peer1, { state: "needs_login", why: null, name: "peer1", network: true });
  assert.deepEqual(fake.stored[MACHINES]["net:peer2"], { state: "needs_login", why: null, name: "peer2", network: true });
  assert.deepEqual(fake.stored[MACHINES].peer3, { state: "needs_login", why: null, network: true });
});

test("login rejects unsafe selectors, route_id names, invalid targets, network peers, and non-strings", async () => {
  const watch = new MachineWatch();
  for (const bad of [
    null,
    { name: "-bad", target: "me@10.0.0.6" },
    { name: "core:c2", route_id: "core:c2", target: "me@10.0.0.6" },
    { name: 123, route_id: "core:c2", target: "me@10.0.0.6" },
    { name: "lab", target: "-oProxyCommand=evil" },
    { name: "lab", target: null },
    { name: "peer", network: true, target: "me@10.0.0.6" },
    { name: "peer", route_id: "net:abc", target: "me@10.0.0.6" },
  ]) {
    assert.equal(await watch.login(bad), false);
  }
  assert.equal(calls(/^(ssh|script) /).length, 0);
});

test("retry throttling holds for special property-name route_ids like __proto__", async () => {
  fake.machines = [{ name: "lab", layout: "unavailable" }];
  fake.exec = (cmd, args) => (cmd === "hc" && args[0] === "machine"
    ? ls({ name: "lab", route_id: "__proto__", state: "needs_login", target: "me@10.0.0.1", via: false })
    : cmd === "ssh" ? { code: 255 } : null);
  const watch = new MachineWatch();
  await watch.tick(1_000_000);
  await watch.tick(1_020_000);
  assert.equal(calls(/^ssh /).length, 1);
});
