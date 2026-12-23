// The runtime's own processes (runtime/handoff.mjs, runtime/open-reviewer.mjs) over the fake app: they run outside any
// view's task, so a view that closes doesn't stop them, and what they save goes to a real folder.
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exec, fake } from "./herdr.mjs";
import { inTask } from "./life.mjs";
import { outcomesFolder } from "../../lib/handoff.js";
import { reviewerOpening } from "../../lib/engine.js";
import { main } from "../../runtime/cli.mjs";
import { takeOutcomes } from "../../runtime/handoff.mjs";
import { openReviewer } from "../../runtime/open-reviewer.mjs";
import { readState, transaction } from "../../runtime/store.mjs";

const ok = (value) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
export const isCli = (args) => /\/runtime\/cli\.mjs$/.test(args?.[0] ?? "");
export const payloadOf = (args) => JSON.parse(args.at(-1));

// A person's home and Relevo's folder in it, gone after the test.
export function tempHome(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "relevo-process-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, appHome: join(home, "app") };
}

// `opens`: the terminal Herdr gives the next tab. Terminals and agents are the fake app's.
export function fakeHost({ home, appHome, opens = "t2", sleep = async () => {} }) {
  const record = async (address) => {
    const agent = fake.agents.find((a) => a.address === address), terminal = fake.terminals.find((k) => k.address === address);
    return agent || terminal ? { address, state: "live", ...terminal, status: agent?.status ?? null } : null;
  };
  return {
    home: () => home, appHome: () => appHome, nodeBin: async () => "node", tabOf: () => null, sleep, record,
    canOpenIn: async () => true, probe: exec,
    exec: async (cmd, args, opts) => {
      if (cmd !== "hc" || args[0] !== "get") return exec(cmd, args, opts);
      const found = await record(args[1]);
      return found ? ok(found) : { code: 3, stdout: "", stderr: '{"error":{"kind":"not_found"}}' };
    },
    look: async (address) => { const k = await record(address); return { terminals: k ? [k] : [], agents: k?.status ? [k] : [] }; },
    read: async (address, lines) => (await exec("hc", ["read", address, "--lines", String(lines)])).stdout,
    keys: (address, keys) => exec("hc", ["keys", address, ...keys]),
    labelled: async (label) => fake.terminals.filter((k) => `relevo.opening=${k.labels?.["relevo.opening"]}` === label),
    openTab: async ({ folder, tab, argv, space = null }) => { fake.runs.push(["tab.new", { space, folder, name: tab, argv }]); return opens; },
    closePane: async (address) => { fake.runs.push(["pane.close", { pane: fake.panes.find((p) => p.terminal === address)?.pane }]); return true; },
    app: async (name) => { fake.runs.push([name]); },
  };
}

// Answers `fake.exec` for the actions given: each is a process, whose answer reaches the view only while it is open.
export function withProcesses(own, appHome, inner = () => null) {
  const actions = { "handoff-outcomes": async ({ id }) => takeOutcomes(appHome, id), ...own };
  return (cmd, args, opts) => {
    if (isCli(args) && actions[payloadOf(args).action]) {
      return inTask(undefined, () => Promise.resolve().then(() => actions[payloadOf(args).action](payloadOf(args))).then(
        (result) => ok({ result }), (error) => ({ code: 1, stdout: JSON.stringify({ error: error.message }), stderr: "" })));
    }
    // The outcome files are real.
    if (args?.at(-1)?.startsWith?.(outcomesFolder(appHome))) {
      const r = spawnSync(cmd, args, { encoding: "utf8" });
      return { code: r.status, stdout: r.stdout, stderr: r.stderr };
    }
    return inner(cmd, args, opts);
  };
}

// A run saved in `appHome` whose reviewer opens late, and the real process that opens it. `answer(payload)`: what the
// coordinator gives instead of its own answer, if anything.
export function lateRun(appHome, more = {}) {
  const task = { id: "t1", goalId: "g1", title: "Late review", criteria: "Works", root: "/w/run", state: "needs_review", waitsFor: "Opening its reviewer", revision: "r1",
    executor: { address: "w1", label: "Team" }, reviewer: null, reviewLater: { account: "codex", label: "Codex" }, worktree: { path: "/w/run", branch: "run/feat-x" },
    attempts: [{ id: "a1", role: "executor", state: "completed" }], decisions: [], messages: [], evidence: [], dependsOn: [], checks: [], checksResult: [], maxRounds: 3, ...more };
  transaction(appHome, (doc) => { doc.tasks.push(task); });
  return () => readState(appHome).tasks[0];
}
export function openLate({ appHome, host, answer = () => null, ...options }) {
  const deps = { ensureEngine: async () => {}, engineRunning: () => true };
  const command = async (payload) => answer(payload) ?? main(["--home", appHome, "command", JSON.stringify(payload)], deps);
  return openReviewer({ home: appHome, taskId: "t1", opening: reviewerOpening(readState(appHome).tasks[0]), host, command, ...options });
}
