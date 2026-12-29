// A worktree run between Start and its task: what it waits on, shared so Runs can show it wherever the person is.
import { agents, appHome, exec, panes, readTextFile, spaces, terminals } from "herdr";
import { openInFolder } from "./accounts.js";
import { trustKeys, waitForAgent as waitFor } from "./lib/agent-wait.js";
import { reportsFolderOf } from "./lib/launch.js";
import { CHECK_FILES, detectChecks } from "./lib/run-checks.js";
import { readTerminalTail } from "./terminal-io.js";
import { checkReviewerSandbox } from "./reviewer-sandbox.js";

export const RUN_LAUNCH = "relevo.runs.launch";

// The steps of a start, as Runs draws them: done, the one running, or waiting; `ask` when an agent waits on a question.
export const launchSteps = (labels, at, ask = false) => labels.map(([label, note], i) => ({ label, note, state: i < at ? "done" : i === at ? (ask ? "ask" : "run") : "wait" }));

export { OPENING_LABEL, REVIEWER_SESSION_LABEL, labelledArgv, markedArgv, ownFolderKeys, restrictedFolderKeys, reviewerLabels, trustKeys } from "./lib/agent-wait.js";
export { runTab } from "./lib/launch.js";
export const reportsFolder = () => reportsFolderOf(appHome());

// Answers yes only while the terminal still shows the question: a key sent to an agent that already started would type.
// A reviewer's checkout may have changed since it was checked, so it is checked again as trusted; throws if that fails.
export async function answerTrust({ address, reviewer = null }) {
  if (reviewer) await checkReviewerSandbox(reviewer.key, reviewer.args, reviewer.root, undefined, { afterTrust: true });
  const keys = trustKeys(await readTerminalTail(address, 0));
  if (keys) await exec("hc", ["keys", address, ...keys]).catch(() => null);
  return Boolean(keys);
}

const tabOf = (address) => {
  const tab = panes().find((pane) => pane.terminal === address)?.tab;
  return spaces().flatMap((space) => space.tabs ?? []).find((item) => item.id === tab)?.name ?? null;
};

const terminalRecord = async (address) => {
  const r = await exec("hc", ["get", address, "--json"]).catch(() => null);
  try { return JSON.parse(r.stdout); } catch { return null; }
};

export const openAddresses = () => new Set([...agents(), ...terminals()].map((item) => item.address));

const host = {
  appHome, tabOf,
  look: () => ({ agents: agents(), terminals: terminals() }),
  record: terminalRecord,
  read: readTerminalTail,
  keys: (address, keys) => exec("hc", ["keys", address, ...keys]).catch(() => null),
};
export const waitForAgent = ({ cx, ...wait }) => waitFor({ ...host, sleep: (ms) => cx.sleep(ms) }, wait);

// Opens an agent in its own tab and waits until it can take work. `fresh`: the folder was in use before, so an agent
// already there is not the one opened here.
export async function openAgent({ name, argv, fresh = false, ...wait }) {
  const known = fresh ? openAddresses() : new Set();
  openInFolder({ name, folder: wait.folder, tab: wait.tab, argv });
  return waitForAgent({ ...wait, known });
}

// Files whose text decides the command; for the others being there is enough.
const READ_CHECK_FILES = new Set(["package.json", "pyproject.toml", "Makefile"]);

// The test commands a repository declares: one shell call to see which files are there, then the few that are read.
export async function repoChecks(root) {
  const listed = await exec("sh", ["-c", 'for f; do [ -e "$f" ] && printf "%s\\n" "$f"; done', "sh", ...CHECK_FILES], { cwd: root }).catch(() => null);
  const there = new Set((listed?.stdout ?? "").split("\n").filter(Boolean)), files = {};
  for (const name of CHECK_FILES) files[name] = !there.has(name) ? null : READ_CHECK_FILES.has(name) ? (await readTextFile(`${root}/${name}`).catch(() => "")) ?? "" : "";
  return detectChecks(files) ?? [];
}
