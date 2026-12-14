import { exec, home, readTextFile } from "herdr";
import * as config from "./config.js";
import { agentAccounts } from "./accounts.js";
import { agyUsage, parseCodexRateLimits, providerOf } from "./lib/providers.js";
import { shellArgv } from "./lib/session-env.js";

// Asks each provider's usage endpoint with that account's own login. Expired tokens are
// skipped, never refreshed: refreshing would rotate the login Claude Code or Codex keep.

const epoch = (v) => (v == null || typeof v === "number" ? v : Date.parse(v) / 1000);
const FETCH_TIMEOUT_MS = 15000;
const CODEX_TIMEOUT_MS = 30000;
// Each app-server read starts a codex process, so one every five minutes is enough.
const CODEX_EVERY_MS = 5 * 60_000;
const CODEX_ERROR_EVERY_MS = 2 * 60_000;
const SIMPLE_BIN = /^[A-Za-z0-9._/@+-]+$/;
const UNSUPPORTED_SUBCOMMAND_RE = /(?:unrecognized|unknown|invalid|no such)\s+(?:sub)?command/i;
const CUSTOM_CODEX_HOME_RE = /\bCODEX_HOME\s*=/;
const dirHashes = new Map();

// Drives `codex app-server` over stdio JSON-RPC (JSONL) and exits as soon as the response arrives.
export const CODEX_RPC_DRIVER = [
  'const { spawn } = require("child_process");',
  'const [mode, cmd] = process.argv.slice(1);',
  'const detached = process.platform !== "win32";',
  'const shell = process.env.SHELL || "/bin/sh";',
  'const child = mode === "sh" ? spawn(shell, ["-c", `${cmd} app-server`], { stdio: ["pipe", "pipe", "pipe"], detached }) : spawn(cmd, ["app-server"], { stdio: ["pipe", "pipe", "pipe"], detached });',
  'let buf = "", err = "", done = false;',
  'const finish = (code, out) => { if (done) return; done = true; try { child.stdin.end(); } catch {} if (detached && child.pid) { try { process.kill(-child.pid); } catch {} } try { child.kill(); } catch {} if (out) { process.stdout.write(out + "\\n", () => process.exit(code)); } else if (err) { process.stderr.write(err, () => process.exit(code)); } else { process.exit(code); } };',
  'const handle = (line) => { if (!line) return; let msg; try { msg = JSON.parse(line); } catch { return; } if (!msg || typeof msg !== "object" || "method" in msg) return; const isResp = "result" in msg || "error" in msg; if (!isResp) return; if (msg.error && msg.id == null) return finish(0, line); if (msg.id === 1) { if (msg.error) return finish(0, line); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "initialized" }) + "\\n"); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "account/rateLimits/read" }) + "\\n"); } else if (msg.id === 2) finish(0, line); };',
  'AbortSignal.timeout(28000).addEventListener("abort", () => { err = err || "codex app-server timed out\\n"; finish(124); });',
  'child.stdin.on("error", () => {});',
  'child.stderr.on("data", (d) => { if (err.length < 4096) err += d.toString(); });',
  'child.on("error", (e) => { err += `${e.message}\\n`; finish(e.code === "ENOENT" ? 127 : 1); });',
  'child.on("close", (code) => { handle(buf.trim()); finish(code || 1); });',
  'child.stdout.on("data", (chunk) => { buf += chunk.toString(); for (let i; (i = buf.indexOf("\\n")) >= 0; ) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); handle(line); } });',
  'child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "herdr-relevo", version: "1.0.0" } } }) + "\\n");',
].join("\n");

const codexCache = new Map();
const codexInFlight = new Map();

function rpcErrorMessage(text) {
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith("{")) continue;
    try {
      const msg = JSON.parse(line);
      if (msg?.error?.message) return String(msg.error.message);
    } catch { /* ignore non-JSON lines */ }
  }
  return null;
}

async function getJSON(url, headers) {
  const signal = typeof globalThis.AbortSignal?.timeout === "function" ? globalThis.AbortSignal.timeout(FETCH_TIMEOUT_MS) : undefined;
  const r = await fetch(url, { headers: { "User-Agent": "herdr-relevo/1.0", ...headers }, ...(signal ? { signal } : {}) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

// Claude Code names each profile's Keychain item after a hash of its config dir.
async function claudeToken(dir) {
  const path = `${home()}/${dir}`;
  let hash = dirHashes.get(path);
  if (!hash) {
    const h = await exec("sh", ["-c", 'printf %s "$1" | shasum -a 256', "sh", path], { timeout: FETCH_TIMEOUT_MS });
    hash = h.stdout.slice(0, 8);
    if (hash) dirHashes.set(path, hash);
  }
  const r = await exec("security", ["find-generic-password", "-s", `Claude Code-credentials-${hash}`, "-w"], { timeout: FETCH_TIMEOUT_MS });
  if (r.code !== 0) throw new Error("no Keychain item");
  const oauth = JSON.parse(r.stdout).claudeAiOauth ?? {};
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
  const tokens = JSON.parse(await readTextFile(`${home()}/.codex/auth.json`) ?? "{}").tokens ?? {};
  if (!tokens.access_token) throw new Error("not signed in");
  const headers = { Authorization: `Bearer ${tokens.access_token}` };
  if (tokens.account_id) headers["ChatGPT-Account-Id"] = tokens.account_id;
  const rate = (await getJSON("https://chatgpt.com/backend-api/wham/usage", headers)).rate_limit ?? {};
  const out = {};
  for (const w of [rate.primary_window, rate.secondary_window]) {
    if (w?.used_percent == null) continue;
    out[(w.limit_window_seconds ?? 0) <= 18000 ? "five_hour" : "seven_day"] = {
      used_percentage: w.used_percent,
      resets_at: epoch(w.reset_at),
      ...(w.limit_window_seconds ? { window_seconds: w.limit_window_seconds } : {}),
    };
  }
  return out;
}

export async function codexAppServer(account) {
  const launcher = account?.launcher?.trim() || "codex";
  const now = Date.now();
  const cached = codexCache.get(launcher);
  if (cached) {
    const ttl = cached.result.error && !cached.result.unsupported ? CODEX_ERROR_EVERY_MS : CODEX_EVERY_MS;
    if (now - cached.at < ttl) return { ...cached.result, at: cached.at };
  }
  const inFlight = codexInFlight.get(launcher);
  if (inFlight) return inFlight;

  const run = (async () => {
    const mode = SIMPLE_BIN.test(launcher) ? "bin" : "sh";
    const [cmd, ...args] = shellArgv('node -e "$1" -- "$2" "$3"', CODEX_RPC_DRIVER, mode, launcher);
    let r;
    try {
      r = await exec(cmd, args, { timeout: CODEX_TIMEOUT_MS });
    } catch (e) {
      const result = { error: String(e?.message ?? e), fallback: true };
      const at = Date.now();
      codexCache.set(launcher, { at, result });
      return { ...result, at };
    }
    const parsed = parseCodexRateLimits(r.stdout);
    const rpcErr = rpcErrorMessage(r.stdout);
    const stderrLines = String(r.stderr ?? "").trim().split(/\r?\n/).filter(Boolean);
    const stderrTail = stderrLines.slice(-10).join("\n");
    let result;
    if (parsed?.unsupported || (r.code !== 0 && UNSUPPORTED_SUBCOMMAND_RE.test(stderrTail))) {
      result = { unsupported: true };
    } else if (r.code === 0 && parsed) {
      result = { limits: parsed };
    } else {
      const lastErrLine = stderrLines.at(-1);
      const detail = rpcErr || (r.code !== 0 ? (lastErrLine || `codex app-server exited ${r.code}`) : "no rate limits");
      const fallback = !rpcErr && (r.code === 127 || r.code === 124 || !parsed);
      result = { error: detail, ...(fallback ? { fallback: true } : {}) };
    }
    const at = Date.now();
    codexCache.set(launcher, { at, result });
    return { ...result, at };
  })();

  codexInFlight.set(launcher, run);
  try {
    return await run;
  } finally {
    if (codexInFlight.get(launcher) === run) codexInFlight.delete(launcher);
  }
}

async function codex(account, mode) {
  const res = await codexAppServer(account);
  if (res.limits) return { rate_limits: res.limits, updated: Math.floor((res.at ?? Date.now()) / 1000) };
  const hasCustomHome = CUSTOM_CODEX_HOME_RE.test(account?.launcher ?? "");
  if (res.unsupported) {
    if (mode === "direct" && !hasCustomHome) return codexDirect();
    throw new Error("codex app-server unsupported");
  }
  if (res.fallback && mode === "direct" && !hasCustomHome) return codexDirect();
  throw new Error(res.error || "codex app-server failed");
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
  codexCache.clear();
  codexInFlight.clear();
  agyLast = null;
}

// How each provider asks its usage endpoint. Only providers marked official run in passive mode.
const ASK = { claude: (a) => claude(a.claudeDir), codex: (a, mode) => codex(a, mode), agy: () => agy() };
const OFFICIAL_CLI_QUOTA = new Set(["agy", "codex"]);

// Existing configs without QUOTA_POLLING stay on direct; new installs from config.example.js start in passive.
export const quotaPollingMode = (cfg = config) => (cfg?.QUOTA_POLLING === "passive" ? "passive" : "direct");

// { account: { updated, rate_limits } | { error } }, run in parallel so one slow provider never delays the others.
export async function collectQuotas(cfg = config) {
  const mode = quotaPollingMode(cfg);
  const jobs = agentAccounts()
    .filter((a) => {
      const key = providerOf(a).key;
      return ASK[key] && (mode === "direct" || OFFICIAL_CLI_QUOTA.has(key));
    })
    .map((a) => [a.key, () => ASK[providerOf(a).key](a, mode)]);
  const entries = await Promise.all(jobs.map(async ([key, job]) => {
    try {
      const res = await job();
      if (res && typeof res === "object" && "rate_limits" in res) {
        return [key, { updated: res.updated ?? Math.floor(Date.now() / 1000), rate_limits: res.rate_limits }];
      }
      return [key, { updated: Math.floor(Date.now() / 1000), rate_limits: res }];
    } catch (e) {
      return [key, { error: String(e?.message ?? e).slice(0, 80) }];
    }
  }));
  return Object.fromEntries(entries);
}
