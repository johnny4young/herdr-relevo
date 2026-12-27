import { home, readTextFile, run, setShared, spaces, shared, terminals } from "herdr";
import { FALLBACK } from "./config.js";
import * as config from "./config.js";
import { FIVE_HOURS, WEEK, windowOf, windowLabel } from "./lib/time.js";
import {
  MAX_STOP_AGE, MODEL_LIMITS, MODEL_LIMIT_SEEN, NEAR_FULL, ROUTING_PAUSED, SEPARATE_WEEKLY_MODELS,
  accountModelLimits, bestAlternate, clearModelLimit, modelFamily, modelLimitFor, modelLimitLabel,
  normalizeModelLimits, normalizePaused, pruneModelLimitsForQuotas, quotaRisk, quotaStrategy,
  separateWeeklyModel, setModelLimit, shouldMarkModelLimit, togglePaused, usedOf,
} from "./lib/quota-routing.js";
import { accountFor } from "./context.js";
import { ACCOUNTS, CODEX, accountOf, allAccounts, envPrefix, launchArgv, pos, spaceFor } from "./lib/launch.js";
import { shellArgv } from "./lib/session-env.js";
import { BG_JOB_ID, SESSION_UUID } from "./lib/elsewhere.js";
import { PROVIDERS, providerOf, providerOfApp, quotaOf } from "./lib/providers.js";

export const API_QUOTAS = "relevo.quota.api";
export const quotaError = (key) => shared(API_QUOTAS)?.[key]?.error ?? null;

export { ACCOUNTS, CODEX, OTHERS, accountOf, allAccounts, findAccount, forkArgv, launchArgv, providerFor } from "./lib/launch.js";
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
  const out = {}, api = shared(API_QUOTAS) ?? {}, allTerms = terminals(), userHome = home();
  const now = Date.now() / 1000;
  await Promise.all(allAccounts().map(async (p) => {
    // What an agent just reported beats a usage report read minutes ago.
    const reported = providerOf(p).reportsQuota ? reportedQuota(providerOf(p), allTerms) : null;
    if (reported) {
      out[p.key] = reported;
      return;
    }
    let file = null;
    try {
      file = JSON.parse(await readTextFile(`${userHome}/.cache/herdr-relevo/${p.file}`) ?? "null");
    } catch {
      file = null;
    }
    const fromApi = api[p.key]?.rate_limits ? api[p.key] : null;
    const sources = [fromApi, file].filter(Boolean).sort((a, b) => (b.updated || 0) - (a.updated || 0));
    if (!sources.length) {
      out[p.key] = null;
      return;
    }
    const groups = sources.find((s) => s.rate_limits?.groups)?.rate_limits.groups;
    out[p.key] = fromClaude({
      updated: sources[0].updated,
      rate_limits: { five_hour: currentWindow(sources, "five_hour", now), seven_day: currentWindow(sources, "seven_day", now) },
    });
    // A CLI whose models draw on separate quotas (Antigravity: Gemini, Claude/GPT) shows each one.
    if (groups?.length > 1) {
      out[p.key].groups = groups.map((g) => ({ name: g.name, label: g.label, ...fromClaude({ updated: sources[0].updated, rate_limits: g }) }));
    }
  }));
  pruneModelLimits(out, now);
  return out;
}

// A CLI is full while one of its agents reports its quota reached.
export function reportedQuota(provider, list) {
  const hit = list.map((k) => providerOfApp(k.agent) === provider && quotaOf(k.report?.msg)).find(Boolean);
  return hit ? { updated: Math.floor(Date.now() / 1000), h5: windowOf(100, hit.resets, FIVE_HOURS), d7: null } : null;
}

export const full = (q) => (q?.h5?.pct >= 100 ? "5h" : q?.d7?.pct >= 100 ? windowLabel(q.d7, "7d") : null);

// Past this share of either window (or filling within 15 min) a new agent starts on another account.
export {
  MAX_STOP_AGE, MODEL_LIMITS, MODEL_LIMIT_SEEN, NEAR_FULL, ROUTING_PAUSED, SEPARATE_WEEKLY_MODELS,
  accountModelLimits, clearModelLimit, modelFamily, modelLimitFor, modelLimitLabel,
  normalizeModelLimits, pruneModelLimitsForQuotas, separateWeeklyModel, setModelLimit, shouldMarkModelLimit,
};
export const hasRoom = (q, opts = {}) => !quotaRisk(q, opts) && usedOf(q) < NEAR_FULL;
export const pausedAccounts = () => normalizePaused(shared(ROUTING_PAUSED));
export const isRoutingPaused = (key) => pausedAccounts().has(key);

function saveModelLimits(next) {
  const value = Object.keys(next).length ? next : null;
  const prev = shared(MODEL_LIMITS) ?? null;
  if (JSON.stringify(value) !== JSON.stringify(prev)) setShared(MODEL_LIMITS, value);
}

export const modelLimits = (now = Date.now() / 1000) => normalizeModelLimits(shared(MODEL_LIMITS), now);

export function markModelExhausted(account, model, quota, stopAt = Date.now() / 1000, { limitKind = "unknown", now = Date.now() / 1000 } = {}) {
  if (!shouldMarkModelLimit({ model, quota, stopAt, limitKind, now })) return false;
  const inferred = limitKind !== "model" && !(Number.isFinite(quota?.updated) && quota.updated >= stopAt);
  saveModelLimits(setModelLimit(shared(MODEL_LIMITS), account, model, quota, { stopAt, now, inferred }));
  return true;
}

export function clearModelExhausted(account, model = null, now = Date.now() / 1000) {
  saveModelLimits(clearModelLimit(shared(MODEL_LIMITS), account, model, now));
}

export function clearModelOnSuccess(account, model, at, now = Date.now() / 1000) {
  const mark = modelLimitFor(shared(MODEL_LIMITS), account, model, now);
  if (!mark || !Number.isFinite(at) || at <= mark.at) return false;
  clearModelExhausted(account, mark.family, now);
  return true;
}

export function pruneModelLimits(quotas, now = Date.now() / 1000) {
  const raw = shared(MODEL_LIMITS);
  if (!raw || !Object.keys(raw).length) return {};
  const next = pruneModelLimitsForQuotas(raw, quotas, now);
  saveModelLimits(next);
  return next;
}

// QUOTA_STRATEGY, paused accounts and per-model limits, for every caller that picks an alternate; tests may override any.
export const routing = (opts = {}) => ({
  ...opts,
  strategy: opts.strategy ?? quotaStrategy(config),
  disabled: opts.disabled != null ? normalizePaused(opts.disabled) : pausedAccounts(),
  modelLimits: opts.modelLimits !== undefined ? opts.modelLimits : modelLimits(opts.now),
});
export function toggleRoutingPause(key) {
  const next = togglePaused(shared(ROUTING_PAUSED), key);
  setShared(ROUTING_PAUSED, next);
  return next.includes(key);
}

// The repo's account unless it is full, filling soon, paused or model-capped; then the best fallback per QUOTA_STRATEGY.
export const pickAccount = (repo, quotas, opts = {}) => withRoom(accountFor(repo), quotas, opts);

export function withRoom(key, quotas, opts = {}) {
  const routeOpts = routing(opts), paused = routeOpts.disabled.has(key);
  const modelLimit = modelLimitFor(routeOpts.modelLimits, key, routeOpts.model, routeOpts.now);
  const risk = paused ? null : quotaRisk(quotas?.[key], { ...routeOpts, modelLimit });
  if (!paused && !risk) return { key, note: null };
  const alt = bestAlternate(key, FALLBACK, quotas, routeOpts);
  if (!alt) return { key, note: paused ? `${accountOf(key).label} routing paused — no alternate with room` : null };
  const why = alt.reason ? ` (${alt.reason})` : "";
  const trigger = paused ? "routing paused" : risk.reason;
  return { key: alt.key, note: `${accountOf(key).label} ${trigger} — using ${accountOf(alt.key).label}${why}` };
}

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
export function openInFolder({ name, folder, tab, argv, focus = true }) {
  const space = spaceFor(spaces(), { name, folder });
  const behind = focus ? {} : { focus };
  if (space) run("tab.new", { space: space.id, name: tab, folder, argv, ...behind });
  else run("space.new", { name, folder, tab, argv, machine: "", ...behind });
}

// Runs in the repo's own space (or a new one), not in whichever space is shown.
export function launchInRepo({ repo, folder, tab, account, prompt }) {
  openInFolder({ name: repo.split("/").pop(), folder, tab, argv: launchArgv(account, prompt) });
}

export function chip(div, p, size = 17) {
  return div().size(size).flex_none().rounded(4).bg(p.bg).text_color(p.fg).text_size(size * 0.6).font_semibold()
    .flex().items_center().justify_center()
    .child(p.letter);
}
