import { home, readTextFile, run, setShared, spaces, shared, terminals } from "herdr";
import { ACCOUNTS as CONFIGURED, CODEX as CODEX_ACCOUNT, FALLBACK } from "./config.js";
import * as config from "./config.js";
import { FIVE_HOURS, WEEK, windowOf, windowLabel } from "./lib/time.js";
import { NEAR_FULL, ROUTING_PAUSED, bestAlternate, normalizePaused, quotaRisk, quotaStrategy, togglePaused, usedOf } from "./lib/quota-routing.js";
import { accountFor } from "./context.js";
import { shellArgv } from "./lib/session-env.js";
import { BG_JOB_ID } from "./lib/elsewhere.js";
import { PROVIDERS, providerOf, providerOfApp, quotaOf } from "./lib/providers.js";

export const API_QUOTAS = "relevo.quota.api";
export const quotaError = (key) => shared(API_QUOTAS)?.[key]?.error ?? null;

// `file` is the statusline's quota snapshot for that account.
const withFile = (a, provider) => ({ ...a, provider: a.provider ?? provider, file: `quota-${a.key}.json` });
export const ACCOUNTS = CONFIGURED.map((a) => withFile(a, "claude"));
export const CODEX = withFile(CODEX_ACCOUNT, "codex");
// The other CLIs with one login each, added from Reviews when Relevo finds them.
export const OTHERS = (config.OTHER_CLIS ?? []).map((a) => withFile(a, a.provider));

// Every account the config names, on or off.
export const allAccounts = () => [...ACCOUNTS, CODEX, ...OTHERS];
export const findAccount = (key) => allAccounts().find((p) => p.key === key) ?? null;
export const accountOf = (key) => findAccount(key) ?? ACCOUNTS[0];
export const providerFor = (key) => providerOf(accountOf(key));
export const knownAccount = (key) => allAccounts().some((a) => a.key === key);
// The accounts whose own Claude Code files (history, transcripts) Relevo reads.
export const claudeAccounts = () => ACCOUNTS.filter((a) => providerOf(a) === PROVIDERS.claude && a.claudeDir);
// Which CLIs the machine has, { bin: boolean }: Reviews looks once. One not looked for yet counts as there.
export const CLI_FOUND = "relevo.cli.found";
export const cliFound = (bin) => shared(CLI_FOUND)?.[bin] !== false;
// A one-login CLI is off with USE_CODEX = false (Codex) or `on: false` (the others), and on a machine without it:
// then it stays out of every list and every default.
export const isOn = (a) => {
  const p = providerOf(a);
  if (p.caps.accounts) return true;
  return (a.key === CODEX.key ? config.USE_CODEX !== false : a.on !== false) && cliFound(p.bin);
};
export const codexOn = () => isOn(CODEX);
export const agentAccounts = () => allAccounts().filter(isOn);
// The accounts whose CLI Relevo can run unattended: Runs and Deep review offer only these.
export const runnableAccounts = () => agentAccounts().filter((a) => providerOf(a).caps.runs);

export { shellArgv } from "./lib/session-env.js";

const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const pos = (n) => (n < 10 ? `"$${n}"` : `"\${${n}}"`);

// Env values travel as positional parameters, never interpolated into the shell text.
function envPrefix(env, start = 1) {
  if (env == null) return { prefix: "", values: [] };
  if (typeof env !== "object") throw Error("Invalid env map");
  const proto = Object.getPrototypeOf(env);
  if (proto !== Object.prototype && proto !== null) throw Error("Invalid env map");
  const assigns = [], values = [];
  for (const [name, raw] of Object.entries(env)) {
    if (!ENV_NAME.test(name)) throw Error(`Invalid env var name: ${name}`);
    if (raw == null || typeof raw === "object" || typeof raw === "symbol" || typeof raw === "function") {
      throw Error(`Invalid env var value for ${name}`);
    }
    const value = String(raw);
    if (value.includes("\0")) throw Error(`Invalid env var value for ${name}`);
    assigns.push(`${name}=${pos(start + values.length)}`);
    values.push(value);
  }
  return { prefix: assigns.length ? `export ${assigns.join(" ")}; ` : "", values };
}

// `args` go before the prompt as positional parameters, never into the shell text.
export function launchArgv(key, prompt, args = [], { guardBin = null, env = null } = {}) {
  const p = accountOf(key), lead = prompt ? providerOf(p).promptArgs(prompt) : [];
  const guardPrefix = guardBin ? '[ -d "$1" ] && export PATH="$1:$PATH" HERDR_GUARD_SESSION="${HC_SESSION:-default}"; ' : "";
  const guardArgs = guardBin ? [guardBin] : [];
  const { prefix: envAssign, values: envValues } = envPrefix(env, 1 + guardArgs.length);
  const shift = guardArgs.length + envValues.length;
  const ref = (from) => (_, i) => ` ${pos(i + from)}`;
  return shellArgv(
    `${guardPrefix}${envAssign}${p.launcher}${args.map(ref(lead.length + 1 + shift)).join("")}${lead.map(ref(1 + shift)).join("")}`,
    ...guardArgs,
    ...envValues,
    ...lead,
    ...args,
  );
}


export function fromClaude(json) {
  const r = json?.rate_limits ?? {};
  return {
    updated: json?.updated ?? 0,
    h5: windowOf(r.five_hour?.used_percentage, r.five_hour?.resets_at, FIVE_HOURS),
    d7: windowOf(r.seven_day?.used_percentage, r.seven_day?.resets_at, r.seven_day?.window_seconds ?? WEEK),
  };
}

// The newest source that still has this window: one without it, or whose window ended, says nothing about the current one.
export function currentWindow(sources, name, now) {
  const known = sources.map((s) => s.rate_limits?.[name]).filter((w) => w?.used_percentage != null);
  return known.find((w) => !w.resets_at || w.resets_at > now) ?? known[0];
}

// The usage endpoint (shared state) and the statusline snapshot (file), window by window.
export async function loadClaudeQuotas() {
  const out = {}, api = shared(API_QUOTAS) ?? {};
  for (const p of allAccounts()) {
    // What an agent just reported beats a usage report read minutes ago.
    const reported = providerOf(p).reportsQuota ? reportedQuota(providerOf(p), terminals()) : null;
    if (reported) {
      out[p.key] = reported;
      continue;
    }
    let file = null;
    try {
      file = JSON.parse(await readTextFile(`${home()}/.cache/herdr-relevo/${p.file}`) ?? "null");
    } catch {
      file = null;
    }
    const fromApi = api[p.key]?.rate_limits ? api[p.key] : null;
    const sources = [fromApi, file].filter(Boolean).sort((a, b) => (b.updated || 0) - (a.updated || 0));
    if (!sources.length) {
      out[p.key] = null;
      continue;
    }
    const now = Date.now() / 1000, groups = sources.find((s) => s.rate_limits?.groups)?.rate_limits.groups;
    out[p.key] = fromClaude({
      updated: sources[0].updated,
      rate_limits: { five_hour: currentWindow(sources, "five_hour", now), seven_day: currentWindow(sources, "seven_day", now) },
    });
    // A CLI whose models draw on separate quotas (Antigravity: Gemini, Claude/GPT) shows each one.
    if (groups?.length > 1) {
      out[p.key].groups = groups.map((g) => ({ name: g.name, label: g.label, ...fromClaude({ updated: sources[0].updated, rate_limits: g }) }));
    }
  }
  return out;
}

// A CLI is full while one of its agents reports its quota reached.
export function reportedQuota(provider, list) {
  const hit = list.map((k) => providerOfApp(k.agent) === provider && quotaOf(k.report?.msg)).find(Boolean);
  return hit ? { updated: Math.floor(Date.now() / 1000), h5: windowOf(100, hit.resets, FIVE_HOURS), d7: null } : null;
}

export const full = (q) => (q?.h5?.pct >= 100 ? "5h" : q?.d7?.pct >= 100 ? windowLabel(q.d7, "7d") : null);

// Past this share of either window (or filling within 15 min) a new agent starts on another account.
export { NEAR_FULL, ROUTING_PAUSED };
export const hasRoom = (q) => !quotaRisk(q) && usedOf(q) < NEAR_FULL;
export const pausedAccounts = () => normalizePaused(shared(ROUTING_PAUSED));
export const isRoutingPaused = (key) => pausedAccounts().has(key);
// QUOTA_STRATEGY and the paused accounts, for every caller that picks an alternate; tests may override either.
export const routing = (opts = {}) => ({
  ...opts,
  strategy: opts.strategy ?? quotaStrategy(config),
  disabled: opts.disabled != null ? normalizePaused(opts.disabled) : pausedAccounts(),
});
export function toggleRoutingPause(key) {
  const next = togglePaused(shared(ROUTING_PAUSED), key);
  setShared(ROUTING_PAUSED, next);
  return next.includes(key);
}

// The repo's account unless it is full, filling soon or paused; then the best fallback per QUOTA_STRATEGY.
export const pickAccount = (repo, quotas, opts = {}) => withRoom(accountFor(repo), quotas, opts);

export function withRoom(key, quotas, opts = {}) {
  const routeOpts = routing(opts), paused = routeOpts.disabled.has(key);
  const risk = paused ? null : quotaRisk(quotas?.[key], routeOpts);
  if (!paused && !risk) return { key, note: null };
  const alt = bestAlternate(key, FALLBACK, quotas, routeOpts);
  if (!alt) return { key, note: paused ? `${accountOf(key).label} routing paused — no alternate with room` : null };
  const why = alt.reason ? ` (${alt.reason})` : "";
  const trigger = paused ? "routing paused" : risk.reason;
  return { key: alt.key, note: `${accountOf(key).label} ${trigger} — using ${accountOf(alt.key).label}${why}` };
}

const SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export { BG_JOB_ID };
// The session id goes as a positional parameter, never into the shell text.
export const resumeArgv = (key, id, { env = null } = {}) => {
  if (!SESSION_UUID.test(String(id ?? ""))) throw Error("Invalid session id");
  const { prefix, values } = envPrefix(env, 1);
  return shellArgv(`${prefix}${accountOf(key).launcher} --resume ${pos(values.length + 1)}`, ...values, id);
};

// Attaches to a Claude background session, tagging this terminal while attached so Reviews hides the duplicate.
export const attachArgv = (key, jobId) => {
  if (!BG_JOB_ID.test(String(jobId ?? ""))) throw Error("Invalid background job id");
  const script = [
    'hc=hc; command -v hc >/dev/null || hc="$HOME/.local/bin/hc"',
    '[ -n "${HC_TERMINAL_ID:-}" ] && "$hc" label "$HC_TERMINAL_ID" "agent.bg-attach=$1" >/dev/null 2>&1',
    'trap \'[ -n "${HC_TERMINAL_ID:-}" ] && "$hc" label "$HC_TERMINAL_ID" agent.bg-attach= >/dev/null 2>&1\' EXIT',
    `${accountOf(key).launcher} attach "$1"`,
  ].join("; ");
  return shellArgv(script, jobId);
};

// A tab in the folder's space, else in the repo's, else a new space.
export function openInFolder({ name, folder, tab, argv }) {
  const space = spaces().find((s) => !s.machine && s.folder === folder)
    ?? spaces().find((s) => !s.machine && s.name === name);
  if (space) run("tab.new", { space: space.id, name: tab, folder, argv });
  else run("space.new", { name, folder, tab, argv, machine: "" });
}

// Runs in the repo's own space (or a new one), not in whichever space is shown.
export function launchInRepo({ repo, folder, tab, account, prompt }) {
  openInFolder({ name: repo.split("/").pop(), folder, tab, argv: launchArgv(account, prompt) });
}

export function chip(div, p, size = 17) {
  return div().size(size).flex_none().rounded(5).bg(p.bg).text_color(p.fg).text_size(size * 0.6).font_semibold()
    .flex().items_center().justify_center()
    .child(p.letter);
}
