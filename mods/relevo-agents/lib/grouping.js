// Pure grouping, folder-rule matching and urgency ranking helpers for relevo-agents.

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

export const rules = new Map();

export function compileRule(pattern) {
  const p = String(pattern ?? "").trim().replace(/\/+$/, "");
  if (!p) return null;
  const body = p.replace(/^~(?=\/|$)/, "\u0000").split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")
    .replace("\u0000", "(?:/(?:home|Users)/[^/]+|/root)");
  return new RegExp(`${/^[/~]/.test(p) ? "^" : "(?:^|/)"}${body}(?:/|$)`);
}

export function rule(pattern) {
  if (!rules.has(pattern)) rules.set(pattern, compileRule(pattern));
  return rules.get(pattern);
}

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
export const TURN = { blocked: "me", working: "flight", done: "ready", idle: "ready" };
export const plainTurn = (status) => TURN[status] ?? "open";

// A sub-agent without a pane isn't in agents(): its raw word, error counting as
// blocked. It's never done: it reports to its parent, and the parent's done is the news.
export const kidStatus = (k, listed) => {
  const s = listed.get(k.address) ?? k.status;
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
};

// Asking needs me; a result not yet seen came back. A helper that asks or works puts its parent there too.
export function turnOf(agent, subStates = null) {
  const own = plainTurn(agent.status), subs = subStates?.get(agent.address) ?? [];
  if (own === "me" || subs.includes("blocked")) return "me";
  return own === "flight" || subs.includes("working") ? "flight" : own;
}

export function rankOf(agent, held = null) {
  const sawDone = agent.address === held?.address && held.rank === RANK.done && agent.status === "idle";
  return sawDone ? RANK.done : RANK[agent.status] ?? 0;
}
