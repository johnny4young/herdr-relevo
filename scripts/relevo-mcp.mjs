#!/usr/bin/env node
// Local read-only MCP server for Relevo over stdio JSON-RPC 2.0.
// Reads local state/snapshots only and strips secret-like fields before returning any payload.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const SERVER_INFO = { name: "herdr-relevo", version: "0.29.0" };
const SECRET_KEY_RE = /(?:token|secret|password|passwd|auth|cookie|credential|api[-_]?key|private[-_]?key|bearer)/i;
const SECRET_VAL_RE = /\b(?:sk-ant-[A-Za-z0-9_-]+|gh[pousr]_[A-Za-z0-9_]+|Bearer\s+[A-Za-z0-9._-]+|op:\/\/[^\s"']+)\b/g;

export const TOOLS = [
  {
    name: "relevo_status",
    description: "Read-only summary of Relevo local state: open runs, active land trains, quota snapshot count, and latest usage update.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "relevo_quotas",
    description: "Read-only account quota snapshots (5h/7d percentages, resets, model groups) from ~/.cache/herdr-relevo/.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "relevo_prs",
    description: "Read-only view of Relevo PR-linked tasks, active Land Trains, and cached PR summaries.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "relevo_agents",
    description: "Read-only summary of active run agents, recent sessions, and local Glance agent snapshot when present.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

// Recursively strips sensitive keys and redacts credential-shaped strings before returning data over MCP.
export function sanitize(value) {
  if (value == null) return value;
  if (typeof value === "string") return value.replace(SECRET_VAL_RE, "[REDACTED]");
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(sanitize);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_KEY_RE.test(k)) continue;
    out[k] = sanitize(v);
  }
  return out;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

export function readQuotas({ home }) {
  const dir = path.join(home, ".cache", "herdr-relevo");
  if (!fs.existsSync(dir)) return {};
  const out = {};
  for (const name of fs.readdirSync(dir)) {
    const m = /^quota-([A-Za-z0-9_-]+)\.json$/.exec(name);
    if (!m) continue;
    const raw = readJson(path.join(dir, name));
    if (!raw || typeof raw !== "object") continue;
    const rl = raw.rate_limits ?? {};
    out[m[1]] = sanitize({
      updated: raw.updated ?? null,
      five_hour: rl.five_hour ? { used_percentage: rl.five_hour.used_percentage, resets_at: rl.five_hour.resets_at ?? null } : null,
      seven_day: rl.seven_day ? { used_percentage: rl.seven_day.used_percentage, resets_at: rl.seven_day.resets_at ?? null } : null,
      ...(Array.isArray(rl.groups) ? { groups: rl.groups.map((g) => ({ name: g.name, label: g.label, five_hour: g.five_hour ?? null, seven_day: g.seven_day ?? null })) } : {}),
    });
  }
  return out;
}

export function readLocalState({ home, appHome }) {
  const workflow = readJson(path.join(appHome, "relevo-workflow", "state.json"));
  const trains = readJson(path.join(appHome, "relevo-workflow", "trains.json")) ?? {};
  const usage = readJson(path.join(home, ".local", "state", "relevo", "usage", "report.json"));
  const glance = readJson(path.join(appHome, "relevo-glance", "snapshot.json"));
  const manifest = readJson(path.join(appHome, "relevo-install", "installed.json"));
  return { workflow, trains, usage, glance, manifest };
}

export function callTool(name, _args, ctx) {
  const state = readLocalState(ctx);
  if (name === "relevo_status") {
    const quotas = readQuotas(ctx);
    const tasks = state.workflow?.tasks ?? [];
    const goals = state.workflow?.goals ?? [];
    const trains = Object.values(state.trains ?? {});
    return sanitize({
      version: state.manifest?.version ?? null,
      accounts: Object.keys(quotas),
      goals: { total: goals.length, open: goals.filter((g) => !g.archived && g.status !== "closed").length },
      tasks: {
        total: tasks.length,
        running: tasks.filter((t) => t.state === "running").length,
        blocked: tasks.filter((t) => t.state === "blocked").length,
        needsReview: tasks.filter((t) => t.state === "needs_review").length,
      },
      trains: { total: trains.length, running: trains.filter((t) => t.status === "running").length, paused: trains.filter((t) => t.status === "paused").length },
      usageUpdated: state.usage?.updated ?? null,
    });
  }
  if (name === "relevo_quotas") {
    return readQuotas(ctx);
  }
  if (name === "relevo_prs") {
    const tasks = (state.workflow?.tasks ?? []).filter((t) => t.pr).map((t) => ({
      id: t.id, title: t.title, state: t.state, pr: t.pr,
    }));
    const glancePrs = (state.glance?.items ?? []).filter((i) => i.kind === "pr" || i.kind === "land");
    return sanitize({
      trains: Object.values(state.trains ?? {}),
      taskPrs: tasks,
      snapshotPrs: glancePrs,
    });
  }
  if (name === "relevo_agents") {
    const runAgents = (state.workflow?.tasks ?? [])
      .filter((t) => ["running", "blocked", "needs_review"].includes(t.state))
      .map((t) => ({ id: t.id, title: t.title, state: t.state, executor: t.executor?.address ?? null, reviewer: t.reviewer?.address ?? null }));
    const recentSessions = (state.usage?.sessions ?? []).slice(0, 20).map((s) => ({
      id: s.id, account: s.account, surface: s.surface, project: s.project, title: s.title, last: s.last,
    }));
    const glanceAgents = (state.glance?.agents ?? []);
    return sanitize({ runAgents, glanceAgents, recentSessions });
  }
  throw Error(`Unknown tool: ${name}`);
}

export function handleMessage(msg, ctx) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
    return { jsonrpc: "2.0", id: msg?.id ?? null, error: { code: -32600, message: "Invalid Request" } };
  }
  // Notifications carry no id and expect no reply.
  if (msg.id === undefined) return null;
  const ok = (result) => ({ jsonrpc: "2.0", id: msg.id, result });
  const err = (code, message) => ({ jsonrpc: "2.0", id: msg.id, error: { code, message } });

  if (msg.method === "initialize") {
    return ok({ protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: SERVER_INFO });
  }
  if (msg.method === "ping") return ok({});
  if (msg.method === "tools/list") return ok({ tools: TOOLS });
  if (msg.method === "tools/call") {
    const name = msg.params?.name;
    try {
      const data = callTool(name, msg.params?.arguments ?? {}, ctx);
      return ok({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }], isError: false });
    } catch (error) {
      return ok({ content: [{ type: "text", text: String(error?.message ?? error) }], isError: true });
    }
  }
  return err(-32601, `Method not found: ${msg.method}`);
}

export function runMcpServer({ env = process.env, input = process.stdin, output = process.stdout } = {}) {
  const home = env.HOME ?? os.homedir();
  const appHome = env.HERDR_APP_HOME || path.join(home, ".config", "herdr-app");
  const ctx = { home, appHome };
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); }
    catch {
      output.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`);
      return;
    }
    const reply = handleMessage(msg, ctx);
    if (reply) output.write(`${JSON.stringify(reply)}\n`);
  });
  return new Promise((resolve) => rl.on("close", () => resolve(0)));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runMcpServer();
}
