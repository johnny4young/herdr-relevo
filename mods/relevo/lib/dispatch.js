// Dispatch: one skill or prompt for an agent in each of several repositories. Pure, for the tests.

// What a CLI handles itself: typed often, and no work for an agent.
const BUILT_IN = new Set(["add-dir", "agents", "bashes", "btw", "bug", "clear", "compact", "config", "context", "copy", "cost", "diff", "doctor", "effort",
  "exit", "export", "fast", "feedback", "fork", "help", "hooks", "ide", "init", "install-github-app", "keybindings", "login", "logout", "mcp", "memory", "model",
  "output-style", "permissions", "plan", "plugin", "plugins", "privacy-settings", "quit", "release-notes", "reload-plugins", "remote-control", "rename", "resume", "rewind",
  "sandbox", "skills", "stats", "status", "statusline", "tasks", "terminal-setup", "theme", "todos", "upgrade", "usage", "vim", "voice"]);

// The skills you type most (`uses`: name -> times), then the configured ones, as slash commands.
export function dispatchSkills(uses, configured, limit = 4) {
  const typed = Object.entries(uses).filter(([name]) => !BUILT_IN.has(name)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name]) => name);
  return [...new Set([...typed, ...configured])].slice(0, limit).map((name) => `/${name}`);
}

const BUSY = new Set(["working", "blocked"]);
const norm = (path) => String(path ?? "").replace(/\/+$/, "");

// The local folders with a space, those with open PRs first. `prs`: open ones by repository name; `busy`: the status of an
// agent at work there.
export function dispatchRepos({ spaces, panes, agents, prs, shown }) {
  const cwds = new Map(panes.map((p) => [p.pane, p.cwd]));
  const working = agents.filter((a) => BUSY.has(a.status)).map((a) => ({ cwd: norm(cwds.get(a.pane) ?? a.cwd), status: a.status }));
  const rows = new Map();
  for (const s of spaces) {
    const folder = norm(s.folder);
    if (s.machine || !folder || rows.has(folder) || !shown(folder)) continue;
    const name = s.name || folder.split("/").pop();
    rows.set(folder, { folder, name, prs: prs[name.toLowerCase()]?.open ?? 0, busy: working.find((w) => w.cwd === folder || w.cwd.startsWith(`${folder}/`))?.status ?? null });
  }
  return [...rows.values()].sort((a, b) => b.prs - a.prs || a.name.localeCompare(b.name));
}

// The repositories with open PRs join the selection, or leave it when all are in.
export function togglePrs(repos, selected) {
  const folders = repos.filter((r) => r.prs).map((r) => r.folder), next = new Set(selected);
  const all = folders.every((f) => next.has(f));
  for (const f of folders) all ? next.delete(f) : next.add(f);
  return next;
}
