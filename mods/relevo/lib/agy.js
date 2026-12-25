// Antigravity transcript parsing, live activity, question detection, and session matching; pure for tests.
import { projectFromPath } from "./usage-scan.js";
import { questionOf } from "./agent-ask.js";
import { launchArgv } from "./launch.js";
import { SESSION_UUID } from "./elsewhere.js";

const WORKING_WINDOW_S = 120;
const REVIEW_WINDOW_S = 24 * 3600;
const LONG_WINDOW = 1000000;
const basename = (p) => String(p ?? "").replace(/\/+$/, "").split("/").pop() || "";
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const plain = (s) => String(s ?? "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/\*\*|__|`/g, "").trim();
const firstLine = (s) => String(s ?? "").trim().split("\n")[0].trim();

export const agyBrainDirs = (homeDir) => [
  `${homeDir}/.gemini/antigravity/brain`,
  `${homeDir}/.gemini/antigravity-cli/brain`,
];

export const agySessionId = (filePath) => /\/brain\/([0-9a-f-]{36})\//i.exec(String(filePath ?? ""))?.[1] ?? null;

function argString(args, ...keys) {
  if (!args || typeof args !== "object") return "";
  for (const k of keys) {
    const v = args[k];
    if (typeof v !== "string" || !v) continue;
    if (v.startsWith('"') && v.endsWith('"')) {
      try { return JSON.parse(v); } catch { /* fall through */ }
    }
    return v;
  }
  return "";
}

// Translates an Antigravity tool call into a concise activity verb for the Agents sidebar.
export function agyToolWords(call) {
  const name = String(call?.name ?? ""), args = call?.args ?? {};
  const file = basename(argString(args, "Path", "AbsolutePath", "TargetFile", "FilePath"));
  if (/^(edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file)$/i.test(name)) {
    return file ? `editing ${file}` : "editing";
  }
  if (/^(read_file|view_file|view_file_outline|view_code_item)$/i.test(name)) {
    return file ? `reading ${file}` : "reading";
  }
  if (/^(run_command|command_status)$/i.test(name)) {
    const summary = firstLine(argString(args, "toolSummary"));
    if (summary) return clip(summary.toLowerCase(), 80);
    const cmd = firstLine(argString(args, "CommandLine")).split(" ")[0];
    return cmd ? clip(`running ${cmd}`, 80) : "running a command";
  }
  if (/^(grep_search|find_by_name|list_dir)$/i.test(name)) return "searching the code";
  if (/^(search_web|read_url_content)$/i.test(name)) return "searching the web";
  if (/^(invoke_subagent|define_subagent)$/i.test(name)) return "running a helper";
  if (name === "ask_question") {
    const q = firstLine(argString(args, "question"));
    return q ? clip(`asks: ${q}`, 120) : "asks you a question";
  }
  return name ? `using ${name.replace(/_/g, " ")}` : null;
}

// Extracts the first non-internal working directory referenced by tool call arguments.
function extractPathFromCalls(calls) {
  for (const c of calls ?? []) {
    const args = c?.args ?? {};
    for (const key of ["DirectoryPath", "SearchPath", "Cwd"]) {
      const p = argString(args, key);
      if (p.startsWith("/") && !p.includes("/.gemini/")) return p;
    }
    for (const key of ["Path", "AbsolutePath", "TargetFile", "FilePath"]) {
      const p = argString(args, key);
      if (p.startsWith("/") && !p.includes("/.gemini/")) return p.replace(/\/[^/]+$/, "") || "/";
    }
  }
  return null;
}

// Parses the tail of an Antigravity transcript.jsonl into structured session & context metadata.
export function parseAgyTail(text, { id = null, path = null, mtime = 0, nowSec = Date.now() / 1000 } = {}) {
  const sid = id ?? agySessionId(path);
  if (!sid) return null;
  const lines = String(text ?? "").split("\n");
  let model = null, context = 0, at = mtime || 0, cwd = null, title = null;
  let doing = null, said = null, question = null, lastUserAt = 0, lastModelAt = 0;
  let lastType = null, lastHasTools = false, lastToolName = null;

  for (const raw of lines) {
    if (!raw || raw[0] !== "{") continue;
    let e;
    try { e = JSON.parse(raw); } catch { continue; }
    const ts = e.created_at ? Math.round(Date.parse(e.created_at) / 1000) : 0;
    if (ts > at) at = ts;
    if (e.type === "USER_INPUT" && e.source === "USER_EXPLICIT") {
      lastUserAt = Math.max(lastUserAt, ts || at);
      lastType = "user";
      const line = firstLine(plain(e.content));
      if (line) title = clip(line, 120);
      continue;
    }
    if (Array.isArray(e.tool_calls) && e.tool_calls.length) {
      const foundCwd = extractPathFromCalls(e.tool_calls);
      if (foundCwd) cwd = foundCwd;
    }
    if (e.type === "PLANNER_RESPONSE") {
      lastModelAt = Math.max(lastModelAt, ts || at);
      lastType = "model";
      if (e.model) model = e.model;
      const inp = Number(e.input_tokens) || 0, rd = Number(e.cache_read_tokens) || 0;
      if (inp + rd > 0) context = inp + rd;
      const calls = Array.isArray(e.tool_calls) ? e.tool_calls : [];
      lastHasTools = calls.length > 0;
      lastToolName = calls.at(-1)?.name ?? null;
      if (lastHasTools) {
        doing = agyToolWords(calls.at(-1));
        question = lastToolName === "ask_question" ? doing : null;
      } else {
        doing = null;
        const body = plain(e.content ?? e.response ?? "");
        if (body) {
          said = clip(body, 600);
          const lastPara = body.split(/\n+/).map((l) => l.trim()).filter(Boolean).at(-1) ?? "";
          question = /[?？][)"'”’»*_`]*$/.test(lastPara) ? clip(questionOf(lastPara), 200) : null;
        }
      }
    }
  }
  if (!at && !model && !said && !doing) return null;
  const recent = nowSec - at < WORKING_WINDOW_S;
  const state = lastToolName === "ask_question" || Boolean(question)
    ? "blocked"
    : recent && (lastType === "user" || lastUserAt > lastModelAt || lastHasTools)
      ? "working"
      : nowSec - at < REVIEW_WINDOW_S ? "review" : "idle";
  const project = (cwd && (projectFromPath(cwd) ?? basename(cwd))) || "Antigravity";
  return {
    id: sid, path, provider: "agy", account: "agy", app: "Antigravity",
    model, context, maxWindow: LONG_WINDOW, ttl: 300, at: at || Math.round(nowSec),
    cwd, project, title: title || project, doing, said, question, needs: question || "", state,
  };
}

// Matches a live Herdr `agy` terminal to its Antigravity transcript session.
export function matchAgyTerminal(sessions, terminal, cwd = null) {
  if (!sessions?.length || !terminal) return null;
  const transcript = terminal.labels?.["agent.transcript"] ?? "";
  if (transcript) {
    const exact = sessions.find((s) => s.path === transcript || (s.id && transcript.includes(s.id)));
    if (exact) return exact;
  }
  const folder = String(cwd ?? terminal.cwd ?? "").replace(/\/+$/, "");
  if (folder) {
    const byCwd = sessions.filter((s) => s.cwd && (s.cwd === folder || s.cwd.startsWith(`${folder}/`) || folder.startsWith(`${s.cwd}/`)));
    if (byCwd.length) return [...byCwd].sort((a, b) => b.at - a.at)[0];
    const repoName = basename(folder).toLowerCase();
    const byProject = sessions.filter((s) => s.project?.toLowerCase() === repoName);
    if (byProject.length) return [...byProject].sort((a, b) => b.at - a.at)[0];
  }
  return null;
}

// Validates the session id and returns a safe `agy --resume <id>` argv (id passed as positional param).
export function agyResumeArgv(id) {
  if (!SESSION_UUID.test(String(id ?? ""))) throw Error("Invalid Antigravity session id");
  return launchArgv("agy", null, ["--resume", id]);
}
