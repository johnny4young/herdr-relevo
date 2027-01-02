// The app's API over state a test sets. Unknown exec calls succeed with no output.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { URL, fileURLToPath } from "node:url";
import { hostCall, inTask } from "./life.mjs";
import { GIT_ENV_UNSET, OFFLINE } from "../../lib/git.js";
const ENV_PREFIX = new Set([...OFFLINE, ...GIT_ENV_UNSET]);
import { STAGE, removals } from "../../lib/removal.js";
import { FIND, FORMAT, HOOKS, PRELUDE, SANDBOX } from "../../lib/trusted-git.js";
import { unsandboxed } from "./sandbox.mjs";
import { prAnswer } from "./github.mjs";

// This machine's git, found once: the sandbox remembers it for every test after. Without sandbox-exec (Linux, or
// RELEVO_TEST_NO_SANDBOX) git runs unwrapped even for real-git tests, and the sandbox's own tests skip.
const real = process.env.RELEVO_TEST_NO_SANDBOX ? { status: 97 } : spawnSync("sh", ["-c", FIND], { encoding: "utf8" });
export const SANDBOXED = real.status === 0;
const FOUND = SANDBOXED ? real : { status: 0, stdout: "/usr/bin/git\n/usr/libexec/git-core\n", stderr: "" };

const never = new Promise(() => {});
const blank = () => ({
  agents: [], terminals: [], panes: [], spaces: [], layout: { id: "root", children: [] }, focused: null, props: {},
  window: { platform: "macos", titlebar: "none", active: true }, settings: { zoom: 1 }, stored: {}, files: {},
  read: null, write: null, exec: () => null, execs: [], runs: [], notices: [], overlays: [], closedOverlays: [], orders: [], badges: [], folderChanges: new Map(), folderWaits: new Map(), cancelledWatches: [], sharedWrites: [], sharedReads: {},
  reads: { panes: 0, terminals: 0 }, whole: false, home: null, codexSandbox: null, codexConfigCheck: null,
});

export const fake = blank();
export let terminalRows = undefined;
export let layoutOptions = undefined;
export let systemNotify = undefined;
export let withdrawSystemNotification = undefined;
export let nextSystemNotificationClick = undefined;
export function setFakeCap(name, fn) {
  if (name === "terminalRows") terminalRows = fn;
  else if (name === "layoutOptions") layoutOptions = fn;
  else if (name === "systemNotify") systemNotify = fn;
  else if (name === "withdrawSystemNotification") withdrawSystemNotification = fn;
  else if (name === "nextSystemNotificationClick") nextSystemNotificationClick = fn ? hostCall(fn) : undefined;
  else throw Error(`Unknown fake capability: ${name}`);
}
export const resetFake = () => {
  terminalRows = undefined;
  layoutOptions = undefined;
  systemNotify = undefined;
  withdrawSystemNotification = undefined;
  nextSystemNotificationClick = undefined;
  return Object.assign(fake, blank());
};
// Git and hc calls made so far, as "cmd arg arg".
export const calls = (pattern) => fake.execs.filter((line) => pattern.test(line));
// The lines written to deletions.log, each from the private file it came in.
export const logged = () => calls(/deletions\.log/).map((line) => JSON.parse(fake.files[line.split(" ").at(-1)]));
export function changeFolder(path, changed) {
  const waiting = fake.folderWaits.get(path);
  if (waiting) {
    fake.folderWaits.delete(path);
    waiting(changed);
  } else fake.folderChanges.set(path, changed);
}
export const watched = () => [...fake.folderWaits.keys()];

const palette = new Proxy({}, { get: (_t, name) => (typeof name === "string" ? `#${name}` : undefined) });

export const agents = () => fake.agents;
export const terminals = () => { fake.reads.terminals++; return fake.terminals; };
export const panes = () => { fake.reads.panes++; return fake.panes; };
export const spaces = () => fake.spaces;
export const layout = () => fake.layout;
export const focused = () => fake.focused;
export const props = () => fake.props;
export const window = () => fake.window;
export const theme = () => palette;
export const settings = () => fake.settings ?? { zoom: 1 };
export const home = () => fake.home ?? "/home/test";
export const appHome = () => fake.appHome ?? "/home/test/.config/herdr-app";
// The runtime CLI a mod starts in the app folder, as this checkout's: a real-git test runs it for real.
const CLI = fileURLToPath(new URL("../../runtime/cli.mjs", import.meta.url));
export const runtimeCli = (cmd, args) => (args?.[0] === `${appHome()}/mods/relevo/runtime/cli.mjs` ? [process.execPath, [CLI, ...args.slice(1)]] : [cmd, args]);
const CONFIG_CHECK = fileURLToPath(new URL("../../runtime/codex-config-check.mjs", import.meta.url));
export const codexConfigCheckCli = (cmd, args) => (args?.[0] === `${appHome()}/mods/relevo/runtime/codex-config-check.mjs` ? [process.execPath, [CONFIG_CHECK, ...args.slice(1)]] : [cmd, args]);
export const checking = () => fake.checking === true;
export const shared = (key) => { fake.sharedReads[key] = (fake.sharedReads[key] ?? 0) + 1; return fake.stored[key]; };
export const setShared = (key, value) => { fake.stored[key] = value; fake.sharedWrites.push(key); return null; };
export const run = (name, args) => { fake.runs.push([name, args]); };
export const notify = (notice) => { fake.notices.push(notice); };
export const openOverlay = (overlay) => { fake.overlays.push(overlay); };
export const closeOverlay = (id) => { fake.closedOverlays.push(id); };
export const playSound = () => {};
export const setBadge = (text) => { fake.badges.push(text); return null; };
export const pickFolder = hostCall(async () => fake.picked ?? null);
export const pickFiles = hostCall(async () => fake.pickedFiles ?? null);
export const machines = () => fake.machines ?? [];
export const hc = hostCall(async () => ({ code: 0, stdout: "", stderr: "" }));
export const setAgentOrder = (order) => { fake.orders.push(order); return null; };
export const nextCommand = hostCall(() => never);
export const readTextFile = hostCall(async (path) => (fake.read ? fake.read(path) : fake.files[path] ?? null));
export const writeTextFile = hostCall(async (path, body, expected) => {
  // Herdr replaces a file only when it still says what the caller last read; null is one that isn't there.
  if (expected === undefined) throw Error(`writeTextFile without what ${path} says now`);
  if (fake.write) return fake.write(path, body, expected);
  // The private file a real-git test just made for deletions.log.
  if (fake.whole && /\/\.deletion\.\w+$/.test(path)) return writeFileSync(path, body);
  if ((fake.files[path] ?? null) !== expected) throw Error(`${path} changed`);
  fake.files[path] = body;
});
// A test sees git as if no sandbox were there; one that runs real git sets `fake.whole` to sandbox it too.
export const exec = hostCall(async (cmd, args = [], options = {}) => {
  if (cmd === "sh" && args[1] === FIND) return { code: FOUND.status, stdout: FOUND.stdout, stderr: FOUND.stderr };
  // The runtime's removal is a process of its own: it goes on here when the view that asked closes.
  if (args[0] === `${appHome()}/mods/relevo/runtime/cli.mjs` && args.at(-1).startsWith('{"action":"remove",')) {
    fake.execs.push([cmd, ...args].join(" "));
    return inTask(undefined, () => removals(exec).remove(JSON.parse(args.at(-1))))
      .then((out) => ({ code: 0, stdout: JSON.stringify(out), stderr: "" }), (e) => ({ code: 1, stdout: JSON.stringify({ error: e.message }), stderr: "" }));
  }
  if (!fake.whole && args[1] === STAGE) {
    const path = `${args[3]}/.deletion.${Object.keys(fake.files).length}`;
    fake.files[path] = "";
    return { code: 0, stdout: `${path}\n`, stderr: "" };
  }
  const unwrap = !fake.whole || !SANDBOXED;
  if (unwrap && cmd === SANDBOX) {
    [cmd, ...args] = unsandboxed(cmd, args);
    // What the sandbox asks for itself: an ordinary repository with no hooks.
    if ([FORMAT, HOOKS].some((q) => q.join(" ") === args.join(" "))) return { code: 0, stdout: "", stderr: "" };
  }
  // Nor does it see what keeps a read from fetching a missing object or inheriting GIT_* overrides.
  const own = cmd === "env" ? args.findIndex((a) => !ENV_PREFIX.has(a)) : 0;
  if (!fake.whole && own > 0 && args[own] === "git") [cmd, args] = ["git", args.slice(own + 1)];
  let body = null;
  if (unwrap && cmd === "sh" && args[1]?.startsWith(PRELUDE)) {
    const writes = Number(args[7]);
    body = args[1].slice(PRELUDE.length);
    args = body === 'git "$@"' ? args.slice(8 + writes) : ["-c", body, "sh", ...args.slice(8 + writes)];
    if (body === 'git "$@"') cmd = "git";
  }
  fake.execs.push([cmd, ...args].join(" "));
  // `codex sandbox` holds unless a test answers for it.
  if (args.includes("sandbox") && args.includes("-P")) return fake.codexSandbox ? fake.codexSandbox(cmd, args, options) : { code: 0, stdout: "relevo-sandbox: ok\n", stderr: "" };
  if (args[0]?.endsWith("/codex-config-check.mjs")) {
    if (fake.codexConfigCheck) return fake.codexConfigCheck(cmd, args, options);
    const trustMatches = [...args.join(" ").matchAll(/trust_level\s*=\s*"(trusted|untrusted)"/g)];
    const trustLevel = trustMatches.at(-1)?.[1] ?? "untrusted";
    return { code: 0, stdout: `${JSON.stringify({ trustLevel, layers: [] })}\n`, stderr: "" };
  }
  if (body && cmd === "sh") args = ["-c", `writable() { :; }; ${body}`, ...args.slice(2)];
  const answer = { code: 0, stdout: "", stderr: "", ...(await fake.exec(cmd, args, options)) };
  return cmd === "gh" ? prAnswer(args, answer) : answer;
});
export const watchFolder = hostCall((path) => {
  const ready = fake.folderChanges.get(path);
  if (ready) {
    fake.folderChanges.delete(path);
    return Promise.resolve(ready);
  }
  let done;
  const pending = new Promise((resolve) => { done = resolve; fake.folderWaits.set(path, resolve); });
  // As Herdr: cancel() resolves with [] and gives the watch back.
  pending.cancel = () => { fake.cancelledWatches.push(path); if (fake.folderWaits.get(path) === done) fake.folderWaits.delete(path); done([]); };
  return pending;
});
