// Fleet Skill Dispatch: ranks top skills from history, filters focus repos, and plans background launches; pure.

export const DEFAULT_DISPATCH_SKILLS = ["/review", "/test", "/fix-ci", "/audit"];
const SLASH_RE = /^(\/[a-zA-Z][\w:-]{1,40})(?:\s|$)/;
const DAY_MS = 86400e3;

// Extracts top slash skills typed in the last 30 days, filled with defaults up to `limit`.
export function rankDispatchSkills(historyText, { defaults = DEFAULT_DISPATCH_SKILLS, now = Date.now(), limit = 4 } = {}) {
  const counts = new Map();
  for (const raw of String(historyText ?? "").split("\n")) {
    if (!raw || raw[0] !== "{") continue;
    let d;
    try { d = JSON.parse(raw); } catch { continue; }
    const at = Number(d?.timestamp) || 0;
    if (at && now - at > 30 * DAY_MS) continue;
    const m = SLASH_RE.exec(String(d?.display ?? "").trim());
    if (!m) continue;
    const skill = m[1].toLowerCase();
    if (skill === "/clear" || skill === "/exit" || skill === "/help") continue;
    counts.set(skill, (counts.get(skill) ?? 0) + 1);
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([s]) => s);
  const out = [...ranked];
  for (const s of defaults) if (!out.includes(s)) out.push(s);
  return out.slice(0, limit);
}

// Deduplicates cloned local repos across spaces and PR clones, annotating open PR count and busy-agent state.
export function dispatchRepos({ spaces = [], panes = [], agents = [], prs = [], clones = {}, inFocus = () => true, contextOfPath = () => "personal" }) {
  const byFolder = new Map();
  const norm = (p) => String(p ?? "").replace(/\/+$/, "");
  const busyByCwd = new Map();
  const paneCwd = new Map(panes.map((p) => [p.pane, norm(p.cwd)]));
  for (const a of agents) {
    if (a.status !== "working" && a.status !== "blocked") continue;
    const cwd = paneCwd.get(a.pane) ?? norm(a.cwd);
    if (cwd) busyByCwd.set(cwd, a);
  }
  const prCountByRepo = new Map();
  for (const pr of prs) {
    if (!pr?.repo) continue;
    const short = pr.repo.split("/").pop().toLowerCase();
    prCountByRepo.set(short, (prCountByRepo.get(short) ?? 0) + 1);
  }
  const add = (folder, name) => {
    const f = norm(folder);
    if (!f || byFolder.has(f) || !inFocus(contextOfPath(f))) return;
    const short = name || f.split("/").pop();
    const busy = busyByCwd.get(f) ?? [...busyByCwd.entries()].find(([cwd]) => cwd.startsWith(`${f}/`))?.[1] ?? null;
    byFolder.set(f, {
      folder: f,
      name: short,
      openPrs: prCountByRepo.get(short.toLowerCase()) ?? 0,
      busyAgent: busy ? { address: busy.address, status: busy.status } : null,
    });
  };
  for (const s of spaces) {
    if (s.machine || !s.folder) continue;
    add(s.folder, s.name);
  }
  for (const [repo, folder] of Object.entries(clones)) {
    add(folder, repo.split("/").pop());
  }
  return [...byFolder.values()].sort((a, b) => b.openPrs - a.openPrs || a.name.localeCompare(b.name));
}

export function togglePrRepos(repos, selected = new Set()) {
  const prFolders = repos.filter((r) => r.openPrs > 0).map((r) => r.folder);
  const allOn = prFolders.length > 0 && prFolders.every((f) => selected.has(f));
  const next = new Set(selected);
  for (const f of prFolders) {
    if (allOn) next.delete(f);
    else next.add(f);
  }
  return next;
}

export function dispatchPlan({ repos, selected, skill, extraPrompt = "", account, forceBusy = false }) {
  const prompt = [String(skill ?? "").trim(), String(extraPrompt ?? "").trim()].filter(Boolean).join(" ").trim();
  const targets = [], skippedBusy = [];
  for (const r of repos) {
    if (!selected.has(r.folder)) continue;
    if (r.busyAgent && !forceBusy) {
      skippedBusy.push(r);
      continue;
    }
    targets.push({ name: r.name, folder: r.folder, account, prompt, tab: `${skill || "task"} · ${r.name}`.slice(0, 28) });
  }
  return { prompt, targets, skippedBusy };
}
