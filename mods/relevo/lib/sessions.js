// Past Claude, Antigravity and Codex sessions to resume; pure for the tests.

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export const SESSION_PROVIDERS = [
  { key: "all", label: "All" },
  { key: "claude", label: "Claude" },
  { key: "agy", label: "Agy" },
  { key: "codex", label: "Codex" },
];

export function providerOfSession(row) {
  if (row?.provider) return row.provider;
  if (row?.account === "agy") return "agy";
  if (row?.account === "codex") return "codex";
  return "claude";
}

// "account\tms\tproject\tid[\ttitle]" lines, newest first, one per account and session.
export function parseIndex(text) {
  const by = new Map();
  for (const line of text.split("\n")) {
    const [account, ms, project, id, title] = line.split("\t");
    if (!id || !SESSION_ID.test(id) || !project || !Number(ms)) continue;
    const key = `${account}/${id}`, at = Number(ms);
    if ((by.get(key)?.at ?? 0) < at) {
      by.set(key, { account, at, project, id, ...(title ? { title: title.trim().slice(0, 120) } : {}) });
    }
  }
  return [...by.values()].sort((a, b) => b.at - a.at);
}

// Parses Codex session listing lines: "mtime_sec\tpath\tcwd\tfirst_prompt" -> session index rows.
export function parseCodexIndex(text) {
  const out = [];
  for (const line of String(text ?? "").split("\n")) {
    const [sec, filePath, cwd, prompt] = line.split("\t");
    if (!filePath || !Number(sec)) continue;
    const id = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(filePath)?.[1];
    if (!id || !cwd) continue;
    out.push({
      account: "codex", provider: "codex", at: Number(sec) * 1000, project: cwd, id,
      title: (prompt ?? "").replace(/\s+/g, " ").trim().slice(0, 120) || cwd.split("/").pop(),
    });
  }
  return out.sort((a, b) => b.at - a.at);
}

// One `"name":value` pair; a string cut short gets its quote back, minus any half escape.
function fieldOf(pair) {
  for (const text of [pair, `${pair.replace(/\\(u[0-9a-fA-F]{0,3})?$/, "")}"`]) {
    try {
      return JSON.parse(`{${text}}`);
    } catch {
      // the next form, or nothing
    }
  }
  return null;
}

// "account/id\t<json field>" lines from the end of each session file; the last of each field wins.
export function parseDetails(text) {
  const out = {};
  for (const line of text.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const field = fieldOf(line.slice(tab + 1));
    if (!field) continue;
    Object.assign(out[line.slice(0, tab)] ??= {}, field);
  }
  return out;
}

export const titleOf = (d) => (d?.customTitle || d?.lastPrompt || "").replace(/\s+/g, " ").trim().slice(0, 120);

// The repo's main checkout, inside it, or one of its Herdr worktrees.
export const inRepo = (project, top, name, home) => Boolean(top)
  && (project === top || project.startsWith(`${top}/`) || project.startsWith(`${home}/.herdr/worktrees/${name}/`));

// Every word of the query, in any order, in the title, folder, branch, account or provider.
export function matches(row, query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const hay = `${row.title} ${row.project.split("/").pop()} ${row.branch ?? ""} ${row.account} ${providerOfSession(row)}`.toLowerCase();
  return words.every((w) => hay.includes(w));
}
