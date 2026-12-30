// Waiting for an agent that was just opened, and the questions its CLI can stop on. `host` says what is on screen and
// sends the keys: the app's own API in a panel (run-launch.js), hc in a process (runtime/host.mjs).
import { PROVIDERS, providerOf } from "./providers.js";
import { accountOf, pos, providerFor, reportsFolderOf } from "./launch.js";
import { SESSION_UUID } from "./elsewhere.js";
import { machineOf } from "./machines.js";
import { isPlainShell } from "./terminals.js";
import { WAIT_RESET_LABEL } from "./limit-wait.js";
import { baseBin } from "./revive.js";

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

// Labels the terminal it runs in, so what Relevo opened is told from anything else in the same tab or folder.
export const OPENING_LABEL = "relevo.opening";
export const REVIEWER_SESSION_LABEL = "relevo.reviewer-session";

// Claude refuses a session id it has seen, and Restart runs the same command again: each run takes its own, for the
// label and the argument. The one given stays where the system can't make another.
const newSession = (n) => `new=$({ uuidgen || cat /proc/sys/kernel/random/uuid; } 2>/dev/null | tr A-F a-f); old=${pos(n)}; `
  + '[ -n "$new" ] && for a in "$@"; do shift; [ "$a" = "$old" ] && a=$new; set -- "$@" "$a"; done';

const LABEL_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MODEL_LABEL = /^[A-Za-z0-9][[\]A-Za-z0-9._:/@-]{0,99}$/;

export function labelledArgv(labels, argv) {
  const entries = Object.entries(labels ?? {}).filter(([k, v]) => LABEL_KEY.test(k) && typeof v === "string" && v.length > 0 && !v.includes("\0"));
  if (!entries.length) return argv;
  const assigns = entries.map(([k], i) => `${k}=${pos(i + 1)}`).join(" ");
  const values = entries.map(([, v]) => v);
  const session = entries.findIndex(([k]) => k === REVIEWER_SESSION_LABEL) + 1;
  const shift = values.length === 1 ? "shift" : `shift ${values.length}`;
  return ["sh", "-c", [
    ...(session ? [newSession(session)] : []),
    'hc=hc; command -v hc >/dev/null || hc="$HOME/.local/bin/hc"',
    `[ -n "$HC_TERMINAL_ID" ] && "$hc" label "$HC_TERMINAL_ID" ${assigns} >/dev/null 2>&1`,
    `${shift}; exec "$@"`,
  ].join("; "), "sh", ...values, ...argv];
}

export const markedArgv = (mark, argv) => labelledArgv({ [OPENING_LABEL]: mark }, argv);

// Startup labels for a reviewer terminal; keeps OPENING_LABEL first so marked launches keep its value at argv[4].
export function reviewerLabels(key, { sessionId = null, model = "", mark = null } = {}) {
  const out = {};
  if (mark) out[OPENING_LABEL] = mark;
  if (providerFor(key) === PROVIDERS.claude) {
    out["agent.account"] = key;
    if (sessionId && SESSION_UUID.test(sessionId)) out[REVIEWER_SESSION_LABEL] = sessionId;
    if (typeof model === "string" && MODEL_LABEL.test(model)) out["agent.model"] = model;
  }
  return out;
}

// A reviewer has no hooks to take its labels back: a turn ends its limit, and all of them go once the tab's own shell
// or another agent is in front, or that agent would pass for it. Anything else in front can be its launcher, starting.
const STOP_LABELS = ["agent.stop", WAIT_RESET_LABEL];
const PROCESS_LABELS = [REVIEWER_SESSION_LABEL, "agent.account", "agent.model", "agent.transcript", "agent.fable", ...STOP_LABELS];
export function staleReviewerLabels(terminal, working) {
  const labels = terminal?.labels ?? {}, session = labels[REVIEWER_SESSION_LABEL], fg = terminal?.foreground, argv = fg?.argv ?? [];
  if (!session) return [];
  const shell = fg?.pid === terminal.pid && isPlainShell(argv), other = Boolean(terminal.status?.app && argv.length) && !argv.includes(session);
  return (shell || other ? PROCESS_LABELS : working ? STOP_LABELS : []).filter((name) => labels[name]);
}

// Its limits (tools, folders, no hooks) are launch arguments, which no handoff carries.
export const isReviewer = (terminal) => Boolean(terminal?.labels?.[REVIEWER_SESSION_LABEL]);

// Whether the terminal a failed opening made can close: no open task uses its agent and nothing else runs in it.
export function leftoverCloses(terminal, task, tasks) {
  const fg = terminal?.foreground;
  if (!fg || terminal.address === task.reviewer?.address) return false;
  if ((tasks ?? []).some((x) => !["accepted", "cancelled"].includes(x.state)
    && [x.executor?.address, x.reviewer?.address].includes(terminal.address))) return false;
  const [cmd, script] = fg.argv ?? [], agent = baseBin(/(^|\/)node$/.test(cmd) ? script : cmd);
  // Its own process in front is the tab's shell, idle.
  return fg.pid === terminal.pid || agent === providerOf(accountOf(task.reviewLater.account)).bin;
}

// Codex may not be reading keys yet when it draws the dialog, so Enter goes again while it is still up.
const RESTRICTED_RETRY_MS = 4000;
const READY = ["idle", "done", "working"];

// Waits until the agent just opened in `tab` can take work. Until it does, `ask` gets the trust question it may be
// stopped on ({ address, reviewer }), or null, for Runs to show. `reviewer` ({ key, args, root }, as it was checked) also
// has Codex's Folder access dialog confirmed; a writer's is left to the person. `address`: its terminal, when known.
// `follow`: once its terminal is seen, the wait stays on it under any tab name. On a terminal it stays on, the wait
// ends with null if the person closes it.
export async function waitForAgent(host, { folder, tab, label, ask, known = new Set(), address = null, reviewer = null, follow = false, waitMs = 180000, autoPromptMs = 2000, trustPromptMs = 8000 }) {
  let restrictedAt = 0, atDialog = false, seen = address;
  const at = Date.now();
  for (;;) {
    if (Date.now() - at > waitMs) throw Error(`${label} did not start in ${tab}${atDialog ? ": it stopped at Codex's Folder access question" : ""}`);
    await host.sleep(1500);
    const { agents, terminals } = await host.look(seen);
    // Two runs can share a tab name: the one in this folder wins. A run opens here, so another machine's tab is never it.
    const named = agents.filter((a) => READY.includes(a.status)
      && (seen ? a.address === seen : !machineOf(a.address) && a.tab_name === tab && !known.has(a.address)));
    const found = named.find((a) => terminals.find((k) => k.address === a.address)?.cwd === folder) ?? named[0];
    if (found) return found;
    const elapsed = Date.now() - at;
    if (elapsed < autoPromptMs) continue;
    const waiting = terminals.find((k) => (seen ? k.address === seen && k.state !== "finished"
      : !machineOf(k.address) && k.cwd === folder && host.tabOf(k.address) === tab && !known.has(k.address)));
    if (seen && !waiting) {
      // Only a close is silent. An exit leaves the tab's shell running, so a terminal that ended otherwise is told.
      const record = await host.record(seen);
      if (record?.reason === "killed") return null;
      if (record?.state !== "live") throw Error(`${label} did not start in ${tab}: its terminal ended`);
      continue;
    }
    if (follow) seen = waiting?.address ?? null;
    // The screen alone: a full-screen agent asked for history holds the person's keys, and an answered question stays there.
    const screen = waiting ? await host.read(waiting.address, 0) : "";
    const own = waiting && ownFolderKeys(screen, reportsFolderOf(host.appHome()));
    if (own) { await host.keys(waiting.address, own); continue; }
    const openRestricted = reviewer && waiting ? restrictedFolderKeys(screen) : null;
    atDialog = Boolean(openRestricted);
    if (openRestricted) {
      if (Date.now() - restrictedAt >= RESTRICTED_RETRY_MS) {
        const sent = await host.keys(waiting.address, openRestricted);
        if (sent?.code === 0) restrictedAt = Date.now();
      }
      continue;
    }
    if (elapsed < trustPromptMs) continue;
    await ask(trustKeys(screen) ? { address: waiting.address, reviewer } : null);
  }
}
