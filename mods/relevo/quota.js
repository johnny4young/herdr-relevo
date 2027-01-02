import { appHome, exec, home, readTextFile, setShared, shared } from "herdr";
import * as config from "./config.js";
import { CLI_FOUND, agentAccounts } from "./accounts.js";
import { isExplicitCodexList, pos } from "./lib/launch.js";
import { DEFAULT_CODEX_HOME, codexHomeEnvPrefix, normalizeCodexRelHome } from "./lib/codex-home.js";
import { sha256Hex } from "./lib/glance.js";
import { isLinux } from "./lib/platform.js";
import { agyUsage, parseCodexRateLimits, providerOf } from "./lib/providers.js";
import { shellArgv, wrapServerLaunch, withoutProfile } from "./lib/session-env.js";
import { nodeBin } from "./runtime-cli.js";

// Asks each provider's usage endpoint with that account's own login. Expired tokens are
// skipped, never refreshed: refreshing would rotate the login Claude Code or Codex keep. Codex may refresh its own when asked.

const epoch = (v) => (v == null || typeof v === "number" ? v : Date.parse(v) / 1000);
const FETCH_TIMEOUT_MS = 15000;
// The helper answers within the first one; then its server has the second to end by itself.
const CODEX_TIMEOUT_MS = 25000;
const CODEX_GRACE_MS = 30000;
// Each app-server read starts a codex process, so one every five minutes is enough; by then the last one has ended.
const CODEX_EVERY_MS = 5 * 60_000;
const UNSUPPORTED_SUBCOMMAND_RE = /(?:unrecognized|unknown|invalid|no such)\s+(?:sub)?command/i;
const SIGN_IN_RE = /auth|log(?:ged)? ?in|sign(?:ed)? ?in/i;

// Prints the folder Codex keeps its login in, only when codex is OpenAI's signed binary (macOS) or its npm entry point.
// Anything else (an alias, a function, a wrapper, a version manager's shim) can choose another folder. Pure && chain with
// no `exit` so interactive shells with background jobs never stall or fall through; leading newline avoids partial RC lines.
const HOME_MARK = "relevo-codex-home=";
const OPENAI = 'identifier "codex" and anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2"';

export function codexHomeScript({ allowCodesign = true } = {}) {
  const verify = allowCodesign
    ? 'case "$rp" in */node_modules/@openai/codex/bin/codex.js) : ;; *) command codesign -v -R="$1" "$rp" 2>/dev/null ;; esac'
    : 'case "$rp" in */node_modules/@openai/codex/bin/codex.js) : ;; *) command false ;; esac';
  return [
    '{ if [ -n "${ZSH_VERSION:-}" ]; then [ "$(builtin whence -w codex)" = "codex: command" ] && p=$(builtin whence -p codex); elif [ -n "${BASH_VERSION:-}" ]; then [ "$(builtin type -t codex)" = "file" ] && p=$(builtin hash -t codex 2>/dev/null || builtin type -P codex); else p=$(command -v codex 2>/dev/null) && case "$p" in /*) : ;; *) command false ;; esac; fi; }',
    'rp=$(command readlink -f -- "$p" 2>/dev/null)',
    '[ -f "$rp" ]',
    verify,
    `command printf '\\n%s%s\\n' "${HOME_MARK}" "\${CODEX_HOME:-$HOME/.codex}"`,
  ].join(" && ");
}

// The last read of each launcher, { startedAt, at, limits | error }. Shared, so a reload of the mods keeps the wait.
export const CODEX_READS = "relevo.quota.codex";
const codexInFlight = new Map();

function rpcError(text) {
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith("{")) continue;
    try {
      const msg = JSON.parse(line);
      if (msg?.error) return msg.error;
    } catch { /* ignore non-JSON lines */ }
  }
  return null;
}

// The reason shown beside the account: never the server's or the shell's own words, which can name an account or a token.
function codexFailure(code, rpc, lastLine) {
  if (code === 124) return "codex app-server timed out";
  if (SIGN_IN_RE.test(rpc ? String(rpc.message ?? "") : lastLine)) return "Codex needs a ChatGPT sign-in";
  if (rpc) return `codex app-server error ${Number(rpc.code) || "unknown"}`;
  if (code === 127) return "codex not found";
  return code ? `codex app-server exited ${code}` : "no rate limits";
}

// A parse error quotes the text it failed on, here a login.
function parseLogin(text) {
  try { return JSON.parse(text ?? "{}") ?? {}; } catch { throw new Error("unreadable login"); }
}

// Neither error repeats the request or the answer: a header or a body in it could carry the login.
async function getJSON(url, headers) {
  const signal = typeof globalThis.AbortSignal?.timeout === "function" ? globalThis.AbortSignal.timeout(FETCH_TIMEOUT_MS) : undefined;
  const r = await fetch(url, { headers: { "User-Agent": "herdr-relevo/1.0", ...headers }, ...(signal ? { signal } : {}) })
    .catch(() => { throw new Error("usage endpoint unreachable"); });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json().catch(() => { throw new Error("unreadable usage answer"); });
}

// Claude Code stores OAuth tokens in Keychain on macOS and <claudeDir>/.credentials.json on Linux.
async function claudeToken(dir) {
  const path = `${home()}/${dir}`;
  let raw;
  if (isLinux()) {
    raw = await readTextFile(`${path}/.credentials.json`).catch(() => null);
    if (!raw?.trim()) throw new Error("no Claude credentials");
  } else {
    const hash = sha256Hex(path).slice(0, 8);
    const r = await exec("security", ["find-generic-password", "-s", `Claude Code-credentials-${hash}`, "-w"], { timeout: FETCH_TIMEOUT_MS }).catch(() => null);
    if (!r || r.code !== 0) throw new Error("no Keychain item");
    raw = r.stdout;
  }
  const oauth = parseLogin(raw).claudeAiOauth ?? {};
  if (oauth.expiresAt && oauth.expiresAt < Date.now()) throw new Error("token expired");
  if (!oauth.accessToken) throw new Error("missing access token");
  return oauth.accessToken;
}

async function claude(dir) {
  const data = await getJSON("https://api.anthropic.com/api/oauth/usage", {
    Authorization: `Bearer ${await claudeToken(dir)}`,
    "anthropic-beta": "oauth-2025-04-20",
  });
  const out = {};
  for (const name of ["five_hour", "seven_day"]) {
    const w = data[name];
    if (w?.utilization != null) out[name] = { used_percentage: w.utilization, resets_at: epoch(w.resets_at) };
  }
  return out;
}

async function codexDirect() {
  const tokens = parseLogin(await readTextFile(`${home()}/.codex/auth.json`)).tokens ?? {};
  if (!tokens.access_token) throw new Error("not signed in");
  const headers = { Authorization: `Bearer ${tokens.access_token}` };
  if (tokens.account_id) headers["ChatGPT-Account-Id"] = tokens.account_id;
  const parsed = parseCodexRateLimits(await getJSON("https://chatgpt.com/backend-api/wham/usage", headers));
  if (!parsed) throw new Error("no rate limits");
  return parsed;
}

export async function codexAppServer(account) {
  if (account?.invalidHome || (account?.home != null && !normalizeCodexRelHome(account.home))) {
    return { error: "invalid Codex home", fallback: false };
  }
  const launcher = account?.launcher?.trim() || "codex";
  const relHome = normalizeCodexRelHome(account?.home) ?? DEFAULT_CODEX_HOME;
  const cacheKey = `${launcher}\0${relHome}`;
  const inFlight = codexInFlight.get(cacheKey);
  if (inFlight) return inFlight;
  const at = Date.now(), last = shared(CODEX_READS)?.[cacheKey];
  if (last && at - last.startedAt < CODEX_EVERY_MS) return last;
  const keep = (entry) => setShared(CODEX_READS, { ...shared(CODEX_READS), [cacheKey]: { ...entry, startedAt: at } });
  keep(last ?? { error: "still reading", at });

  const read = async () => {
    // The launcher runs in the interactive login shell, as sessions do, so aliases and functions pick its login.
    const { prefix, values } = codexHomeEnvPrefix({ ...account, provider: "codex", launcher, home: relHome }, {
      explicitList: isExplicitCodexList(),
      start: 1,
      pos,
    });
    const r = await exec(await nodeBin(), [`${appHome()}/mods/relevo/runtime/codex-quota.mjs`, String(CODEX_TIMEOUT_MS), String(CODEX_GRACE_MS),
      ...wrapServerLaunch(withoutProfile(shellArgv(`${prefix}${launcher} app-server`, ...values)))], { timeout: CODEX_TIMEOUT_MS + 5000 }).catch(() => null);
    if (!r) return { error: "codex app-server did not start", fallback: true };
    const parsed = parseCodexRateLimits(r.stdout), rpc = rpcError(r.stdout);
    const tail = String(r.stderr ?? "").trim().split(/\r?\n/).slice(-10);
    if (parsed?.unsupported || (r.code !== 0 && UNSUPPORTED_SUBCOMMAND_RE.test(tail.join("\n")))) {
      return { error: "codex app-server unsupported", fallback: true };
    }
    if (r.code === 0 && parsed) return { limits: parsed };
    return { error: codexFailure(r.code, rpc, tail.at(-1)), fallback: !rpc };
  };
  const run = read().then((result) => {
    const entry = { ...result, at };
    keep(entry);
    return entry;
  });
  codexInFlight.set(cacheKey, run);
  try {
    return await run;
  } finally {
    if (codexInFlight.get(cacheKey) === run) codexInFlight.delete(cacheKey);
  }
}

// Whether ~/.codex/auth.json is this launcher's login. Anything it can't tell counts as another account's.
async function usesDefaultLogin(account) {
  if (account?.invalidHome || (account?.home != null && !normalizeCodexRelHome(account.home))) return false;
  const relHome = normalizeCodexRelHome(account?.home) ?? DEFAULT_CODEX_HOME;
  if (relHome !== DEFAULT_CODEX_HOME) return false;
  if ((account?.launcher?.trim() || "codex") !== "codex") return false;
  const [cmd, ...args] = isLinux()
    ? shellArgv(codexHomeScript({ allowCodesign: false }))
    : shellArgv(codexHomeScript({ allowCodesign: true }), OPENAI);
  const r = await exec(cmd, args, { timeout: FETCH_TIMEOUT_MS }).catch(() => null);
  return String(r?.stdout ?? "").split(/\r?\n/).includes(`${HOME_MARK}${home()}/.codex`);
}

async function codex(account, mode) {
  const res = await codexAppServer(account);
  if (res.limits) {
    const read = { rate_limits: res.limits, updated: Math.floor(res.at / 1000) };
    if (!res.limits.block_clear) return read;
    // It lifts a block but says nothing about usage: the endpoint may.
    const direct = mode === "direct" && await usesDefaultLogin(account) ? await codexDirect().catch(() => null) : null;
    return direct && !direct.block_clear ? direct : { ...read, error: "no rate limits" };
  }
  if (mode !== "direct" || !res.fallback) throw new Error(res.error);
  if (!await usesDefaultLogin(account)) throw new Error(`${res.error}; the launcher may use another account`);
  return codexDirect();
}

// agy's own usage report, in the login shell where it is installed: in a temp folder, without updating itself, and
// with `open` and BROWSER failing so a lost login never opens Google's sign-in from the background. 90 s at most.
const AGY_USAGE = 'd=$(mktemp -d) || exit 1; printf "#!/bin/sh\\nexit 1\\n" > "$d/open"; chmod +x "$d/open"; cp "$d/open" "$d/xdg-open"; '
  + 'cd "$d" && { PATH="$d:$PATH" BROWSER="$d/open" AGY_CLI_DISABLE_AUTO_UPDATE=true agy -p /usage --output-format json & p=$!; '
  + '(sleep 90; kill $p) >/dev/null 2>&1 & w=$!; wait $p; s=$?; kill $w 2>/dev/null; }; cd /; rm -f "$d/open" "$d/xdg-open"; rmdir "$d"; exit $s';
// Each report starts an agy process, so one every five minutes is enough.
const AGY_EVERY = 300;
let agyLast = null;

async function agy() {
  const now = Date.now() / 1000;
  if (agyLast && now - agyLast.at < AGY_EVERY) return agyLast.limits;
  const settings = JSON.parse(await readTextFile(`${home()}/.gemini/antigravity-cli/settings.json`).catch(() => null) ?? "{}");
  const [cmd, ...args] = shellArgv(AGY_USAGE);
  const r = await exec(cmd, args, { timeout: 95000 });
  const limits = r.code === 0 ? agyUsage(r.stdout, settings.model ?? "") : null;
  if (!limits) throw new Error(r.code === 0 ? "no usage report" : `agy exited ${r.code}`);
  agyLast = { at: now, limits };
  return limits;
}

export function resetQuotaCaches() {
  setShared(CODEX_READS, null);
  codexInFlight.clear();
  agyLast = null;
}

// How each provider asks its usage endpoint. Only providers marked official run in passive mode.
const ASK = { claude: (a) => claude(a.claudeDir), codex: (a, mode) => codex(a, mode), agy: () => agy() };
const OFFICIAL_CLI_QUOTA = new Set(["agy", "codex"]);

// Direct polling is opt-in; configs without QUOTA_POLLING (or with an invalid value) default to passive.
export const quotaPollingMode = (cfg = config) => (cfg?.QUOTA_POLLING === "direct" ? "direct" : "passive");

// { account: { updated, rate_limits } | { error } }, run in parallel so one slow provider never delays the others.
export async function collectQuotas(cfg = config) {
  const mode = quotaPollingMode(cfg);
  const jobs = agentAccounts()
    .filter((a) => {
      const key = providerOf(a).key;
      // Codex's server would start on every poll where it is missing, so passive mode waits until Reviews saw it.
      return ASK[key] && (mode === "direct" || (OFFICIAL_CLI_QUOTA.has(key) && (key !== "codex" || shared(CLI_FOUND)?.codex === true)));
    })
    .map((a) => [a.key, () => ASK[providerOf(a).key](a, mode)]);
  const entries = await Promise.all(jobs.map(async ([key, job]) => {
    try {
      const res = await job();
      if (res && typeof res === "object" && "rate_limits" in res) {
        return [key, { ...res, updated: res.updated ?? Math.floor(Date.now() / 1000) }];
      }
      return [key, { updated: Math.floor(Date.now() / 1000), rate_limits: res }];
    } catch (e) {
      return [key, { error: String(e?.message ?? e).slice(0, 80) }];
    }
  }));
  return Object.fromEntries(entries);
}
