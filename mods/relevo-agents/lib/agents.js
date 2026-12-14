// Pure grouping, sorting, status priority, tree walking and formatting logic for Agents.

export function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

export const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}]+/u, "").trim();

export function leadPanes(all) {
  const leads = new Map();
  for (const p of all) {
    if (!p.terminal) continue;
    const current = leads.get(p.tab);
    // First agent, else first focused terminal, else first terminal in the tab.
    if (!current || (!current.program?.agent && (p.program?.agent || (!current.focused && p.focused)))) leads.set(p.tab, p);
  }
  return leads;
}

export function tabTitle(tab, l) {
  const prog = l?.program?.name;
  const live = clean(l?.title);
  const telling = live && live !== prog && !/^[~/]|^[A-Za-z]:\\/.test(live) && !live.includes("@") && live.toLowerCase() !== l?.program?.key;
  return (tab.name === prog || !tab.named) && telling ? live : tab.name;
}

// Where an agent runs, when its space's name doesn't already say it.
export function folderNoteFor(cwd, space, homeDir) {
  const inHome = Boolean(homeDir) && (cwd === homeDir || cwd?.startsWith(`${homeDir}/`));
  const parts = (inHome ? cwd.slice(homeDir.length) : cwd ?? "").split("/").filter(Boolean);
  if (!parts.length) return inHome ? "~" : null;
  return parts.at(-1) === space ? null : parts.slice(-2).join("/");
}

const rules = new Map();
function rule(pattern) {
  if (!rules.has(pattern)) rules.set(pattern, compileRule(pattern));
  return rules.get(pattern);
}

export function compileRule(pattern) {
  const p = String(pattern ?? "").trim().replace(/\/+$/, "");
  if (!p) return null;
  const body = p.replace(/^~/, "\u0000").split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")
    .replace("\u0000", "(?:/(?:home|Users)/[^/]+|/root)");
  return new RegExp(`${/^[/~]/.test(p) ? "^" : "(?:^|/)"}${body}(?:/|$)`);
}

// The sidebar's folders, by the Spaces list's rules: a dragged space stays
// where it was put, else the first folder whose rules take where it works.
export function folderOfSpace(s, all, ps) {
  const data = all?.[s?.machine ?? ""];
  if (!s || !data) return null;
  const id = data.of?.[s.machine ? s.id.slice(s.machine.length + 1) : s.id];
  if (id !== undefined) return data.list.find((f) => f.id === id) ?? null;
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  const path = ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
  if (!path) return null;
  return data.list.find((f) => (f.match ?? "").split(",").some((p) => rule(p)?.test(path))) ?? null;
}

export const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
// The Inbox's "addressed" mark: `<ms>:<turn>`, cleared when the agent works or asks again.
export const SETTLED = "relevo.addressed";
export const DESKTOP_STATUS = { working: "working", blocked: "blocked", review: "done" };
export const SORTS = [
  { id: "priority", label: "Priority", icon: "clock" },
  { id: "grouped", label: "Grouped by space", icon: "layers" },
];
export const sortOption = (id) => SORTS.find((s) => s.id === id) ?? SORTS[0];

// Herdr's own states, one section each; done means a result not seen yet.
export const SECTION = {
  4: { id: "sec-me", label: "Needs me", status: "blocked" },
  3: { id: "sec-done", label: "Done", status: "done" },
  2: { id: "sec-flight", label: "Working", status: "working" },
  1: { id: "sec-idle", label: "Idle", status: null },
};

// A status as the lane's turn; an agent's own turn also counts its helpers (turnOf).
export const TURN = { blocked: "me", working: "flight", done: "ready", idle: "ready" };
export const plainTurn = (status) => TURN[status] ?? "open";
export const URGENT = { me: 2, flight: 1 };

export const CI = {
  SUCCESS: ["✓", "ansi2", "CI passed"],
  FAILURE: ["✕", "ansi1", "CI failed"],
  ERROR: ["✕", "ansi1", "CI failed"],
  PENDING: ["◌", "ansi3", "CI running"],
  EXPECTED: ["◌", "ansi3", "CI running"],
  CANCELLED: ["⊘", "ansi3", "CI cancelled"],
};

// claude-opus-5-5 -> Opus 5.5, as the Relevo mod's Tokens shows it.
export function modelName(id) {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{6,})?$/.exec(id ?? "");
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ""}` : id ?? "";
}

export const kTokens = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

// A sub-agent without a pane isn't in agents(): its raw word, error counting as
// blocked. It's never done: it reports to its parent, and the parent's done is the news.
export const kidStatus = (k, listed) => {
  const s = listed.get(k.address) ?? k.status;
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
};

export const firstLine = (text) => String(text ?? "").trim().split("\n")[0].trim() || null;

export function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

export function repoAccountFor(cwd, { contexts = [], folders = [] } = {}) {
  const parts = (cwd ?? "").split("/");
  const owner = contexts.slice(1).find((c) => {
    const names = folders.find((f) => f.id === c.key)?.match?.split(", ") ?? [];
    return names.some((n) => n && parts.includes(n));
  });
  return (owner ?? contexts[0])?.account ?? null;
}

// Looking at a done agent makes it idle; it stays with Done until you leave it.
export function nextHeld(list, prevHeld = null) {
  const cur = list.find((a) => a.focused);
  const same = cur && cur.address === prevHeld?.address;
  if (!same || cur.status !== "idle") return cur ? { address: cur.address, rank: RANK[cur.status] ?? 0 } : null;
  return prevHeld;
}

export function turnOf(agent, subStates = []) {
  const own = plainTurn(agent.status);
  if (own === "me" || subStates.includes("blocked")) return "me";
  return own === "flight" || subStates.includes("working") ? "flight" : own;
}

export function rankFor(agent, held = null) {
  const sawDone = agent.address === held?.address && held.rank === RANK.done && agent.status === "idle";
  return sawDone ? RANK.done : RANK[agent.status] ?? 0;
}

export const topKidStatus = (statuses) => statuses.reduce((m, s) => ((RANK[s] ?? 0) > (RANK[m] ?? 0) ? s : m), null);
export const mostUrgentTurn = (turns) => turns.reduce((m, turn) => ((URGENT[turn] ?? 0) > (URGENT[m] ?? 0) ? turn : m), null);

// Live sub-agents of `addr`, depth first, each with the tree lines in front of it; `seen` guards cycles.
export function agentTree(all, addr, { kidsMap = null, lead = [], seen = new Set([addr]) } = {}) {
  const kids = (kidsMap?.get(addr) ?? all.filter((k) => k.parent === addr && k.state === "live")).filter((k) => !seen.has(k.address));
  return kids.flatMap((k, i) => {
    const last = i === kids.length - 1;
    const next = new Set(seen);
    next.add(k.address);
    return [
      { t: k, lines: [...lead, last ? "└" : "├"] },
      ...agentTree(all, k.address, { kidsMap, lead: [...lead, last ? "" : "│"], seen: next }),
    ];
  });
}

export function sortByPriority(list, { rankOf, since }) {
  return [...list].sort((x, y) => rankOf(y) - rankOf(x) || since(y) - since(x) || y.seq - x.seq);
}

export function isSettledAgent(a, marks) {
  return Boolean(marks.get(a.address)) && a.status !== "working" && a.status !== "blocked";
}

export function partitionAgents(list, marks) {
  const pinned = list.filter((a) => a.pinned);
  const rest = list.filter((a) => !a.pinned && !isSettledAgent(a, marks));
  const settled = list.filter((a) => !a.pinned && isSettledAgent(a, marks));
  return { pinned, rest, settled, ordered: [...pinned, ...rest, ...settled] };
}

// Groups in list order: spaces (grouped) or priority sections. Agents of a
// space are next to each other in agents(), so neighbours make a group.
export function groupAgents({ pinned = [], rest = [], settled = [], byPriority = false, rankOf = (a) => RANK[a.status] ?? 0 }) {
  const groups = pinned.length ? [{ id: "pinned", label: "Pinned", status: null, members: pinned }] : [];
  for (const a of rest) {
    const r = rankOf(a) || RANK.idle;
    const g = byPriority ? SECTION[r] : { id: `sp-${a.space}`, label: a.space_name || "", status: null, space: true };
    if (groups.at(-1)?.id === g.id) groups.at(-1).members.push(a);
    else groups.push({ ...g, members: [a] });
  }
  if (settled.length) groups.push({ id: "settled", label: "Settled", status: null, members: settled, turn: (a) => plainTurn(a.status) });
  return groups;
}

// A row reads "space · detail": the detail is a tab someone named or the
// agent's own title, never an automatic tab number unless two rows would
// otherwise read the same.
export function rowLabelsAndDetails(list, spaceList, ps) {
  const leads = leadPanes(ps);
  const tabLabels = new Map(spaceList.flatMap((s) => s.tabs ?? []).map((tab) => [tab.id, tabTitle(tab, leads.get(tab.id))]));
  const rowLabels = new Map(list.map((a) => [a.address, tabLabels.get(a.tab) ?? (a.title || a.program?.name || "")]));
  const detail = new Map(list.map((a) => [a.address, /^\d+$/.test(rowLabels.get(a.address)) ? null : rowLabels.get(a.address)]));
  const seen = {};
  for (const a of list) {
    const k = `${a.space_name}\u0000${detail.get(a.address) ?? ""}`;
    seen[k] = (seen[k] ?? 0) + 1;
  }
  for (const a of list) {
    if (detail.get(a.address) == null && seen[`${a.space_name}\u0000`] > 1) detail.set(a.address, rowLabels.get(a.address));
  }
  return { rowLabels, detail };
}
