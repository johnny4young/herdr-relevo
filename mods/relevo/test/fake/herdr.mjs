// The app's API over state a test sets. Unknown exec calls succeed with no output.
import { spawnSync } from "node:child_process";
import { URL, fileURLToPath } from "node:url";
import { hostCall, inTask } from "./life.mjs";
import { STAGE_ENTRY_SCRIPT } from "../../lib/deletion-log.js";
import { deleteBranchAction, forgetWorktreeAction, removeWorktreeAction } from "../../runtime/remove.mjs";
import { FIND, FORMAT, HOOKS, PRELUDE, SANDBOX } from "../../lib/trusted-git.js";
import { unsandboxed } from "./sandbox.mjs";
import { prAnswer } from "./github.mjs";

const FORGET_FAKE = 'for a in "$1"/*/; do [ "$(cat "$a/gitdir" 2>/dev/null)" = "$2" ] && exec rm -rf "${a%/}"; done; echo "git has no record of it" >&2; exit 1';
let stageSeq = 0;

// This machine's git, found once: the sandbox remembers it for every test after. Without sandbox-exec (Linux, or
// RELEVO_TEST_NO_SANDBOX) git runs unwrapped even for real-git tests, and the sandbox's own tests skip.
const real = process.env.RELEVO_TEST_NO_SANDBOX ? { status: 97 } : spawnSync("sh", ["-c", FIND], { encoding: "utf8" });
export const SANDBOXED = real.status === 0;
const FOUND = SANDBOXED ? real : { status: 0, stdout: "/usr/bin/git\n/usr/libexec/git-core\n", stderr: "" };

const never = new Promise(() => {});
const blank = () => ({
  agents: [], terminals: [], panes: [], spaces: [], layout: { id: "root", children: [] }, focused: null, props: {},
  window: { platform: "macos", titlebar: "none", active: true }, stored: {}, files: {},
  read: null, write: null, exec: () => null, execs: [], runs: [], notices: [], overlays: [], closedOverlays: [], orders: [], badges: [], folderChanges: new Map(), folderWaits: new Map(), cancelledWatches: [], sharedWrites: [], sharedReads: {},
  reads: { panes: 0, terminals: 0 }, whole: false, home: null, codexSandbox: null, codexConfigCheck: null,
});

export const fake = blank();
export let terminalRows = undefined;
export let layoutOptions = undefined;
export function setFakeCap(name, fn) {
  if (name === "terminalRows") terminalRows = fn;
  else if (name === "layoutOptions") layoutOptions = fn;
  else throw Error(`Unknown fake capability: ${name}`);
}
export const resetFake = () => {
  terminalRows = undefined;
  layoutOptions = undefined;
  return Object.assign(fake, blank());
};
// Git and hc calls made so far, as "cmd arg arg".
export const calls = (pattern) => fake.execs.filter((line) => pattern.test(line));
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
export const settings = () => ({ zoom: 1 });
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
  if ((fake.files[path] ?? null) !== expected) throw Error(`${path} changed`);
  fake.files[path] = body;
});
// A test sees git as if no sandbox were there; one that runs real git sets `fake.whole` to sandbox it too.
export const exec = hostCall(async (cmd, args = [], options = {}) => {
  if (cmd === "sh" && args[1] === FIND) return { code: FOUND.status, stdout: FOUND.stdout, stderr: FOUND.stderr };
  if (!fake.whole) {
    if (cmd === "sh" && args[1] === STAGE_ENTRY_SCRIPT) {
      const path = `/tmp/relevo-del.fake-${++stageSeq}/entry.json`;
      fake.files[path] = "";
      return { code: 0, stdout: path, stderr: "" };
    }
    if (args[0] === `${appHome()}/mods/relevo/runtime/cli.mjs` && args[3] === "command") {
      let payload = null;
      try { payload = JSON.parse(args[4]); } catch { payload = null; }
      const actions = { "remove-worktree": removeWorktreeAction, "forget-worktree": forgetWorktreeAction, "delete-branch": deleteBranchAction };
      const runAction = actions[payload?.action];
      if (runAction) {
        const fail = (r, fallback) => Object.assign(Error(String(r?.stderr ?? "").trim() || fallback), { code: r?.code ?? 1, stdout: r?.stdout ?? "", stderr: String(r?.stderr ?? "") });
        const fakeDeps = {
          readEntry(file) {
            const raw = fake.files[file];
            if (typeof raw !== "string") return null;
            try {
              const parsed = JSON.parse(raw);
              return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? JSON.stringify(parsed) : null;
            } catch {
              return null;
            }
          },
          dropEntry(file) { delete fake.files[file]; },
          sweepEntries() {},
          async removeWorktree(main, wtPath, { force, timeout }) {
            const r = await exec("git", ["worktree", "remove", ...(force ? ["--force"] : []), wtPath], { cwd: main, timeout });
            if (r.code !== 0) throw fail(r, "git worktree remove failed");
            return { realPath: wtPath };
          },
          async forgetRecord(main, wtPath) {
            const common = await exec("git", ["-C", main, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
            if (common.code !== 0) throw Error("could not read the repo");
            const r = await exec("sh", ["-c", FORGET_FAKE, "sh", `${common.stdout.trim()}/worktrees`, `${wtPath}/.git`]);
            if (r.code !== 0) throw fail(r, "could not forget it");
          },
          async appendLog(logRoot, line) {
            try {
              const r = await exec("sh", ["-c", 'umask 077; mkdir -p "$1" && printf "%s\\n" "$2" >> "$1/deletions.log"', "sh", logRoot, line]);
              return r.code === 0;
            } catch {
              return false;
            }
          },
          async removeParent(wtPath) {
            await exec("rmdir", [wtPath.split("/").slice(0, -1).join("/")]);
          },
          async git(main, gitArgs) {
            const r = await exec("git", ["-C", main, ...gitArgs]);
            if (r.code !== 0) throw fail(r, `git ${gitArgs[0]} failed`);
            return r;
          },
        };
        const res = await inTask(undefined, () => runAction(payload, fakeDeps));
        return { code: res.ok ? 0 : 1, stdout: `${JSON.stringify(res)}\n`, stderr: "" };
      }
    }
  }
  const unwrap = !fake.whole || !SANDBOXED;
  if (unwrap && cmd === SANDBOX) {
    [cmd, ...args] = unsandboxed(cmd, args);
    // What the sandbox asks for itself: an ordinary repository with no hooks.
    if ([FORMAT, HOOKS].some((q) => q.join(" ") === args.join(" "))) return { code: 0, stdout: "", stderr: "" };
  }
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
