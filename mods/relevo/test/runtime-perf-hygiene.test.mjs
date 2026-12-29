// What Relevo runs in the background, and the leftovers of ended agents.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fake, resetFake } from "./fake/herdr.mjs";
import { parseNetstatListening } from "../lib/terminals.js";
import { UNUSED, endedShells, offeredShells } from "../lib/ended-shells.js";
import { parseNativeHealth } from "../lib/machine-health.js";
import { isEphemeralAgentWorktree } from "../lib/trees.js";
import { spaceFor } from "../lib/launch.js";

const { AliveWatch, ALIVE } = await import("../alive.js");
const { MachineWatch, MACHINE_HEALTH, NATIVE_HEALTH_SCRIPT } = await import("../machine-watch.js");
const { ElsewhereWatch, AGENTS_MARK } = await import("../elsewhere.js");
const { scanWorktrees } = await import("../worktrees.js");

beforeEach(() => resetFake());

const NETSTAT = "Proto Recv-Q Send-Q  Local Address  Foreign Address  (state)  rxbytes  txbytes  rhiwat  shiwat  process:pid  state  options";

test("parseNetstatListening extracts IPv4, IPv6, and spaced process:pid LISTEN sockets", () => {
  const sample = [
    "Active Internet connections (including servers)",
    "Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)          rxbytes      txbytes  rhiwat  shiwat          process:pid    state",
    "tcp4       0      0  127.0.0.1.3000         *.*                    LISTEN                 0            0  131072  131072             node:1234  00100 00000006",
    "tcp6       0      0  ::1.5173               *.*                    LISTEN                 0            0  131072  131072    Google Chrome:2345  00100 00000006",
    "tcp4       0      0  *.8080                 *.*                    LISTEN                 0            0  131072  131072              3456      00100 00000006",
    "tcp4       0      0  127.0.0.1.3000         *.*                    LISTEN                 0            0  131072  131072             node:1234  00100 00000006",
    "tcp4       0      0  192.168.1.5.54321      1.2.3.4.443            ESTABLISHED         1234         5678  131072  131072             curl:9999  00102 00000008",
  ].join("\n");
  assert.deepEqual(parseNetstatListening(sample), [
    { pid: 1234, port: 3000 },
    { pid: 2345, port: 5173 },
    { pid: 3456, port: 8080 },
  ]);
});

test("AliveWatch prefers netstat over lsof, skips finished dead terminals, and skips lsof -d cwd when no strays exist", async () => {
  fake.window = { ...fake.window, active: true };
  fake.terminals = [
    { address: "t-live", state: "live", argv: ["/bin/zsh", "-l"], pid: 710, foreground: { pid: 720, name: "node", argv: ["node", "dev.js"], cwd: "/w/app" }, cwd: "/w/app", labels: { "herdr.space": "sp1" }, created_ms: Date.now() },
    { address: "t-done", state: "finished", exit_code: 0, argv: ["/bin/zsh"], pid: 810, cwd: "/w/old", labels: { "herdr.space": "sp1" }, created_ms: Date.now() - 10000 },
  ];
  const ran = [];
  fake.exec = (cmd, args) => {
    ran.push([cmd, args.join(" ")]);
    if (cmd === "netstat") {
      return {
        code: 0,
        stdout: `${NETSTAT}\ntcp4 0 0 127.0.0.1.3000 *.* LISTEN 0 0 131072 131072 node:720 00100\n`,
      };
    }
    if (cmd === "ps") return { code: 0, stdout: "  710     1 -zsh\n  720   710 node\n" };
    return null;
  };
  const watch = new AliveWatch();
  await watch.tick();
  assert.equal(ran.some(([c]) => c === "lsof"), false, "no lsof spawned when netstat succeeds and no stray servers exist");
  assert.deepEqual(fake.stored[ALIVE].terminals.map((r) => [r.address, r.ports]), [["t-live", [3000]]]);
});

test("the columns of older macOS versions are not read as a process", () => {
  const row = "tcp4 0 0 127.0.0.1.3000 *.* LISTEN";
  for (const [head, rest] of [["rhiwat shiwat pid epid state options", "131072 131072 1234 0 00100 00000006 00000000032b19f1"],
    ["rxbytes txbytes rhiwat shiwat pid epid state options", "0 0 131072 131072 1234 0 00100 00000006 00000000032b19f1"]]) {
    assert.deepEqual(parseNetstatListening(`Proto Recv-Q Send-Q Local Address Foreign Address (state) ${head}\n${row} ${rest}`), []);
  }
});

test("a port whose opener is gone belongs to the process that serves it now", async () => {
  fake.window = { ...fake.window, active: true };
  fake.terminals = [{ address: "t1", state: "live", argv: ["./serve"], pid: 720, labels: {}, created_ms: Date.now() }];
  fake.exec = (cmd) => ({
    netstat: { code: 0, stdout: `${NETSTAT}\ntcp4 0 0 127.0.0.1.3000 *.* LISTEN 0 0 131072 131072 serve:721 00100\n` },
    lsof: { code: 0, stdout: "p722\nn*:3000\n" },
    ps: { code: 0, stdout: "  720     1 serve\n  722   720 serve\n" },
  })[cmd] ?? null;
  await new AliveWatch().tick();
  assert.deepEqual(fake.stored[ALIVE].terminals.map((r) => r.ports), [[3000]]);
});

test("AliveWatch asks lsof when netstat prints another system's format", async () => {
  fake.window = { ...fake.window, active: true };
  fake.terminals = [{ address: "t1", state: "live", argv: ["node", "dev.js"], pid: 720, labels: {}, created_ms: Date.now() }];
  fake.exec = (cmd) => {
    if (cmd === "netstat") return { code: 0, stdout: "Active Internet connections (servers and established)\ntcp 0 0 127.0.0.1:3000 0.0.0.0:* LISTEN off (0.00/0/0)\n" };
    if (cmd === "lsof") return { code: 0, stdout: "p720\nn*:3000\n" };
    return cmd === "ps" ? { code: 0, stdout: "  720     1 node\n" } : null;
  };
  await new AliveWatch().tick();
  assert.deepEqual(fake.stored[ALIVE].terminals.map((r) => r.ports), [[3000]]);
});

test("the machine sample reads this machine, whatever its decimal comma", () => {
  const r = spawnSync("sh", ["-c", NATIVE_HEALTH_SCRIPT, "sh", os.homedir()], { encoding: "utf8", env: { ...process.env, LC_ALL: "es_ES.UTF-8" } });
  assert.doesNotMatch(r.stdout, /\d,\d/);
  const h = parseNativeHealth(r.stdout);
  assert.ok(h.cores >= 1 && h.memory > 0 && h.disk > 0, JSON.stringify(h));
});

test("parseNativeHealth parses macOS sysctl+df and Linux /proc+df outputs", () => {
  const mac = parseNativeHealth([
    "---OS---",
    "Darwin",
    "---SYSCTL---",
    "{ 12.00 8.50 6.20 }",
    "10",
    String(16 * 1024 ** 3),
    "35",
    "---DF---",
    "Filesystem 1024-blocks Used Available Capacity Mounted on",
    "/dev/disk3s1s1 1000 840 160 84% /",
  ].join("\n"), 5000);
  assert.deepEqual(mac, { cores: 10, load: 12, cpu: 120, memory: 65, disk: 84, at: 5000 });

  const linux = parseNativeHealth([
    "---OS---",
    "Linux",
    "---LOAD---",
    "2.00 1.50 1.00 1/200 1234",
    "---CORES---",
    "4",
    "---MEMINFO---",
    "MemTotal:       10000000 kB",
    "MemAvailable:    2000000 kB",
    "---DF---",
    "/dev/sda1 1000 910 90 91% /",
  ].join("\n"), 6000);
  assert.deepEqual(linux, { cores: 4, load: 2, cpu: 50, memory: 80, disk: 91, at: 6000 });
});

test("MachineWatch.tickHealth reads native shell health output without booting Node.js", async () => {
  const watch = new MachineWatch();
  fake.exec = (cmd) => {
    assert.equal(cmd, "sh");
    return {
      code: 0,
      stdout: [
        "---OS---", "Darwin",
        "---SYSCTL---", "{ 10.00 5.00 4.00 }", "8", String(16 * 1024 ** 3), "12",
        "---DF---", "/dev/disk3 100 50 50 50% /",
      ].join("\n"),
    };
  };
  await watch.tickHealth(50000);
  assert.equal(fake.stored[MACHINE_HEALTH].local.level, "busy");
  assert.equal(fake.stored[MACHINE_HEALTH].local.label, "RAM 88%");
});

test("isEphemeralAgentWorktree filters Claude Code and Antigravity scratch worktrees without hiding user worktrees", async () => {
  assert.equal(isEphemeralAgentWorktree("/private/tmp/claude-501/s/abc/worktree", "/home/test"), true);
  assert.equal(isEphemeralAgentWorktree("/tmp/claude-501/wt", "/home/test"), true);
  assert.equal(isEphemeralAgentWorktree("/home/test/.gemini/antigravity/brain/uuid/wt", "/home/test"), true);
  assert.equal(isEphemeralAgentWorktree("/home/test/.gemini/antigravity-cli/brain/uuid/wt", "/home/test"), true);
  assert.equal(isEphemeralAgentWorktree("/var/folders/ab/cd/T/claude-501/wt", "/home/test"), true);
  assert.equal(isEphemeralAgentWorktree("/home/test/.herdr/worktrees/app/feat", "/home/test"), false);
  assert.equal(isEphemeralAgentWorktree("/private/var/folders/ab/cd/T/claude-501/wt", "/home/test"), true);
  assert.equal(isEphemeralAgentWorktree("/tmp/y", "/home/test"), false);

  const main = "/home/test/code/app";
  fake.exec = (cmd, args) => {
    if (cmd === "sh" && args[1].includes("worktree list")) {
      return {
        stdout: [
          `worktree ${main}`, "",
          "worktree /private/tmp/claude-501/s/1/wt", "branch refs/heads/tmp-1", "",
          "worktree /home/test/.gemini/antigravity/brain/conv/wt", "branch refs/heads/tmp-2", "",
          "worktree /private/tmp/claude-501/s/2/gone", "branch refs/heads/tmp-3", "prunable gitdir file points to non-existent location", "",
          "worktree /home/test/.herdr/worktrees/app/real", "branch refs/heads/feat", "",
        ].map((l) => `${main}\t${l}`).join("\n"),
      };
    }
    return { stdout: "" };
  };
  const list = await scanWorktrees(true);
  assert.deepEqual(list.map((w) => [w.path, w.gone]).sort(), [["/home/test/.herdr/worktrees/app/real", null], ["/private/tmp/claude-501/s/2/gone", "folder is gone"]]);
  assert.equal((await scanWorktrees(true, { scratch: true })).length, 4);
});

const NOW = 2_000_000_000_000, ENDED = NOW / 1000 - 90;
const shell = (address, over = {}) => ({ address, state: "live", argv: ["/bin/zsh", "-l"], pid: 10, foreground: { pid: 10 }, labels: { "agent.ended": String(ENDED) }, ...over });

test("a shell counts as left by an ended session only while idle, for over a minute, with no terminal of its own alive", () => {
  const terms = [
    shell("rests"),
    shell("recent", { labels: { "agent.ended": String(NOW / 1000 - 10) } }),
    shell("unmarked", { labels: {} }),
    shell("vim", { foreground: { pid: 99 } }),
    shell("over", { state: "finished" }),
    shell("vps/t1"),
    shell("server"), shell("web", { parent: "server", labels: {} }),
    shell("deep"), shell("mid", { parent: "deep", state: "finished" }), shell("leaf", { parent: "mid", labels: {} }),
    shell("done"), shell("job", { parent: "done", state: "finished" }),
  ];
  assert.deepEqual(endedShells(terms, NOW).map((k) => k.address), ["rests", "done"]);
  const alive = { terminals: ["rests", "done", "vim"].map((address) => ({ address, exitedAgent: true })) };
  assert.deepEqual(offeredShells(alive, terms, null, NOW).map((k) => k.address), ["rests", "done"]);
  assert.deepEqual(offeredShells(alive, terms, { terminal: "rests", shown: null }, NOW).map((k) => k.address), ["done"]);
  assert.deepEqual(offeredShells(alive, terms, { terminal: "x", shown: "done" }, NOW).map((k) => k.address), ["rests"]);
  assert.deepEqual(offeredShells(null, terms, null, NOW), []);
});

test("a shell typed in since its session ended, or with a job in the background, is in use", () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "relevo-ended-"));
  const tool = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  // 10 rests, 11 was typed in at 200, 12 has a job, 13 is gone, 14's processes can't be read.
  tool("ps", 'eval "p=\\${$#}"; [ "$p" = 13 ] || echo "ttys0$p"');
  tool("pgrep", 'case "$2" in 12) echo 999 ;; 14) exit 3 ;; *) exit 1 ;; esac');
  try {
    // Verify both GNU stat (-c %X) and BSD/macOS stat (-f %a, rejecting -c).
    for (const statBody of [
      '[ "$1" = "-c" ] && [ "$2" = "%X" ] || exit 1; case "$3" in /dev/ttys011) echo 200 ;; *) echo 100 ;; esac',
      '[ "$1" = "-f" ] && [ "$2" = "%a" ] || exit 1; case "$3" in /dev/ttys011) echo 200 ;; *) echo 100 ;; esac',
    ]) {
      tool("stat", statBody);
      const r = spawnSync("bash", ["-c", UNUSED, "bash", ...[10, 11, 12, 13, 14].map((pid) => `t${pid}:${pid}:105`)],
        { encoding: "utf8", env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` } });
      assert.equal(r.stdout, "t10\n");
    }
  } finally { fs.rmSync(bin, { recursive: true, force: true }); }
});

test("the watch publishes the shells an ended session left unused", async () => {
  fake.window = { ...fake.window, active: true };
  fake.terminals = [shell("t1", { labels: { "agent.ended": "1700000000" } }), shell("t2", { labels: { "agent.ended": "1700000000" } })];
  fake.exec = (cmd) => ({ code: 0, stdout: { bash: "t1\n", ps: "  10     1 -zsh\n" }[cmd] ?? "" });
  await new AliveWatch().tick();
  assert.deepEqual(fake.stored[ALIVE].terminals.map((r) => [r.address, r.exitedAgent]), [["t1", true]]);
});

test("spaceFor normalizes trailing slashes when matching local spaces", () => {
  const list = [{ id: "sp1", name: "relevo", folder: "/w/relevo/", machine: null }];
  assert.equal(spaceFor(list, { name: "relevo", folder: "/w/relevo" })?.id, "sp1");
  assert.equal(spaceFor(list, { name: "other", folder: "/w/relevo///" })?.id, "sp1");
});

test("ElsewhereWatch.pollBg skips startup and periodic claude agents calls when an account has zero job files", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_900_000_000_000 });
  const asked = [];
  fake.exec = (cmd, args) => {
    if (cmd === "/usr/bin/env") {
      asked.push(args.join(" "));
      return { code: 0, stdout: `${AGENTS_MARK}\n[]`, stderr: "" };
    }
    if (cmd === "sh" && args[1]?.includes("/jobs/")) return { code: 0, stdout: "end\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  fake.files["/home/test/.local/state/relevo/elsewhere/.bg-dirty"] = "1-1\n";
  const watch = new ElsewhereWatch();
  await watch.pollBg();
  await watch.checkDirty();
  assert.deepEqual(asked, [], "zero job files on startup skips spawning claude agents");
  t.mock.timers.tick(15 * 60_000);
  await watch.pollBg();
  assert.deepEqual(asked, [], "still skipped after 15 min when zero job files and empty cache");
});
