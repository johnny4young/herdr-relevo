import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { tempHome } from "./fake/process.mjs";
import { terminalRow } from "../lib/terminals.js";
import { processHost, withLimit } from "../runtime/host.mjs";

const PROMPT = "Review it: 'quotes', $HOME, `ticks`\nand a second line";
const SPACES = { spaces: [{ id: "s1", name: "app", folder: "/w/app", machine: null, tabs: [{ id: "tab", terminals: [{ terminal: "t1", pane: "p1" }, { terminal: "t2", pane: "p2" }] }] }] };

function setup(t, answers = {}) {
  const { home, appHome } = tempHome(t), ran = [];
  mkdirSync(appHome, { recursive: true });
  const runCommand = async (argv, opts) => {
    ran.push(argv);
    const key = argv[0] === "herdr-app" && argv[1] === "do" ? argv[2] : argv.slice(0, 2).join(" ");
    const found = answers[key];
    return { code: 0, stderr: "", ...(typeof found === "function" ? found(argv, opts) : { stdout: JSON.stringify(found ?? (key === "herdr-app ls" ? SPACES : {})) }) };
  };
  return { home, appHome, ran, launches: join(appHome, "relevo-workflow", "launch"), host: processHost({ appHome, home, runCommand }) };
}

test("a tab's command goes through a private file, which Restart runs again: no argument on the way has the prompt", async (t) => {
  const { ran, launches, host } = setup(t, { "tab.new": { space: "s1", tab: "x", terminal: "t9" } });
  assert.equal(await host.openTab({ name: "app", folder: "/w/app", tab: "Reviewer", argv: ["printf", "%s|", PROMPT, ""] }), "t9");
  assert.equal(ran.flat().some((word) => word.includes("Review it")), false);
  const { space, argv } = JSON.parse(ran.find((x) => x[2] === "tab.new")[3]), [name] = readdirSync(launches);
  assert.equal(space, "s1");
  assert.equal(statSync(join(launches, name)).mode & 0o777, 0o600);
  const { rerun } = terminalRow({ address: "t9", state: "live", pid: 1, foreground: { pid: 1, argv: ["/bin/zsh"] }, argv: ["/bin/zsh", "-lic", '"$@"; exec "$0" -li', "/bin/zsh", ...argv] });
  for (const words of [argv, rerun]) assert.equal(spawnSync(words[0], words.slice(1), { encoding: "utf8" }).stdout, `${PROMPT}||`);
});

test("another machine's tab gets the command itself, since it can't read a file here", async (t) => {
  const spaces = [{ id: "s7", name: "api", folder: "/srv/api", machine: "vps", tabs: [] }];
  const { ran, launches, host } = setup(t, { "herdr-app ls": { spaces }, "tab.new": { terminal: "vps/t9" } });
  assert.equal(await host.openTab({ folder: "/srv/api", tab: "x", argv: ["claude", "go on"], space: "s7" }), "vps/t9");
  assert.deepEqual(JSON.parse(ran.at(-1)[3]).argv, ["claude", "go on"]);
  assert.equal(existsSync(launches), false);
  assert.deepEqual([await host.canOpenIn("s7"), await host.canOpenIn("gone")], [true, false]);
});

test("a probe that leaves something holding its output still answers at its limit", async (t) => {
  const { home, appHome } = tempHome(t), host = processHost({ appHome, home }), from = Date.now();
  await assert.rejects(host.probe("sh", ["-c", "sleep 8 & exit 0"], { timeout: 200 }), /sh did not answer/);
  assert.ok(Date.now() - from < 5000);
  assert.equal((await host.probe("printf", ["ok"])).stdout, "ok");
});

test("a tab Herdr refuses leaves no file, and an old one goes once no live terminal has it in its command", async (t) => {
  let live = ["t1", "vps/t2"], readable = false, old, used;
  const { ran, launches, host } = setup(t, { "hc ls": () => ({ stdout: JSON.stringify({ terminals: live.map((address) => ({ address })) }) }),
    "hc get": () => (readable ? { stdout: JSON.stringify({ address: "t1", argv: ["sh", "-c", ". \"$1\"", "sh", used] }) } : { code: 1, stdout: "" }), "tab.new": () => ({ code: 1, stdout: '{"error":"no such space"}' }), "space.new": { terminal: "t9" } });
  await assert.rejects(host.openTab({ name: "app", folder: "/w/app", tab: "x", argv: ["true"] }), /no such space/);
  assert.deepEqual(readdirSync(launches), []);
  [old, used] = ["old.sh", "used.sh"].map((name) => join(launches, name));
  for (const file of [old, used]) { writeFileSync(file, ""); utimesSync(file, 1, 1); }
  assert.equal(await host.openTab({ name: "new", folder: "/w/new", tab: "x", argv: ["true"] }), "t9");
  const left = () => [existsSync(old), existsSync(used)];
  assert.deepEqual(left(), [true, true], "a terminal that can't be read may have either");
  readable = true;
  await host.sweepLaunches();
  assert.deepEqual(left(), [false, true]);
  live = [];
  await host.sweepLaunches();
  assert.deepEqual([left(), readdirSync(launches).length], [[false, false], 1], "the new one is young");
  assert.equal(ran.some((argv) => argv.includes("vps/t2")), false);
});

test("a terminal closes by its own pane, and one that is not in the window closes nothing", async (t) => {
  const { ran, host } = setup(t);
  assert.deepEqual([await host.closePane("t2"), await host.closePane("gone")], [true, false]);
  assert.deepEqual(ran.filter((argv) => argv[1] === "do"), [["herdr-app", "do", "pane.close", '{"pane":"p2"}']]);
});

test("a terminal's status reads the same as in a panel, and one hc doesn't know is null", async (t) => {
  const { host } = setup(t, { "hc get": (argv) => (argv[2] === "t1" ? { stdout: JSON.stringify({ address: "t1", state: "live", cwd: "/w", status: { state: "idle" } }) } : { code: 3, stdout: "" }) });
  assert.equal((await host.record("t1")).status, "idle");
  assert.deepEqual([await host.record("gone"), (await host.look("gone")).agents], [null, []]);
});

test("both CLIs are found in the person's own bin, whatever PATH the app started with", async (t) => {
  const { home, appHome } = tempHome(t), bin = join(home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "herdr-app"), '#!/bin/sh\nprintf "%s %s" "$HERDR_APP_HOME" "$*" > "$(dirname "$0")/said"\necho "{}"\n');
  chmodSync(join(bin, "herdr-app"), 0o755);
  const was = process.env.PATH;
  t.after(() => { process.env.PATH = was; });
  process.env.PATH = "/usr/bin:/bin";
  await processHost({ appHome, home }).app("relevo.outcome-1");
  assert.equal(readFileSync(join(bin, "said"), "utf8"), `${appHome} do relevo.outcome-1`);
});

test("work past its limit is told, and knows it is over", async () => {
  let seen;
  await assert.rejects(withLimit(5, "too long", (over) => { seen = over; return new Promise(() => {}); }), /too long/);
  assert.equal(seen(), true);
  assert.equal(await withLimit(1000, "x", async (over) => over()), false);
});
