import { home, notify, readTextFile, run, setShared, spaces, shared, terminals } from "herdr";
import { FALLBACK } from "./config.js";
import * as config from "./config.js";
import { FIVE_HOURS, fromClaude, windowOf, windowLabel } from "./lib/time.js";
import { FABLE_LIMITS, NEAR_FULL, ROUTING_PAUSED, bestAlternate, fableLimit, isWaitStrategy, movedRoute, normalizePaused, quotaRisk, quotaStrategy, togglePaused, usedOf } from "./lib/quota-routing.js";
import { accountFor } from "./context.js";
import { ACCOUNTS, CODEX_ACCOUNTS, accountOf, allAccounts, envPrefix, launchAccount, launchArgv, pos, providerFor, spaceFor } from "./lib/launch.js";
import { terminalAccount } from "./lib/handoff.js";
import { shellArgv } from "./lib/session-env.js";
import { BG_JOB_ID, SESSION_UUID } from "./lib/elsewhere.js";
import { PROVIDERS, providerOf, providerOfApp, quotaOf } from "./lib/providers.js";

export const API_QUOTAS = "relevo.quota.api";
export const quotaError = (key) => shared(API_QUOTAS)?.[key]?.error ?? null;

export { ACCOUNTS, CODEX, CODEX_ACCOUNTS, OTHERS, accountOf, allAccounts, findAccount, forkArgv, launchArgv, providerFor, resolveAccount } from "./lib/launch.js";
export const knownAccount = (key) => allAccounts().some((a) => a.key === key);
// The accounts whose own Claude Code files (history, transcripts) Relevo reads.
export const claudeAccounts = () => ACCOUNTS.filter((a) => providerOf(a) === PROVIDERS.claude && a.claudeDir);
// Which CLIs the machine has, { bin: boolean }: Reviews looks once. One not looked for yet counts as there.
export const CLI_FOUND = "relevo.cli.found";
export const cliFound = (bin) => shared(CLI_FOUND)?.[bin] !== false;
// Codex accounts follow USE_CODEX and CLI availability; other one-login CLIs follow `on !== false` and CLI availability.
export const isOn = (a) => {
  const p = providerOf(a);
  if (p === PROVIDERS.codex) return config.USE_CODEX !== false && a.on !== false && cliFound(p.bin);
  if (p.caps.accounts) return true;
  return a.on !== false && cliFound(p.bin);
};
export const codexAccounts = () => CODEX_ACCOUNTS.filter(isOn);
export const codexOn = () => codexAccounts().length > 0;
export const canPauseAccount = (key) => {
  const p = providerFor(key);
  return p === PROVIDERS.claude || (p === PROVIDERS.codex && CODEX_ACCOUNTS.length > 1);
};
export const terminalAccountOf = (terminal) => terminalAccount(terminal, { accounts: allAccounts(), home: home() });
export const agentAccounts = () => allAccounts().filter(isOn);
// The accounts whose CLI Relevo can run unattended: Runs and Deep review offer only these.
export const runnableAccounts = () => agentAccounts().filter((a) => providerOf(a).caps.runs);

export { shellArgv } from "./lib/session-env.js";
export { fromClaude };

const hasRateReading = (rl) => Boolean(rl && (
  rl.five_hour?.used_percentage != null
  || rl.seven_day?.used_percentage != null
  || rl.groups?.length
  || rl.blocked
  || rl.notice
));

const blockOf = (denied) => { const reason = denied.spend ?? denied.ordinary; return reason ? { reason, denied } : null; };

// The block left after a new read: each signal that denied use holds it until a read answers for that signal.
function blockAfter(old, rl) {
  const held = Object.fromEntries(Object.entries(old?.denied ?? {}).filter(([signal]) => rl.block_unknown?.[signal]));
  if (!Object.keys(held).length) return rl.blocked;
  if (!rl.blocked) return blockOf(held);
  const denied = { ...held, ...rl.blocked.denied };
  return rl.blocked.resets ? blockOf(denied) : { ...rl.blocked, denied };
}

// Reconciles a new poll with prior API quotas so a failed or empty read never wipes an active block, except a limit
// that resets by itself.
export function mergeApiQuotas(prev, next) {
  const out = {};
  for (const [key, entry] of Object.entries(next ?? {})) {
    const old = prev?.[key], oldBlock = old?.rate_limits?.blocked;
    const rl = entry?.rate_limits, read = hasRateReading(rl) || rl?.block_clear;
    const blocked = read ? blockAfter(oldBlock, rl) : oldBlock?.resets ? null : oldBlock;
    if (!read && !blocked) { out[key] = entry; continue; }
    const { blocked: _was, block_unknown: _unknown, block_clear: _clear, ...limits } = read ? rl : old.rate_limits;
    out[key] = { ...(read ? entry : { ...old, ...(entry?.error ? { error: entry.error } : {}) }), rate_limits: blocked ? { ...limits, blocked } : limits };
  }
  return out;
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
    const fromApi = hasRateReading(api[p.key]?.rate_limits) ? api[p.key] : null;
    const sources = [fromApi, file].filter(Boolean).sort((a, b) => (b.updated || 0) - (a.updated || 0));
    if (!sources.length) {
      out[p.key] = null;
      return;
    }
    const groups = sources.find((s) => s.rate_limits?.groups)?.rate_limits.groups;
    const rl0 = sources[0].rate_limits ?? {};
    out[p.key] = fromClaude({
      updated: sources[0].updated,
      rate_limits: {
        five_hour: currentWindow(sources, "five_hour", now),
        seven_day: currentWindow(sources, "seven_day", now),
        ...(rl0.blocked ? { blocked: rl0.blocked } : {}),
        ...(rl0.notice ? { notice: rl0.notice } : {}),
      },
    });
    // A CLI whose models draw on separate quotas (Antigravity: Gemini, Claude/GPT) shows each one.
    if (groups?.length > 1) {
      out[p.key].groups = groups.map((g) => ({ name: g.name, label: g.label, ...fromClaude({ updated: sources[0].updated, rate_limits: g }) }));
    }
  }));
  return out;
}

// A CLI is full while one of its agents reports its quota reached.
export function reportedQuota(provider, list) {
  const hit = list.map((k) => providerOfApp(k.agent) === provider && quotaOf(k.report?.msg)).find(Boolean);
  return hit ? { updated: Math.floor(Date.now() / 1000), h5: windowOf(100, hit.resets, FIVE_HOURS), d7: null } : null;
}

export const full = (q) => (q?.blocked ? q.blocked.reason : q?.h5?.pct >= 100 ? "5h" : q?.d7?.pct >= 100 ? windowLabel(q.d7, "7d") : null);

// Past this share of either window (or filling within 15 min) a new agent starts on another account.
export { NEAR_FULL, ROUTING_PAUSED };
export const hasRoom = (q) => !quotaRisk(q) && usedOf(q) < NEAR_FULL;
// A pause nothing can undo any more, on what is now the only Codex account, doesn't count.
export const pausedAccounts = () => new Set([...normalizePaused(shared(ROUTING_PAUSED))].filter(canPauseAccount));
export const isRoutingPaused = (key) => pausedAccounts().has(key);
// QUOTA_STRATEGY, the paused accounts and those out of Fable, for every caller that picks an alternate; tests may override them.
export const routing = (opts = {}) => ({
  ...opts,
  strategy: opts.strategy ?? quotaStrategy(config),
  disabled: opts.disabled != null ? normalizePaused(opts.disabled) : pausedAccounts(),
  limits: opts.limits ?? shared(FABLE_LIMITS),
});
export function toggleRoutingPause(key) {
  const next = togglePaused(shared(ROUTING_PAUSED), key);
  setShared(ROUTING_PAUSED, next);
  return next.includes(key);
}

// The repo's account unless it is full, filling soon, paused or out of the `model` asked for; then the best fallback per QUOTA_STRATEGY.
export const pickAccount = (repo, quotas, opts = {}) => withRoom(accountFor(repo), quotas, opts);

export function withRoom(key, quotas, opts = {}) {
  const routeOpts = routing(opts), paused = routeOpts.disabled.has(key);
  if (isWaitStrategy(routeOpts.strategy) && !paused && !quotas?.[key]?.blocked) return { key, note: null };
  const risk = paused ? null : quotaRisk(quotas?.[key], { ...routeOpts, fable: fableLimit(routeOpts.limits, key, routeOpts.model, routeOpts.now) });
  if (!paused && !risk) return { key, note: null };
  const alt = bestAlternate(key, FALLBACK, quotas, movedRoute(routeOpts));
  if (!alt) {
    if (paused) return { key, note: `${accountOf(key).label} routing paused — no alternate with room` };
    if (risk?.level === "blocked") return { key, note: `${accountOf(key).label} ${risk.reason} — no alternate with room` };
    return { key, note: null };
  }
  const whyParts = [alt.reason, alt.age].filter(Boolean);
  const why = whyParts.length ? ` (${whyParts.join(" · ")})` : "";
  const trigger = paused ? "routing paused" : risk.reason;
  return { key: alt.key, note: `${accountOf(key).label} ${trigger} — using ${accountOf(alt.key).label}${why}` };
}

// Why a block may be over: it was kept because the reads after it failed. Such an account can still be chosen by hand.
export function blockDoubt(key, q) {
  const error = q?.blocked && !full({ ...q, blocked: null }) ? quotaError(key) : null;
  return error ? `${accountOf(key).label} was blocked (${q.blocked.reason}), but the last read failed: ${error}` : null;
}

// Says why an account is blocked when a launch had to keep it for lack of another with room.
export function warnBlocked({ key, note }, quotas) {
  if (note && quotas?.[key]?.blocked) notify({ title: note, level: "warning" });
}

// The session id goes as a positional parameter, never into the shell text.
export const resumeArgv = (key, id, { env = null } = {}) => {
  if (!SESSION_UUID.test(String(id ?? ""))) throw Error("Invalid session id");
  const { prefix, values } = envPrefix(env, 1);
  return shellArgv(`${prefix}${launchAccount(key).launcher} --resume ${pos(values.length + 1)}`, ...values, id);
};

// Attaches to a Claude background session, tagging this terminal while attached so Reviews hides the duplicate.
export const attachArgv = (key, jobId) => {
  if (!BG_JOB_ID.test(String(jobId ?? ""))) throw Error("Invalid background job id");
  const script = [
    'hc=hc; command -v hc >/dev/null || hc="$HOME/.local/bin/hc"',
    '[ -n "${HC_TERMINAL_ID:-}" ] && "$hc" label "$HC_TERMINAL_ID" "agent.bg-attach=$1" >/dev/null 2>&1',
    'trap \'[ -n "${HC_TERMINAL_ID:-}" ] && "$hc" label "$HC_TERMINAL_ID" agent.bg-attach= >/dev/null 2>&1\' EXIT',
    `${launchAccount(key).launcher} attach "$1"`,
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
