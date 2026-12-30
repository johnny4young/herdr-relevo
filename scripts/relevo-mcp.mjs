// A read-only MCP server over stdio: quotas, runs and Land Trains, for the agent or tool that starts it. It reads Relevo's
// own files, opens no port, calls nobody and changes nothing. What it answers goes to that agent's model provider, so
// each tool picks its fields one by one, and prompts, commands, session titles and paths are not among them.
import path from "node:path";
import fs from "node:fs";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { TRAINS_FILE, stalled } from "../mods/relevo/lib/land-train.js";
import { defaultHome, versionOf } from "./relevo.mjs";

const SECRET = /(?<![A-Za-z0-9])(?:[sr]k_live_[A-Za-z0-9]{16,}|gh[pousr]_\w{16,}|github_pat_\w{16,}|glpat-[\w-]{16,}(?:\.[\w-]+)*|xox[abprs]-[\w-]{10,}|AKIA[0-9A-Z]{16}|AIza[\w-]{35}|(?:npm|hf)_[A-Za-z0-9]{16,}|Bearer\s+[\w.~+/-]+=*|op:\/\/[^\s"']+)/g;
const SK = /(?<![A-Za-z0-9])sk-[\w-]{16,}/g;
const WEBHOOK = /(?:https?:\/\/)?(?:hooks\.slack(?:-gov)?\.com\/(?:services|triggers|workflows)|(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks)\/[\w/-]{16,}/gi;
// A token as a branch holds it: in lowercase and dashes, and cut short. Words follow "sk-" in plain names, so it needs an unbroken run.
const SLUG = /(?<![a-z0-9])(?:(?:gh[pousr]|github-pat|rk-live|npm|hf|sk(?:-\w{1,12}){0,3})-[a-z0-9]{16}|akia[a-z0-9]{16}|aiza[\w-]{16})/i;
const branches = (text) => String(text ?? "").replace(SECRET, "[redacted]").replace(WEBHOOK, "[redacted]").replace(/\S+/g, (word) => (SLUG.test(word) ? "[redacted]" : word));
// A title someone typed can hold one by mistake.
const title = (text) => branches(text).replace(SK, "[redacted]");
// What runSlug keeps of a title.
const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-/, "").slice(0, 32).replace(/-$/, "");
// An adopted branch can be named after another run's title.
const secretSlugs = (items) => items.map((x) => String(x.title ?? "")).filter((text) => title(text) !== text).map(slug);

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
  const cut = secretSlugs([...goals, ...tasks]), runBranch = (name) => (cut.some((part) => name.includes(part)) ? "[redacted]" : branches(name));
  return tasks.map((task) => {
    const goal = byId.get(task.goalId), named = goal?.titled === true && !opens(goal.title, goal.criteria) && !opens(goal.title, task.criteria), own = named && !opens(task.title, task.criteria);
    return {
      run: named ? title(goal.title) : task.goalId, task: own ? title(task.title) : task.id, state: task.state, paused: Boolean(task.paused), attempt: task.round ?? null,
      writer: task.executor?.label ?? null, reviewer: task.reviewer?.label ?? null, branch: own && task.worktree?.branch ? runBranch(task.worktree.branch) : null, pull_request: task.worktree?.prUrl ?? null,
    };
  });
}

// A car's note is Relevo's own words; what gh said is in `detail`, and stays on this computer.
const trains = ({ appHome }) => Object.values(readJson(path.join(appHome, TRAINS_FILE))).map((train) => ({
  repository: train.repo, base: train.base ? branches(train.base) : train.base, status: stalled(train) ? "stopped" : train.status, updated: train.updatedAt,
  pull_requests: train.cars.map((car) => ({ number: car.number, title: title(car.title), url: car.url, status: car.status, note: car.note ? branches(car.note) : null })),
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
