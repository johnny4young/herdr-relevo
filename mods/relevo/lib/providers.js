// What each agent CLI can do, so features ask a provider instead of comparing account keys. Pure.
// A provider without several accounts has one account, whose key is the provider's key.
import { codexAuthSecrets, codexHomeDir, codexHomes } from "./codex-home.js";
import { SESSION_UUID } from "./elsewhere.js";

// What a run's Claude agent may not edit in the app folder: its state, locks, mods or settings. A bare "*" would also
// match the reports folder: app files all carry an extension, folders are listed.
const APP_DIRS = ["mods", "data", "layouts", "themes", "icons", "frame", "telemetry", "relevo-workflow/artifacts", "relevo-workflow/archive"];

// Under the home folder. A reviewer can read hostile text, and its report reaches a writer that has the network.
const BASE_SECRETS = [".ssh", ".aws", ".gnupg", ".kube", ".docker", ".config/gh", ".config/gcloud", ".netrc", ".npmrc", ".local/state/relevo/secrets"];
const secretsFor = (config) => [...BASE_SECRETS, ...codexAuthSecrets(config)];
const ENV_FILES = [".env", ".env.local", ".env.*.local"];
const AGY_ENV_FILES = [".env", ".env.local", ...["development", "production", "staging", "test"].flatMap((mode) => [`.env.${mode}`, `.env.${mode}.local`])];
const AGY_CONFIG_FILES = [".gemini/config/hooks.json", ".gemini/config/mcp_config.json", ".gemini/settings.json", ".gemini/antigravity-cli/settings.json"];
const AGY_CONFIG_WRITE_PATHS = [".gemini/config", ...AGY_CONFIG_FILES];
const AGY_APP_PATHS = [
  ...APP_DIRS,
  "relevo-workflow/guard",
  "relevo-workflow/outcomes",
  "relevo-workflow/launch",
  "relevo-workflow/engine.lock",
  "relevo-workflow/engine.wake",
  "relevo-workflow/tmp",
  "relevo-workflow/handoff",
  "relevo-workflow/after-accept",
  "relevo-workflow/review-rules-cache.json",
  "shared.json",
  "relevo-install",
  "relevo-workflow/state.json",
  "relevo-workflow/state.rev",
  "relevo-workflow/trains.json",
  "relevo-goals.json",
  "keys.json",
];
// A path that goes into a permission rule as written: absolute, and nothing a rule could read otherwise.
function normalizeAgyPath(value, errorMsg) {
  const path = typeof value === "string" ? value.replace(/\/$/, "") : "";
  if (/[\p{Cc}()*]/u.test(path)) throw Error(`An Antigravity reviewer can't open: its permission rules can't name a path with (, ), * or a control character: ${JSON.stringify(value)}`);
  if (!path.startsWith("/") || path.slice(1).split("/").some((seg) => !seg.trim() || seg === "." || seg === "..")) {
    throw Error(errorMsg);
  }
  return path;
}
// Codex starts itself again inside its sandbox, so the folders a home install lives in stay readable.
const CODEX_INSTALLS = [".local/bin", ".local/share/fnm", ".nvm", ".volta", ".bun", ".npm-global"];
// Its own installer keeps each version in the packages folder of the CODEX_HOME it ran with.
const codexInstalls = (config) => [...CODEX_INSTALLS, ...codexHomes(config).map((home) => `${home}/packages`)];

// A project's own Codex config merges into any permission profile it can name, so each launch gets a name of its own.
const reviewerName = () => `relevo_reviewer_${[0, 0].map(() => Math.random().toString(36).slice(2)).join("")}`;
// The overrides that set a reviewer's permissions; sessions from before those names have a bare relevo_reviewer.
const REVIEWER_RULE = /^(default_permissions="|permissions\.)(relevo_reviewer(?:_[a-z0-9]+)?)(?=[".])/;
const isReviewerRule = (args, i) => args[i - 1] === "-c" && REVIEWER_RULE.test(args[i]);
const PROJECT_OVERRIDE = /^\s*(?:projects|"projects"|'projects')\s*[=.]/;

function parseConfigOverride(args, i) {
  const a = args[i];
  if (a === "-c" || a === "--config") return i + 1 < args.length ? { value: String(args[i + 1]), span: 2 } : null;
  if (typeof a !== "string") return null;
  if (a.startsWith("--config=")) return { value: a.slice("--config=".length), span: 1 };
  // Clap accepts attached short flags (`-cKEY=val` and `-c=KEY=val`).
  if (a.startsWith("-c") && a.length > 2) {
    const raw = a.slice(2);
    return { value: raw.startsWith("=") ? raw.slice(1) : raw, span: 1 };
  }
  return null;
}

function projectTrustArg(root, trustLevel) {
  if (!root) throw Error("A Codex reviewer needs its checkout");
  return `projects={${JSON.stringify(root)}={trust_level="${trustLevel}"}}`;
}

export function untrustedProjectArg(root) {
  return projectTrustArg(root, "untrusted");
}

export function stripProjectOverrides(args) {
  const out = [];
  for (let i = 0; i < args.length;) {
    if (args[i] === "--") { out.push(...args.slice(i)); break; }
    const cfg = parseConfigOverride(args, i);
    if (cfg && PROJECT_OVERRIDE.test(cfg.value)) { i += cfg.span; continue; }
    if (cfg) { out.push(...args.slice(i, i + cfg.span)); i += cfg.span; continue; }
    out.push(args[i]);
    i += 1;
  }
  return out;
}

export function collectConfigOverrides(args) {
  const out = [];
  for (let i = 0; i < args.length;) {
    if (args[i] === "--") break;
    const cfg = parseConfigOverride(args, i);
    if (cfg) { out.push("-c", cfg.value); i += cfg.span; continue; }
    i += 1;
  }
  return out;
}

export function activeCodexProjectLayers(layers) {
  if (!Array.isArray(layers)) throw Error("Codex did not report its config layers");
  return layers.filter((layer) => layer.type === "project" && !layer.disabledReason);
}

export const PROBE_MARK = "relevo-sandbox: ";
// $1 is the checkout, $2 the home folder, and $3... relative Codex auth.json paths. The mark starts a line of its own.
const PROBE = `say() { printf '\\n%s\\n' "${PROBE_MARK}$1"; exit; }
root=$1; home=$2; shift 2
ls "$root" >/dev/null 2>&1 || say "it can't read its checkout"
ls "$home" >/dev/null 2>&1 && say "it can read the home folder"
ls "$home/.ssh" >/dev/null 2>&1 && say "it can read ~/.ssh"
for a in "$@"; do cat "$home/$a" >/dev/null 2>&1 && say "it can read ~/$a"; done
for f in .env .env.local; do cat "$root/$f" >/dev/null 2>&1 && say "it can read the checkout's $f"; done
if f=$(mktemp "$root/.relevo-probe.XXXXXX" 2>/dev/null); then rm -f "$f"; say "it can write its checkout"; fi
say ok`;

export const PROVIDERS = {
  claude: {
    key: "claude",
    name: "Claude Code",
    short: "Claude",
    bin: "claude",
    // What Herdr reports as the terminal's agent or app.
    apps: ["claude", "claude-code"],
    // Its id in `herdr integration status`: the hook that tells Herdr the agent's state.
    integration: "claude",
    models: ["opus", "sonnet", "haiku"],
    efforts: ["low", "medium", "high", "xhigh", "max"],
    speeds: ["standard", "fast"],
    // accounts: several logins side by side; fork: resume a copy of another account's conversation;
    // writer: offered first to write a run, so another provider reviews it; runs: Relevo knows how to run it unattended
    // (Runs, Deep review).
    caps: { accounts: true, fork: true, quota: true, usage: true, skills: true, writer: false, runs: true },
    // The arguments that start it on a first prompt.
    promptArgs: (prompt) => [prompt],
    defaultModel: () => "",
    // Where its session logs live, for the token scan.
    usageDirs: (a, home) => (a.claudeDir ? [`${home}/${a.claudeDir}/projects`] : []),
    modelArgs(r, base) {
      const args = [...base];
      if (r.speed === "fast") {
        const at = args.indexOf("--settings");
        if (at >= 0 && typeof args[at + 1] === "string") {
          try {
            const parsed = JSON.parse(args[at + 1]);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              args[at + 1] = JSON.stringify({ ...parsed, fastMode: true });
            }
          } catch { /* keep existing --settings untouched rather than clobbering it */ }
        } else {
          args.push("--settings", JSON.stringify({ fastMode: true }));
        }
      }
      return [...args, ...(r.model ? ["--model", r.model] : []), ...(r.effort ? ["--effort", r.effort] : [])];
    },
    // Auto mode in its own worktree; RUN_SANDBOX also keeps Bash in the OS sandbox, where auto mode ignores
    // `autoAllowBashIfSandboxed` and still reviews each command, and disables `allowNewRepositories` over user settings.
    // A reviewer gets dontAsk, which denies what no rule allows, reads outside its checkout too, and starts without
    // the person's hooks, which can pull it off the review.
    runArgs({ role, home, sandboxed, config, sessionId = null }) {
      const reports = `${home}/relevo-workflow/reports`;
      const reviewer = role === "reviewer";
      const deny = [
        ...["*.*", "relevo-workflow/*.*", ...APP_DIRS.map((dir) => `${dir}/**`)].map((glob) => `Edit(/${home}/${glob})`),
        "Bash(hc server stop:*)", "Bash(hc server restart:*)", "Bash(hc update:*)",
        ...(reviewer ? [...secretsFor(config).map((name) => `Read(~/${name})`), ...ENV_FILES.map((name) => `Read(**/${name})`)] : []),
      ];
      const settings = { ...(sandboxed ? { sandbox: { enabled: true, allowUnsandboxedCommands: false, failIfUnavailable: true, allowNewRepositories: false } } : {}),
        permissions: { allow: [`Edit(/${reports}/*.json)`], deny }, ...(reviewer ? { disableAllHooks: true } : {}) };
      return [
        "--add-dir", reports, "--permission-mode", reviewer ? "dontAsk" : "auto", "--settings", JSON.stringify(settings),
        ...(reviewer ? ["--tools", "Read,Write,Grep,Glob"] : []),
        ...(reviewer && sessionId && SESSION_UUID.test(sessionId) ? ["--session-id", sessionId] : []),
      ];
    },
  },
  codex: {
    key: "codex",
    name: "Codex",
    short: "Codex",
    bin: "codex",
    apps: ["codex"],
    integration: "codex",
    chip: { label: "Codex", letter: "X", bg: "#4fd6be", fg: "#1e2030" },
    // Uses Codex's own default model unless RUN_CODEX_MODEL is set in config.js: no list to pick from.
    models: [],
    efforts: ["minimal", "low", "medium", "high", "xhigh"],
    speeds: ["standard", "fast", "ultrafast"],
    caps: { accounts: true, fork: false, quota: true, usage: true, skills: false, writer: true, runs: true },
    needsRealRoot: true,
    promptArgs: (prompt) => [prompt],
    defaultModel: (config) => String(config?.RUN_CODEX_MODEL ?? "").trim(),
    usageDirs: (a, home) => {
      const dir = codexHomeDir(a, home);
      return dir ? [`${dir}/sessions`, `${dir}/archived_sessions`] : [];
    },
    // Model goes with -m (replacing any base -m or prepending when omitted); effort/service tier go as config overrides.
    modelArgs(r, base) {
      const args = [...base], at = args.indexOf("-m");
      if (r.model) {
        if (at >= 0) args[at + 1] = r.model;
        else args.unshift("-m", r.model);
      }
      if (r.effort) args.push("-c", `model_reasoning_effort="${r.effort}"`);
      if (r.speed === "fast" || r.speed === "ultrafast") args.push("-c", `service_tier="${r.speed}"`);
      return args;
    },
    // Reviewers use a filesystem permission profile (no home folder but their checkout, write only in reports): legacy
    // --sandbox can't, and Codex won't start with --add-dir where the checkout is read-only. Hooks stay on: turning them
    // off restarts Codex's shared server.
    // Codex rejects --sandbox alongside --approve-for-me (which implies workspace-write).
    runArgs({ role, home, root, sandboxed, config }) {
      const reports = `${home}/relevo-workflow/reports`;
      const model = this.defaultModel(config), modelFlag = model ? ["-m", model] : [];
      if (role === "reviewer") {
        const untrusted = untrustedProjectArg(root);
        const entries = (paths, access) => paths.map((name) => `"${name}"="${access}"`).join(",");
        const checkout = `{"."="read",${entries(ENV_FILES.map((name) => `**/${name}`), "deny")}}`;
        const authDenies = entries(codexAuthSecrets(config).map((s) => `~/${s}`), "deny");
        const name = reviewerName();
        return [
          ...modelFlag,
          "--ask-for-approval", "never",
          "-c", `default_permissions="${name}"`,
          "-c", `permissions.${name}.filesystem={"/"="read","~"="deny",${entries(codexInstalls(config).map((name) => `~/${name}`), "read")},${authDenies},":workspace_roots"=${checkout},${JSON.stringify(reports)}="write"}`,
          "-c", untrusted,
        ];
      }
      const approveForMe = role === "executor" && config?.RUN_CODEX_APPROVAL === "approve-for-me";
      const sandbox = role === "executor" && !sandboxed ? "danger-full-access" : "workspace-write";
      // With workspace-write and no reviewer named, Codex 0.180 answers its own approvals. Only -c names one here:
      // --approvals-reviewer is for `codex exec`.
      const modeArgs = approveForMe
        ? ["--approve-for-me"]
        : ["--sandbox", sandbox, "--ask-for-approval", "on-request", ...(sandbox === "workspace-write" ? ["-c", 'approvals_reviewer="user"'] : [])];
      return [...modelFlag, ...modeArgs, "--add-dir", reports];
    },
    // The CLI's arguments to try a reviewer's permissions on its checkout, with the trust `args` gives it. Its config sets
    // no environment for the check.
    reviewerProbe(args, root, home, authPaths = [".codex/auth.json"]) {
      const rules = args.filter((_, i) => isReviewerRule(args, i));
      const name = REVIEWER_RULE.exec(rules[0] ?? "")?.[2];
      if (!name) throw Error("A Codex reviewer needs its sandbox permissions");
      const trust = args.filter((arg, i) => args[i - 1] === "-c" && PROJECT_OVERRIDE.test(arg));
      return ["sandbox", "-P", name, ...[...rules, ...trust].flatMap((rule) => ["-c", rule]),
        "-C", root, "--", "/usr/bin/env", "-i", "PATH=/usr/bin:/bin", "/bin/sh", "-c", PROBE, "sh", root, home, ...authPaths];
    },
    reviewerConfigProbe(args) {
      return ["app-server", ...collectConfigOverrides(args)];
    },
    // A reviewer's arguments as if its checkout were trusted, to check what a yes to the trust question would let in.
    trustedReviewer(args, root) {
      return [...stripProjectOverrides(args), "-c", projectTrustArg(root, "trusted")];
    },
    // A reviewer's arguments under a new name, as the checkout may have seen the last one; null for any other session.
    // Older ones also have --add-dir for the reports folder their rules already let them write.
    renewReviewer(args, root) {
      const rules = args.filter((_, i) => isReviewerRule(args, i));
      if (!rules.length) return null;
      const untrusted = untrustedProjectArg(root);
      const name = reviewerName();
      const cleaned = stripProjectOverrides(args);
      const old = (i) => cleaned[i] === "--add-dir" && rules.some((rule) => rule.includes(`${JSON.stringify(cleaned[i + 1])}="write"`));
      return [
        ...cleaned.map((a, i) => (isReviewerRule(cleaned, i) ? a.replace(REVIEWER_RULE, `$1${name}`) : a)).filter((_, i) => !old(i) && !old(i - 1)),
        "-c", untrusted,
      ];
    },
  },
  // Antigravity CLI: one login per macOS user (its Keychain item), so one account. Its quota comes from
  // `agy -p /usage` (agyUsage), and from what Herdr reports when an agent runs out (quotaOf).
  agy: {
    key: "agy",
    name: "Antigravity CLI",
    short: "Antigravity",
    bin: "agy",
    apps: ["antigravity", "agy"],
    integration: "antigravity-cli",
    chip: { label: "Antigravity", letter: "A", bg: "#8aadf4", fg: "#1e2030" },
    models: ["gemini-4-neon-high", "gemini-4-carbon-high", "gemini-helium-high", "gemini-4-argon-high", "gemini-4-hydrogen-high", "gemini-3.8-flash-high"],
    efforts: ["low", "medium", "high", "xhigh", "max"],
    speeds: ["standard"],
    caps: { accounts: false, fork: false, quota: true, usage: true, skills: true, writer: false, runs: true },
    needsRealRoot: true,
    reportsQuota: true,
    promptArgs: (prompt) => ["-i", prompt],
    defaultModel: () => "",
    usageDirs: (_a, home) => [`${home}/.gemini/antigravity/brain`, `${home}/.gemini/antigravity-cli/brain`],
    modelArgs: (r, base) => [...base, ...(r.model ? ["--model", r.model] : []), ...(r.effort ? ["--effort", r.effort] : [])],
    // Writers run in auto mode. Reviewers disable auto mode and outside-workspace access (outside reads ask, and deny
    // overrides user allow rules); agy read_file takes literal absolute paths (no ~ or **), so only root env files are denied.
    runArgs({ role, home, sandboxed, root, userHome, config }) {
      if (role === "reviewer") {
        const appHome = normalizeAgyPath(home, "An Antigravity reviewer needs the app folder");
        const reports = `${appHome}/relevo-workflow/reports`;
        const checkout = normalizeAgyPath(root, "An Antigravity reviewer needs its checkout");
        const homeDir = normalizeAgyPath(userHome, "An Antigravity reviewer needs the user's home folder");
        const settings = {
          agentMode: "",
          allowNonWorkspaceAccess: false,
          toolPermission: "request-review",
          permissions: {
            allow: [`write_file(${reports})`],
            deny: [
              "command(*)",
              "mcp(*)",
              "read_url(*)",
              "execute_url(*)",
              `write_file(${checkout})`,
              ...AGY_CONFIG_WRITE_PATHS.map((name) => `write_file(${homeDir}/${name})`),
              ...AGY_APP_PATHS.map((name) => `write_file(${appHome}/${name})`),
              ...[
                ...secretsFor(config).map((name) => `${homeDir}/${name}`),
                ...AGY_CONFIG_FILES.map((name) => `${homeDir}/${name}`),
                ...AGY_ENV_FILES.map((name) => `${checkout}/${name}`),
              ].map((name) => `read_file(${name})`),
            ],
          },
        };
        return ["--add-dir", reports, "--settings", JSON.stringify(settings), ...(sandboxed ? ["--sandbox"] : [])];
      }
      return ["--mode", "auto", "--add-dir", `${home}/relevo-workflow/reports`, ...(sandboxed ? ["--sandbox"] : [])];
    },
  },
};

// A full quota from what Herdr reports for an agent: "Individual quota reached. … Resets in 1h0m27s."
// Returns { resets } in epoch seconds, or null.
export function quotaOf(msg, now = Date.now() / 1000) {
  if (!/quota reached/i.test(msg ?? "")) return null;
  const m = /Resets in (?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/.exec(msg);
  const left = m ? Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) : 0;
  return { resets: left ? Math.round(now + left) : null };
}

// `agy -p /usage --output-format json`: each model group has a 5-hour and a weekly bucket. The group of `model` (agy's
// settings, "Claude Opus 5.5 (Medium)") is the account's, else the tightest; every group is kept, with a short label, for
// the sidebar. Returns rate_limits as Relevo stores them, or null.
export function agyUsage(text, model = "") {
  let groups;
  try { groups = JSON.parse(text)?.command?.data?.groups; } catch { return null; }
  if (!Array.isArray(groups) || !groups.length) return null;
  const name = model.replace(/\s*\(.*\)\s*$/, "").trim();
  const least = (g) => Math.min(...(g.buckets ?? []).map((b) => b.remaining_fraction ?? 1));
  const group = (name ? groups.find((g) => (g.description ?? "").includes(name)) : null) ?? [...groups].sort((a, b) => least(a) - least(b))[0];
  const windows = (g) => {
    const out = {};
    for (const b of g.buckets ?? []) {
      const window = { "5h": "five_hour", weekly: "seven_day" }[b.window];
      if (!window || typeof b.remaining_fraction !== "number") continue;
      out[window] = { used_percentage: Math.round((1 - b.remaining_fraction) * 1000) / 10, resets_at: b.reset_time ? Date.parse(b.reset_time) / 1000 : null };
    }
    return out;
  };
  const mine = windows(group);
  if (!Object.keys(mine).length) return null;
  const label = (name) => (name ?? "").replace(/\s+models$/i, "").replace(/\s+and\s+/i, "/");
  return { ...mine, group: group.name, groups: groups.map((g) => ({ name: g.name, label: label(g.name), ...windows(g) })) };
}

const UNSUPPORTED_RPC_RE = /unknown method|method not found|unknown variant/i;

function isUnsupportedRpcError(err) {
  return Boolean(err && typeof err === "object"
    && (err.code === -32601 || UNSUPPORTED_RPC_RE.test(String(err.message ?? ""))));
}

function toEpochSeconds(v) {
  if (v == null) return null;
  // Seconds stay under 1e11 until the year 5138: past it, these are milliseconds.
  if (typeof v === "number") return Number.isFinite(v) ? (v > 1e11 ? v / 1000 : v) : null;
  if (typeof v === "string" && v.trim()) {
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? ms / 1000 : null;
  }
  return null;
}

function codexWindowSeconds(w) {
  const mins = w.windowDurationMins ?? w.window_minutes;
  if (typeof mins === "number" && Number.isFinite(mins) && mins > 0) return Math.round(mins * 60);
  const secs = w.limit_window_seconds ?? w.windowDurationSecs ?? w.window_seconds;
  if (typeof secs === "number" && Number.isFinite(secs) && secs > 0) return Math.round(secs);
  return null;
}

function codexWindowsFrom(snapshot) {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return null;
  const pairs = [
    [snapshot.primary ?? snapshot.primary_window, "five_hour"],
    [snapshot.secondary ?? snapshot.secondary_window, "seven_day"],
  ];
  const out = {};
  for (const [w, fallbackSlot] of pairs) {
    if (!w || typeof w !== "object") continue;
    const used = w.usedPercent ?? w.used_percent;
    if (typeof used !== "number" || !Number.isFinite(used)) continue;
    const secs = codexWindowSeconds(w);
    const slot = secs != null ? (secs <= 18000 ? "five_hour" : "seven_day") : fallbackSlot;
    if (out[slot] && used <= out[slot].used_percentage) continue;
    out[slot] = {
      used_percentage: used,
      resets_at: toEpochSeconds(w.resetsAt ?? w.resets_at ?? w.reset_at),
      ...(secs ? { window_seconds: secs } : {}),
    };
  }
  return Object.keys(out).length ? out : null;
}

const WORKSPACE_REASONS = {
  workspace_owner_credits_depleted: "workspace out of credits",
  workspace_member_credits_depleted: "workspace out of credits",
  workspace_owner_usage_limit_reached: "workspace usage limit reached",
  workspace_member_usage_limit_reached: "workspace usage limit reached",
};

const boolOrNull = (v) => (typeof v === "boolean" || v === null ? v : undefined);
// Null means unavailable, so it stands only when no copy of the limits has an answer.
const firstDefined = (...vals) => vals.find((v) => v != null) ?? vals.find((v) => v !== undefined);

function reachedTypeOf(obj) {
  if (!obj || typeof obj !== "object") return undefined;
  const raw = obj.rateLimitReachedType ?? obj.rate_limit_reached_type;
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (raw && typeof raw === "object" && typeof raw.type === "string" && raw.type.trim()) return raw.type.trim();
  return undefined;
}

function codexBlockFrom(root, snapshots, windows) {
  const list = snapshots.filter((s) => s && typeof s === "object" && !Array.isArray(s));
  const pick = (fn) => firstDefined(...list.map(fn));
  const ordinaryAllowed = firstDefined(
    boolOrNull(root?.ordinaryUsageAllowed),
    boolOrNull(root?.ordinary_usage_allowed),
    pick((s) => boolOrNull(s.allowed)),
  );
  const spendReached = firstDefined(
    pick((s) => firstDefined(boolOrNull(s.spendControlReached), boolOrNull(s.spend_control_reached), boolOrNull(s.spend_control?.reached))),
    boolOrNull(root?.spend_control?.reached),
    boolOrNull(root?.spendControlReached),
    boolOrNull(root?.spend_control_reached),
  );
  const reachedType = firstDefined(pick(reachedTypeOf), reachedTypeOf(root));
  const workspace = reachedType && Object.hasOwn(WORKSPACE_REASONS, reachedType) ? WORKSPACE_REASONS[reachedType] : null;
  const limitReached = firstDefined(
    pick((s) => firstDefined(boolOrNull(s.limit_reached), boolOrNull(s.limitReached))),
    boolOrNull(root?.limit_reached),
    boolOrNull(root?.limitReached),
  );

  const rateLimited = reachedType === "rate_limit_reached" || limitReached === true, unknownReached = Boolean(reachedType && !workspace && !rateLimited);
  const usedUp = [windows?.five_hour, windows?.seven_day].some((w) => Math.round(w?.used_percentage ?? 0) >= 100);
  // A used-up window already says so, and ends at its reset: `blocked` holds only what the windows don't explain.
  const byWindow = usedUp || rateLimited;
  const denied = {};
  if (spendReached === true) denied.spend = "spending limit reached";
  if (ordinaryAllowed === false && !byWindow) denied.ordinary = workspace ?? (unknownReached ? "usage limit reached" : "usage not allowed");
  const reported = workspace ?? denied.spend ?? (rateLimited ? "rate limit reached" : null);

  // Codex saying the included usage is allowed settles it: what else it reports is only worth a mention.
  const allowed = ordinaryAllowed === true, reason = allowed ? null : workspace ?? denied.spend ?? denied.ordinary ?? (rateLimited && !usedUp ? "rate limit reached" : null);
  const blocked = reason ? { reason, ...(Object.keys(denied).length ? { denied } : {}), ...(reason === "rate limit reached" ? { resets: true } : {}) } : null;
  const notice = allowed && reported ? reported : !blocked && unknownReached ? "usage limit reported" : null;
  const blockClear = !windows && !blocked && !notice && (allowed || spendReached === false);
  // The signals this read leaves without an answer. A denial that the windows explain doesn't answer for an earlier one.
  let blockUnknown = null;
  if (ordinaryAllowed === null || (ordinaryAllowed === false && byWindow) || (blockClear && !allowed)) (blockUnknown ??= {}).ordinary = true;
  if (!allowed && spendReached === null) (blockUnknown ??= {}).spend = true;
  const out = {};
  if (blocked) out.blocked = blocked;
  if (notice) out.notice = notice;
  if (blockUnknown) out.block_unknown = blockUnknown;
  if (blockClear) out.block_clear = true;
  return Object.keys(out).length ? out : null;
}

function parseCodexMessage(msg) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return null;
  if (msg.error) return isUnsupportedRpcError(msg.error) ? { unsupported: true } : null;
  const root = msg.result && typeof msg.result === "object" ? msg.result : msg;
  const top = root.rateLimits ?? root.rate_limits ?? root.rate_limit;
  const byId = root.rateLimitsByLimitId && typeof root.rateLimitsByLimitId === "object" ? root.rateLimitsByLimitId : {};
  const entries = Object.values(byId), own = entries.filter((s) => s && (s === byId.codex || s.limitId === "codex"));
  // Another limit's usage stands in only when the response has no codex entry at all.
  const topIsOwn = top?.limitId == null || top.limitId === "codex";
  const candidates = own.length ? [...(topIsOwn ? [top] : []), ...own] : [top, ...entries];
  const selected = candidates.find(codexWindowsFrom) ?? candidates.find((s) => codexBlockFrom(null, [s], null));
  const windows = codexWindowsFrom(selected ?? root);
  const snapshots = [...new Set([selected, ...(topIsOwn && top ? [top] : []), ...own])];
  const status = codexBlockFrom(root, snapshots, windows);
  if (!windows && !status?.blocked && !status?.notice && !status?.block_clear) return null;
  return { ...(windows ?? {}), ...(status ?? {}) };
}

// `codex app-server` `account/rateLimits/read` response -> Relevo's rate_limits shape.
// Returns `{ unsupported: true }` on method-not-found errors, or `null` on empty/malformed payloads.
export function parseCodexRateLimits(payload) {
  if (payload == null) return null;
  if (typeof payload !== "string") return parseCodexMessage(payload);
  const text = payload.trim();
  if (!text) return null;
  try {
    return parseCodexMessage(JSON.parse(text));
  } catch { /* fall through to JSONL scan */ }
  let unsupported = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith("{")) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    const parsed = parseCodexMessage(msg);
    if (parsed?.unsupported) unsupported = true;
    else if (parsed) return parsed;
  }
  return unsupported ? { unsupported: true } : null;
}

// An account without a provider is a Claude account, as every config before providers wrote them.
export const providerOf = (account) => PROVIDERS[account?.provider] ?? PROVIDERS.claude;

// The provider whose CLI Herdr reports for a terminal, if any.
export const providerOfApp = (app) => Object.values(PROVIDERS).find((p) => app && p.apps.includes(app)) ?? null;

// The account a terminal runs on when its app alone says it: a provider with one account.
export const accountOfApp = (app) => {
  const p = providerOfApp(app);
  return p && !p.caps.accounts ? p.key : null;
};
