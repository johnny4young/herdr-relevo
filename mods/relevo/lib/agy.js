// Antigravity CLI conversations: the ones a person typed in, what each does or asks, and which terminal has it.
import { projectFromPath } from "./usage-scan.js";
import { questionOf } from "./agent-ask.js";
import { SESSION_UUID } from "./elsewhere.js";

const HOUR = 3600;
// As with Claude Desktop: a turn with no activity for this long crashed or was left behind.
const RUNNING_FOR_S = HOUR / 4;
const basename = (p) => String(p ?? "").replace(/\/+$/, "").split("/").pop() || "";
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const plain = (s) => String(s ?? "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/\*\*|__|`/g, "").trim();
const firstLine = (s) => String(s ?? "").trim().split("\n")[0].trim();

const cliFolder = (home) => `${home}/.gemini/antigravity-cli`;
export const agyHistoryPath = (home) => `${cliFolder(home)}/history.jsonl`;
export const agyTranscriptPath = (home, id) => `${cliFolder(home)}/brain/${id}/.system_generated/logs/transcript.jsonl`;

const COMMANDS = new Set(["slash_command", "shell"]);

// history.jsonl has what a person typed, with its folder. The brain folders also hold every scripted `agy -p` and helper,
// and no folder, so conversations come from here. Newest first.
export function parseAgyHistory(text) {
  const by = new Map();
  for (const line of String(text ?? "").split("\n")) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    const id = e?.conversationId, cwd = String(e?.workspace ?? "").replace(/\/+$/, "");
    if (!SESSION_UUID.test(id ?? "") || !cwd.startsWith("/") || !Number.isFinite(e.timestamp)) continue;
    const was = by.get(id);
    if (was && was.at > e.timestamp) continue;
    // "/quit" and shell lines say when it moved, not what it is about.
    const title = COMMANDS.has(e.type) ? "" : clip(firstLine(plain(e.display)), 120);
    by.set(id, { id, cwd, at: e.timestamp, title: title || was?.title });
  }
  return [...by.values()].map((s) => ({ ...s, title: s.title || basename(s.cwd) })).sort((a, b) => b.at - a.at);
}

// Args reach the transcript as JSON-encoded strings.
function argString(args, ...keys) {
  for (const k of keys) {
    const v = args?.[k];
    if (typeof v !== "string" || !v) continue;
    try { return String(JSON.parse(v)); } catch { return v; }
  }
  return "";
}

// A tool call in a few plain words, as toolWords says Claude's.
export function agyToolWords(call) {
  const name = String(call?.name ?? ""), args = call?.args;
  const file = basename(argString(args, "Path", "AbsolutePath", "TargetFile", "FilePath"));
  if (/^(edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file)$/.test(name)) return file ? `editing ${file}` : "editing";
  if (/^(read_file|view_file|view_file_outline|view_code_item)$/.test(name)) return file ? `reading ${file}` : "reading";
  if (/^(run_command|command_status)$/.test(name)) {
    const summary = firstLine(argString(args, "toolSummary")), cmd = firstLine(argString(args, "CommandLine")).split(" ")[0];
    return clip(summary ? summary.toLowerCase() : cmd ? `running ${cmd}` : "running a command", 80);
  }
  if (/^(grep_search|find_by_name|list_dir)$/.test(name)) return "searching the code";
  if (/^(search_web|read_url_content)$/.test(name)) return "searching the web";
  if (/^(invoke_subagent|define_subagent)$/.test(name)) return "running a helper";
  if (name === "ask_question") return clip(`asks: ${firstLine(argString(args, "question")) || "a question"}`, 120);
  return name ? `using ${name.replace(/_/g, " ")}` : null;
}

// What the end of a transcript says. `open`: the last turn has no answer yet.
export function parseAgyTail(text) {
  let model = null, context = 0, at = 0, doing = null, said = null, question = null, open = false;
  for (const raw of String(text ?? "").split("\n")) {
    let e;
    try { e = JSON.parse(raw); } catch { continue; }
    at = Math.max(at, Math.round(Date.parse(e?.created_at) / 1000) || 0);
    if (e?.type === "USER_INPUT" && e.source === "USER_EXPLICIT") {
      [open, doing, question] = [true, null, null];
    } else if (e?.type === "PLANNER_RESPONSE") {
      if (e.model) model = e.model;
      context = (Number(e.input_tokens) || 0) + (Number(e.cache_read_tokens) || 0) || context;
      const call = Array.isArray(e.tool_calls) ? e.tool_calls.at(-1) : null;
      open = Boolean(call);
      doing = call ? agyToolWords(call) : null;
      question = call?.name === "ask_question" ? doing : null;
      const body = plain(e.content);
      if (!body) continue;
      said = clip(body, 600);
      const last = body.split(/\n+/).map((l) => l.trim()).filter(Boolean).at(-1);
      if (!call && /[?？][)"'”’»*_`]*$/.test(last)) question = clip(questionOf(last), 200);
    }
  }
  return { model, context, at, doing, said, question, open };
}

// A conversation as a session row. Its state depends on the time too, so it is worked out on every read.
export function agySession(entry, tail, mtime, now = Date.now() / 1000) {
  const at = Math.max(mtime, tail.at);
  const state = tail.question ? "blocked" : tail.open && now - at < RUNNING_FOR_S ? "working" : "review";
  return {
    id: entry.id, provider: "agy", cwd: entry.cwd, project: projectFromPath(entry.cwd) ?? basename(entry.cwd), title: entry.title,
    model: tail.model, context: tail.context, at, state, doing: tail.doing, said: tail.said, question: tail.question, needs: tail.question ?? "",
  };
}

// Terminal address -> its conversation: the only one of its folder that moved since the terminal started. With two, or with
// two agents there, one may belong to another program, and a reply to its question would reach the wrong agent.
export function matchAgyTerminals(sessions, live) {
  const folder = (k) => String(k.cwd ?? "").replace(/\/+$/, ""), out = new Map();
  for (const k of live) {
    if (live.some((o) => o !== k && folder(o) === folder(k))) continue;
    const since = (k.created_ms ?? 0) / 1000, [own, other] = sessions.filter((s) => s.cwd === folder(k) && s.at >= since);
    if (own && !other && !(own.rival && own.rival >= since)) out.set(k.address, own);
  }
  return out;
}
