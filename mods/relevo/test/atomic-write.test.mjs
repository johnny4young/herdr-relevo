import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ATOMIC_WRITE_SCRIPT, atomicWriteArgv } from "../lib/atomic-write.js";
import { fake, resetFake } from "./fake/herdr.mjs";
import { fakeCx, flush } from "./fake/ui.mjs";

const { Inbox } = await import("../inbox.js");

beforeEach(resetFake);

test("atomicWriteArgv creates parent dirs, writes exact bytes with 0600, and leaves no temp files", async () => {
  const dir = await fs.promises.realpath(await mkdtemp(join(tmpdir(), "relevo-atomic-")));
  try {
    const file = join(dir, "nested", "state.json");
    const text = '-n x $(touch pwned) `y` "z" %s\n';
    execFileSync("sh", atomicWriteArgv(file, text));
    assert.equal(await readFile(file, "utf8"), text);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.deepEqual(await readdir(join(dir, "nested")), ["state.json"]);
    assert.ok(ATOMIC_WRITE_SCRIPT.includes("umask 077"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("atomicWriteArgv rejects live symlinks, dangling symlinks, symlinked parent dirs, and directory targets", async () => {
  const dir = await fs.promises.realpath(await mkdtemp(join(tmpdir(), "relevo-atomic-sym-")));
  try {
    const outside = join(dir, "outside.txt");
    await writeFile(outside, "original");

    // Live symlink target
    const liveLink = join(dir, "live-link.txt");
    await symlink(outside, liveLink);
    assert.notEqual(spawnSync("sh", atomicWriteArgv(liveLink, "pwned")).status, 0);
    assert.equal(await readFile(outside, "utf8"), "original");
    assert.equal(fs.lstatSync(liveLink).isSymbolicLink(), true);

    // Dangling symlink target
    const danglingTarget = join(dir, "nonexistent.txt");
    const danglingLink = join(dir, "dangling-link.txt");
    await symlink(danglingTarget, danglingLink);
    assert.notEqual(spawnSync("sh", atomicWriteArgv(danglingLink, "pwned")).status, 0);
    assert.equal(fs.existsSync(danglingTarget), false);
    assert.equal(fs.lstatSync(danglingLink).isSymbolicLink(), true);

    // Symlinked parent directory
    const realSub = join(dir, "real-sub");
    await mkdir(realSub);
    const linkSub = join(dir, "link-sub");
    await symlink(realSub, linkSub);
    assert.notEqual(spawnSync("sh", atomicWriteArgv(join(linkSub, "file.txt"), "pwned")).status, 0);
    assert.deepEqual(await readdir(realSub), []);

    // Directory target
    const targetDir = join(dir, "as-dir");
    await mkdir(targetDir);
    assert.notEqual(spawnSync("sh", atomicWriteArgv(targetDir, "pwned")).status, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Reviews snoozeRow and unsnoozeRow route through runtime cli snooze-update instead of raw shell writes", async () => {
  const cliPayloads = [];
  fake.exec = (cmd, args) => {
    if (args?.[0]?.endsWith("/runtime/cli.mjs") && args[3] === "command") {
      const payload = JSON.parse(args[4]);
      cliPayloads.push(payload);
      const snoozed = payload.set ? { [payload.set.id]: payload.set.entry, "from-glance": { until: Math.round(Date.now() / 1000) + 3600, label: "Glance item" } } : {};
      return { code: 0, stdout: JSON.stringify({ ok: true, snoozed }) };
    }
    return null;
  };
  const inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx); await flush();
  const id = "pr-https://github.com/acme/app/pull/42";
  inbox.snoozeRow(id, "30m", { label: "app #42" }, cx);
  await inbox.snoozeWrite;
  assert.equal(cliPayloads.length, 1);
  assert.equal(cliPayloads[0].action, "snooze-update");
  assert.equal(cliPayloads[0].homeDir, "/home/test");
  assert.equal(cliPayloads[0].set.id, id);
  assert.ok(inbox.snoozed["from-glance"], "merged concurrent Glance snooze is reflected in memory");
  assert.equal(fake.execs.some((e) => e.includes(".snoozed.")), false, "no raw shell snooze write");

  inbox.unsnoozeRow(id, cx);
  await inbox.snoozeWrite;
  assert.equal(cliPayloads.length, 2);
  assert.equal(cliPayloads[1].action, "snooze-update");
  assert.equal(cliPayloads[1].del, id);
});
