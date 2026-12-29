// A read-only MCP server over stdio: quotas, runs and Land Trains, for the agent or tool that starts it. It reads Relevo's
// own files, opens no port, calls nobody and changes nothing. What it answers goes to that agent's model provider, so
// each tool picks its fields one by one, and prompts, commands, session titles and paths are not among them.
import path from "node:path";
import fs from "node:fs";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { TRAINS_FILE, stalled } from "../mods/relevo/lib/land-train.js";
import { defaultHome, versionOf } from "./relevo.mjs";

const SECRET = /(?<![A-Za-z0-9])(?:sk-[\w-]{16,}|(?:sk|rk)_live_[0-9A-Za-z]{16,}|gh[pousr]_\w{16,}|github_pat_\w{16,}|xox[abprs]-[\w-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|npm_(?:[A-Za-z0-9]{36,}|[A-Za-z0-9]{16,}\b)|glpat-[\w-]{16,}(?:\.[\w-]+)*|hf_(?:[A-Za-z0-9]{34,}|[A-Za-z0-9]{16,}\b)|Bearer\s+[\w.~+/-]+=*|op:\/\/[^\s"']+|(?i:(?:https?:\/\/)?hooks\.slack(?:-gov)?\.com)\/services\/[A-Za-z0-9]+\/[A-Za-z0-9]+\/[A-Za-z0-9_-]{16,}|(?i:(?:https?:\/\/)?(?:(?:ptb|canary)\.)?discord(?:app)?\.com)\/api\/(?:v\d+\/)?webhooks\/\d+\/[A-Za-z0-9_-]{16,})/g;
// A title someone typed can hold one by mistake.
const title = (text) => String(text ?? "").replace(SECRET, "[redacted]");
// Worktree branches slugify and truncate titles to 32 chars, so union match spans from regexes and title-derived slugs.
const BRANCH_SECRET = /(?<![a-z0-9])(?:gh[pousr]-[a-z0-9]{16,}|github-pat-[a-z0-9]{16,}(?:-[a-z0-9]{7,})?|(?:sk|rk)-live-[a-z0-9]{16,}|akia[a-z0-9]{16}(?![a-z0-9])|aiza[a-z0-9_-]{16,35}|npm-(?:[a-z0-9]{36,}|[a-z0-9]{16,}\b)|hf-(?:[a-z0-9]{34,}|[a-z0-9]{16,}\b)|hooks-slack(?:-gov)?-com-services-[a-z0-9]+-[a-z0-9]+-[a-z0-9-]{16,}|(?:(?:ptb|canary)-)?discord(?:app)?-com-api-(?:v\d+-)?webhooks-\d+-[a-z0-9-]{16,})/gi;
const slugWords = (text, max = 32) => String(text ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "");
const isAlnum = (c) => (c >= 48 && c <= 57) || (c >= 97 && c <= 122);
function collectNeedles(lower, needles, spans) {
  const root = new Map(), long = [];
  for (const needle of needles) {
    const parts = needle.split("-");
    if (parts.length > 16) { long.push(needle); continue; }
    let node = root;
    for (let k = 0; k < parts.length; k++) {
      let child = node.get(parts[k]);
      if (!child) node.set(parts[k], child = { next: new Map(), end: false });
      if (k === parts.length - 1) child.end = true;
      node = child.next;
    }
  }
  if (root.size > 0) {
    const tokens = [...lower.matchAll(/[a-z0-9]+/g)].map((m) => [m.index, m.index + m[0].length, m[0]]);
    for (let i = 0; i < tokens.length; i++) {
      let entry = root.get(tokens[i][2]);
      if (!entry) continue;
      if (entry.end) spans.push([tokens[i][0], tokens[i][1]]);
      for (let j = i + 1; j < tokens.length; j++) {
        if (tokens[j][0] !== tokens[j - 1][1] + 1 || lower.charCodeAt(tokens[j - 1][1]) !== 45) break;
        entry = entry.next.get(tokens[j][2]);
        if (!entry) break;
        if (entry.end) spans.push([tokens[i][0], tokens[j][1]]);
      }
    }
  }
  for (const needle of long) {
    let from = 0;
    while ((from = lower.indexOf(needle, from)) !== -1) {
      const end = from + needle.length;
      if ((from === 0 || !isAlnum(lower.charCodeAt(from - 1))) && (end === lower.length || !isAlnum(lower.charCodeAt(end)))) {
        spans.push([from, end]);
        from = end;
      } else from += 1;
    }
  }
}
function redactBranch(branch, sources = []) {
  const out = String(branch ?? "");
  if (!out) return out;
  const spans = [];
  for (const re of [SECRET, BRANCH_SECRET]) {
    for (const m of out.matchAll(re)) spans.push([m.index, m.index + m[0].length]);
  }
  const needles = new Set();
  for (const src of sources) {
    if (!src) continue;
    const text = String(src), matches = text.match(SECRET);
    if (!matches) continue;
    const raw = slugWords(text);
    if (raw && raw.length <= out.length && slugWords(text.replace(SECRET, "0")) !== raw) needles.add(raw);
    for (const m of matches) {
      const part = slugWords(m, m.length);
      if (part && part.length <= out.length) needles.add(part);
    }
  }
  if (needles.size > 0) collectNeedles(out.replace(/[A-Z]/g, (c) => c.toLowerCase()), needles, spans);
  if (spans.length === 0) return out;
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let result = "", pos = 0, [curStart, curEnd] = spans[0];
  for (let i = 1; i < spans.length; i++) {
    const [s, e] = spans[i];
    if (s <= curEnd) { if (e > curEnd) curEnd = e; }
    else { result += out.slice(pos, curStart) + "[redacted]"; pos = curEnd; curStart = s; curEnd = e; }
  }
  return result + out.slice(pos, curStart) + "[redacted]" + out.slice(curEnd);
}

// A file that isn't there is empty; one that can't be read is an error, not an empty answer.
const absent = (error) => { if (error.code !== "ENOENT") throw error; };
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")) ?? {}; } catch (error) { absent(error); return {}; }
}

const window = (w) => (w ? { used_percentage: w.used_percentage ?? null, resets_at: w.resets_at ?? null } : null);
function quotas({ home }) {
  const dir = path.join(home, ".cache", "herdr-relevo"), out = {};
  let names = [];
  try { names = fs.readdirSync(dir); } catch (error) { absent(error); }
  for (const name of names) {
    const account = /^quota-([\w-]+)\.json$/.exec(name)?.[1];
    if (!account) continue;
    // Claude Code writes null until its first answer.
    const read = readJson(path.join(dir, name)), updated = read.updated ?? null, limits = read.rate_limits ?? {};
    out[account] = { updated, five_hour: window(limits.five_hour), seven_day: window(limits.seven_day),
      ...(Array.isArray(limits.groups) ? { groups: limits.groups.filter(Boolean).map((g) => ({ name: g.name ?? null, five_hour: window(g.five_hour), seven_day: window(g.seven_day) })) } : {}) };
  }
  return out;
}

// A run saved without a title is named by the first line of its prompt, and its branch by its title. Those stay here:
// only a run marked as titled shows them, and never one that opens its prompt.
const words = (text) => String(text ?? "").toLowerCase().replace(/\s+/g, " ").trim();
const opens = (name, prompt) => !words(name) || words(prompt).startsWith(words(name));

function runs({ appHome }) {
  const tasks = readJson(path.join(appHome, "relevo-workflow", "state.json")).tasks ?? [], goals = readJson(path.join(appHome, "relevo-goals.json")).goals ?? [];
  const byId = new Map(goals.map((g) => [g.id, g]));
  return tasks.map((task) => {
    const goal = byId.get(task.goalId), named = goal?.titled === true && !opens(goal.title, goal.criteria) && !opens(goal.title, task.criteria), own = named && !opens(task.title, task.criteria);
    return {
      run: named ? title(goal.title) : task.goalId, task: own ? title(task.title) : task.id, state: task.state, paused: Boolean(task.paused), attempt: task.round ?? null,
      writer: task.executor?.label ?? null, reviewer: task.reviewer?.label ?? null, branch: own && task.worktree?.branch ? redactBranch(task.worktree.branch, [goal?.title, task.title]) : null, pull_request: task.worktree?.prUrl ?? null,
    };
  });
}

// A car's note is Relevo's own words; what gh said is in `detail`, and stays on this computer.
const trains = ({ appHome }) => Object.values(readJson(path.join(appHome, TRAINS_FILE))).map((train) => ({
  repository: train.repo, base: train.base ? redactBranch(train.base) : train.base, status: stalled(train) ? "stopped" : train.status, updated: train.updatedAt,
  pull_requests: train.cars.map((car) => ({ number: car.number, title: title(car.title), url: car.url, status: car.status, note: car.note ? redactBranch(car.note, [car.title]) : null })),
}));

const tool = (name, description, read) => ({ name, description, read, inputSchema: { type: "object", properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true } });
export const TOOLS = [
  tool("relevo_quotas", "How much of each AI account's 5-hour and weekly quota is used, and when it resets", quotas),
  tool("relevo_runs", "Relevo's runs: each task's state, its writer and reviewer, its branch and pull request", runs),
  tool("relevo_land_trains", "The pull requests Relevo is merging in order, and where each one stands", trains),
];

export function handleMessage(msg, ctx) {
  if (msg?.jsonrpc !== "2.0" || typeof msg.method !== "string") return { jsonrpc: "2.0", id: msg?.id ?? null, error: { code: -32600, message: "Invalid Request" } };
  // A notification has no id and takes no answer.
  if (msg.id === undefined) return null;
  const ok = (result) => ({ jsonrpc: "2.0", id: msg.id, result }), fail = (code, message) => ({ jsonrpc: "2.0", id: msg.id, error: { code, message } });
  if (msg.method === "initialize") return ok({ protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "herdr-relevo", version: ctx.version } });
  if (msg.method === "ping") return ok({});
  if (msg.method === "tools/list") return ok({ tools: TOOLS.map(({ read: _read, ...shown }) => shown) });
  if (msg.method !== "tools/call") return fail(-32601, `Method not found: ${msg.method}`);
  const asked = TOOLS.find((x) => x.name === msg.params?.name);
  if (!asked) return fail(-32602, typeof msg.params?.name === "string" ? `Unknown tool: ${msg.params.name}` : "Name a tool");
  const args = msg.params?.arguments;
  if (args !== undefined && args !== null && (typeof args !== "object" || Array.isArray(args) || Object.keys(args).length > 0)) {
    return fail(-32602, `${asked.name} takes no arguments`);
  }
  try {
    return ok({ content: [{ type: "text", text: JSON.stringify(asked.read(ctx), null, 2) }] });
  } catch {
    return fail(-32603, `Relevo could not read what ${asked.name} answers with`);
  }
}

export async function runMcpServer({ env = process.env, input = process.stdin, output = process.stdout, home: homeOpt, appHome: appHomeOpt } = {}) {
  const home = homeOpt || env.RELEVO_HOME || env.HOME || defaultHome();
  const ctx = { home, appHome: appHomeOpt || env.HERDR_APP_HOME || path.join(home, ".config", "herdr-app"), version: versionOf(path.dirname(path.dirname(fileURLToPath(import.meta.url)))) };
  const say = (message) => output.write(`${JSON.stringify(message)}\n`);
  for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { say({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); continue; }
    const answer = handleMessage(msg, ctx);
    if (answer) say(answer);
  }
  return 0;
}
