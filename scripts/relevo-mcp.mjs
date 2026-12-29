// A read-only MCP server over stdio: quotas, runs and Land Trains, for the agent or tool that starts it. It reads Relevo's
// own files, opens no port, calls nobody and changes nothing. What it answers goes to that agent's model provider, so
// each tool picks its fields one by one, and prompts, commands, session titles and paths are not among them.
import path from "node:path";
import fs from "node:fs";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { TRAINS_FILE, stalled } from "../mods/relevo/lib/land-train.js";
import { defaultHome, versionOf } from "./relevo.mjs";

const SECRET = /(?<![A-Za-z0-9])(?:sk-[\w-]{16,}|(?:sk|rk)_live_[0-9A-Za-z]{16,}|gh[pousr]_\w{16,}|github_pat_\w{16,}|xox[abprs]-[\w-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|npm_(?:[A-Za-z0-9]{36,}|[A-Za-z0-9]{16,}\b)|glpat-[\w-]{16,}(?:\.[\w-]+)*|hf_(?:[A-Za-z0-9]{34,}|[A-Za-z0-9]{16,}\b)|Bearer\s+[\w.~+/-]+=*|op:\/\/[^\s"']+|(?:https?:\/\/)?hooks\.slack(?:-gov)?\.com\/services\/[A-Za-z0-9]+\/[A-Za-z0-9]+\/[A-Za-z0-9_-]{16,}|(?:https?:\/\/)?(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/[A-Za-z0-9_-]{16,})/g;
// A title someone typed can hold one by mistake.
const title = (text) => String(text ?? "").replace(SECRET, "[redacted]");
// Worktree branches slugify and truncate titles to 32 chars, so match both title-derived slugs and standalone branch tokens.
const BRANCH_SECRET = /(?<![a-z0-9])(?:gh[pousr]-[a-z0-9]{16,}|github-pat-[a-z0-9]{16,}(?:-[a-z0-9]{16,})?|(?:sk|rk)-live-[a-z0-9]{16,}|akia[a-z0-9]{16}(?![a-z0-9])|aiza[a-z0-9-]{16,}|npm-(?:[a-z0-9]{36,}|[a-z0-9]{16,}\b)|hf-(?:[a-z0-9]{34,}|[a-z0-9]{16,}\b)|hooks-slack(?:-gov)?-com-services-[a-z0-9]+-[a-z0-9]+-[a-z0-9-]{16,}|(?:(?:ptb|canary)-)?discord(?:app)?-com-api-(?:v\d+-)?webhooks-\d+-[a-z0-9-]{16,})/gi;
const slugWords = (text, max = 32) => String(text ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "");
const replaceSlug = (text, needle) => (needle ? text.replace(new RegExp(`(?<![a-z0-9])${needle}(?![a-z0-9])`, "gi"), "[redacted]") : text);
function redactBranch(branch, sources = []) {
  let out = String(branch ?? "");
  const raws = [], parts = [];
  for (const src of sources) {
    if (!src) continue;
    const text = String(src), matches = text.match(SECRET);
    if (!matches) continue;
    const raw = slugWords(text);
    if (raw && slugWords(text.replace(SECRET, "0")) !== raw) raws.push(raw);
    for (const m of matches) parts.push(slugWords(m, m.length));
  }
  for (const needle of raws.sort((a, b) => b.length - a.length)) out = replaceSlug(out, needle);
  for (const needle of parts.sort((a, b) => b.length - a.length)) out = replaceSlug(out, needle);
  return title(out).replace(BRANCH_SECRET, "[redacted]");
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
  pull_requests: train.cars.map((car) => ({ number: car.number, title: title(car.title), url: car.url, status: car.status, note: car.note ? title(car.note) : null })),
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
