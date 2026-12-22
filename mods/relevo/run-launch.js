// A worktree run between Start and its task: what it waits on, shared so Runs can show it wherever the person is.
import { agents, appHome, exec, panes, readTextFile, spaces, terminals } from "herdr";
import { openInFolder } from "./accounts.js";
import { CHECK_FILES, detectChecks } from "./lib/run-checks.js";
import { machineOf } from "./lib/machines.js";
import { readTerminalTail } from "./terminal-io.js";
import { checkReviewerSandbox } from "./reviewer-sandbox.js";

export const RUN_LAUNCH = "relevo.runs.launch";

// The steps of a start, as Runs draws them: done, the one running, or waiting; `ask` when an agent waits on a question.
export const launchSteps = (labels, at, ask = false) => labels.map(([label, note], i) => ({ label, note, state: i < at ? "done" : i === at ? (ask ? "ask" : "run") : "wait" }));

// A new worktree asks Claude, Codex and Antigravity whether to trust it: the keys that answer yes, or null. Pressed only on the
// person's click, since trusting lets the folder's own settings run.
export function trustKeys(screen) {
  if (/❯ Yes, I trust this folder/.test(screen)) return ["enter"];
  if (/❯ No, exit/.test(screen) && /Yes, I trust this folder/.test(screen)) return ["down", "enter"];
  if (/^\s*> Yes, I trust this folder/m.test(screen)) return ["enter"];
  if (/^\s*> No, exit/m.test(screen) && /Yes, I trust this folder/.test(screen)) return ["up", "enter"];
  if (/Trust this folder\?/.test(screen) && /› 1\. Trust and continue/.test(screen)) return ["enter"];
  return null;
}

// Claude Code asks before it adds a folder given with --add-dir. A run agent is given only Relevo's own reports folder,
// so that question is answered here, and only when it names exactly that folder.
export function ownFolderKeys(screen, folder) {
  if (!/Adding a new directory/.test(screen) || !/Yes, add it/.test(screen) || !screen.includes(folder)) return null;
  return /❯ Yes, add it/.test(screen) ? ["enter"] : ["down", "enter"];
}

// Codex's restricted-mode dialog for an untrusted reviewer checkout; never matches "Trust this folder?".
export function restrictedFolderKeys(screen) {
  // Codex wraps the text to the terminal's width and indents each line.
  const text = String(screen ?? "").replace(/\s+/g, " ");
  if (
    /Folder access/.test(text)
    && /untrusted folders stay disabled/.test(text)
    && /Opening will not change saved trust/.test(text)
    && /› 1\. Open restricted/.test(text)
  ) return ["enter"];
  return null;
}
// A run's tabs say their role first, so a cut name still tells the writer from the reviewer.
export const runTab = (role, branch) => `${role === "reviewer" ? "Reviewer" : "Writer"} · ${branch.replace(/^run\//, "").replace(/-[0-9a-f]{6}$/, "")}`;
export const reportsFolder = () => `${appHome()}/relevo-workflow/reports`;

// Answers yes only while the terminal still shows the question: a key sent to an agent that already started would type.
// A reviewer's checkout may have changed since it was checked, so it is checked again as trusted; throws if that fails.
export async function answerTrust({ address, reviewer = null }) {
  if (reviewer) await checkReviewerSandbox(reviewer.key, reviewer.args, reviewer.root, undefined, { afterTrust: true });
  const keys = trustKeys(await readTerminalTail(address, 0));
  if (keys) await exec("hc", ["keys", address, ...keys]).catch(() => null);
  return Boolean(keys);
}

// Codex may not be reading keys yet when it draws the dialog, so Enter goes again while it is still up.
const RESTRICTED_RETRY_MS = 4000;
const READY = ["idle", "done", "working"];
const tabOf = (address) => {
  const tab = panes().find((pane) => pane.terminal === address)?.tab;
  return spaces().flatMap((space) => space.tabs ?? []).find((item) => item.id === tab)?.name ?? null;
};

const terminalRecord = async (address) => {
  const r = await exec("hc", ["get", address, "--json"]).catch(() => null);
  try { return JSON.parse(r.stdout); } catch { return null; }
};

// Labels the terminal it runs in, so what Relevo opened is told from anything else in the same tab or folder.
export const OPENING_LABEL = "relevo.opening";
export const markedArgv = (mark, argv) => ["sh", "-c", [
  'hc=hc; command -v hc >/dev/null || hc="$HOME/.local/bin/hc"',
  `[ -n "$HC_TERMINAL_ID" ] && "$hc" label "$HC_TERMINAL_ID" "${OPENING_LABEL}=$1" >/dev/null 2>&1`,
  'shift; exec "$@"',
].join("; "), "sh", mark, ...argv];

export const openAddresses = () => new Set([...agents(), ...terminals()].map((item) => item.address));

// Opens an agent in its own tab and waits until it can take work. `fresh`: the folder was in use before, so an agent
// already there is not the one opened here.
export async function openAgent({ name, argv, fresh = false, ...wait }) {
  const known = fresh ? openAddresses() : new Set();
  openInFolder({ name, folder: wait.folder, tab: wait.tab, argv });
  return waitForAgent({ ...wait, known });
}

// Waits until the agent just opened in `tab` can take work. Until it does, `ask` gets the trust question it may be
// stopped on ({ address, reviewer }), or null, for Runs to show. `reviewer` ({ key, args, root }, as it was checked) also
// has Codex's Folder access dialog confirmed; a writer's is left to the person. `follow`: once its terminal is seen, the
// wait stays on it under any tab name, and ends with null if the person closes it.
export async function waitForAgent({ folder, tab, label, ask, cx, known, reviewer = null, follow = false, waitMs = 180000, autoPromptMs = 2000, trustPromptMs = 8000 }) {
  let restrictedAt = 0, atDialog = false, seen = null;
  const at = Date.now();
  for (;;) {
    if (Date.now() - at > waitMs) throw Error(`${label} did not start in ${tab}${atDialog ? ": it stopped at Codex's Folder access question" : ""}`);
    await cx.sleep(1500);
    // Two runs can share a tab name: the one in this folder wins. A run opens here, so another machine's tab is never it.
    const named = agents().filter((a) => READY.includes(a.status)
      && (seen ? a.address === seen : !machineOf(a.address) && a.tab_name === tab && !known.has(a.address)));
    const found = named.find((a) => terminals().find((k) => k.address === a.address)?.cwd === folder) ?? named[0];
    if (found) return found;
    const elapsed = Date.now() - at;
    if (elapsed < autoPromptMs) continue;
    const waiting = terminals().find((k) => (seen ? k.address === seen && k.state !== "finished"
      : !machineOf(k.address) && k.cwd === folder && tabOf(k.address) === tab && !known.has(k.address)));
    if (seen && !waiting) {
      // Only a close is silent. An exit leaves the tab's shell running, so a terminal that ended otherwise is told.
      const record = await terminalRecord(seen);
      if (record?.reason === "killed") return null;
      if (record?.state !== "live") throw Error(`${label} did not start in ${tab}: its terminal ended`);
      continue;
    }
    if (follow) seen = waiting?.address ?? null;
    const screen = waiting ? await readTerminalTail(waiting.address, 30) : "";
    const own = waiting && ownFolderKeys(screen, reportsFolder());
    if (own) { await exec("hc", ["keys", waiting.address, ...own]).catch(() => null); continue; }
    // Read again without the history: Enter on a later question could say yes to it.
    const openRestricted = reviewer && waiting && restrictedFolderKeys(screen) ? restrictedFolderKeys(await readTerminalTail(waiting.address, 0)) : null;
    atDialog = Boolean(openRestricted);
    if (openRestricted) {
      if (Date.now() - restrictedAt >= RESTRICTED_RETRY_MS) {
        const sent = await exec("hc", ["keys", waiting.address, ...openRestricted]).catch(() => null);
        if (sent?.code === 0) restrictedAt = Date.now();
      }
      continue;
    }
    if (elapsed < trustPromptMs) continue;
    ask(trustKeys(screen) ? { address: waiting.address, reviewer } : null);
  }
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
