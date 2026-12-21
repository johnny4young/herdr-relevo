// What each agent CLI can do, so features ask a provider instead of comparing account keys. Pure.
// A provider without several accounts has one account, whose key is the provider's key.

// What a run's Claude agent may not edit in the app folder: its state, locks, mods or settings. A bare "*" would also
// match the reports folder: app files all carry an extension, folders are listed.
const APP_DIRS = ["mods", "data", "layouts", "themes", "icons", "frame", "telemetry", "relevo-workflow/artifacts", "relevo-workflow/archive"];

// Under the home folder. A reviewer can read hostile text, and its report reaches a writer that has the network.
const SECRETS = [".ssh", ".aws", ".gnupg", ".kube", ".docker", ".config/gh", ".config/gcloud", ".netrc", ".npmrc", ".codex/auth.json", ".local/state/relevo/secrets"];
export const ENV_FILES = [".env", ".env.local", ".env.*.local"];
// Codex starts itself again inside its sandbox, so the folders a home install lives in stay readable.
const CODEX_INSTALLS = [".local/bin", ".local/share/fnm", ".nvm", ".volta", ".bun", ".npm-global", ".codex/packages"];

const hasControlChar = (s) => {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 32 || c === 127) return true;
  }
  return false;
};

function normalizeAppHome(appHome) {
  if (typeof appHome !== "string") throw Error("Invalid appHome path");
  const trimmed = appHome.trim();
  if (!trimmed.startsWith("/") || hasControlChar(trimmed)) throw Error(`Invalid appHome path: ${JSON.stringify(appHome)}`);
  const normalized = trimmed.replace(/\/+$/, "");
  if (!normalized) throw Error("Invalid appHome path");
  const segments = normalized.slice(1).split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) throw Error(`Invalid appHome path: ${JSON.stringify(appHome)}`);
  return normalized;
}

function fnv1a32Hex(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

export const codexReviewerProfileName = (appHome) => `relevo-reviewer-${fnv1a32Hex(normalizeAppHome(appHome))}`;
export const codexReviewerPermissionProfile = (appHome) => `relevo_reviewer_${fnv1a32Hex(normalizeAppHome(appHome))}`;
export const isCodexReviewerProfile = (name) => typeof name === "string" && (name === "relevo-reviewer" || /^relevo-reviewer-[0-9a-f]{8}$/.test(name));

export function codexReviewerProfileToml(appHome) {
  const normalized = normalizeAppHome(appHome);
  const perm = codexReviewerPermissionProfile(normalized);
  const reports = `${normalized}/relevo-workflow/reports`;
  return [
    "# Managed by Relevo. Overwritten before each Codex review.",
    `default_permissions = ${JSON.stringify(perm)}`,
    "",
    `[permissions.${perm}.filesystem]`,
    '"/" = "read"',
    '"~" = "deny"',
    ...CODEX_INSTALLS.map((name) => `${JSON.stringify(`~/${name}`)} = "read"`),
    `${JSON.stringify(reports)} = "write"`,
    "",
    `[permissions.${perm}.filesystem.":workspace_roots"]`,
    '"." = "read"',
    ...ENV_FILES.map((name) => `${JSON.stringify(`**/${name}`)} = "deny"`),
    "",
  ].join("\n");
}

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
    runArgs({ role, home, sandboxed }) {
      const reports = `${home}/relevo-workflow/reports`;
      const reviewer = role === "reviewer";
      const deny = [
        ...["*.*", "relevo-workflow/*.*", ...APP_DIRS.map((dir) => `${dir}/**`)].map((glob) => `Edit(/${home}/${glob})`),
        "Bash(hc server stop:*)", "Bash(hc server restart:*)", "Bash(hc update:*)",
        ...(reviewer ? [...SECRETS.map((name) => `Read(~/${name})`), ...ENV_FILES.map((name) => `Read(**/${name})`)] : []),
      ];
      const settings = { ...(sandboxed ? { sandbox: { enabled: true, allowUnsandboxedCommands: false, failIfUnavailable: true, allowNewRepositories: false } } : {}),
        permissions: { allow: [`Edit(/${reports}/*.json)`], deny }, ...(reviewer ? { disableAllHooks: true } : {}) };
      return ["--add-dir", reports, "--permission-mode", reviewer ? "dontAsk" : "auto", "--settings", JSON.stringify(settings), ...(reviewer ? ["--tools", "Read,Write,Grep,Glob"] : [])];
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
    // Its model is config's RUN_CODEX_MODEL: no list to pick from.
    models: [],
    efforts: ["minimal", "low", "medium", "high", "xhigh"],
    speeds: ["standard", "fast", "ultrafast"],
    caps: { accounts: false, fork: false, quota: true, usage: true, skills: false, writer: true, runs: true },
    promptArgs: (prompt) => [prompt],
    defaultModel: (config) => config?.RUN_CODEX_MODEL ?? "gpt-6-luna",
    usageDirs: (_a, home) => [`${home}/.codex/sessions`, `${home}/.codex/archived_sessions`],
    // Its model goes with -m, already in a run's base flags; effort and service tier still have no dedicated CLI flags in Codex 0.179.
    modelArgs(r, base) {
      const args = [...base], at = args.indexOf("-m");
      if (r.model && at >= 0) args[at + 1] = r.model;
      if (r.effort) args.push("-c", `model_reasoning_effort="${r.effort}"`);
      if (r.speed === "fast" || r.speed === "ultrafast") args.push("-c", `service_tier="${r.speed}"`);
      return args;
    },
    // Reviewers load a Relevo-managed Config Profile V2 (`$CODEX_HOME/relevo-reviewer-<hash>.config.toml`) instead of
    // deprecated `-c` permission overrides or legacy `--sandbox read-only` (which blocks `--add-dir` too).
    // Hooks stay on: turning them off restarts Codex's shared server. Codex rejects --sandbox alongside --approve-for-me.
    runArgs({ role, home, sandboxed, config }) {
      const normalized = normalizeAppHome(home);
      const reports = `${normalized}/relevo-workflow/reports`;
      if (role === "reviewer") {
        return [
          "-m", this.defaultModel(config),
          "--ask-for-approval", "never",
          "--profile", codexReviewerProfileName(normalized),
          "--add-dir", reports,
        ];
      }
      const approveForMe = role === "executor" && config?.RUN_CODEX_APPROVAL === "approve-for-me";
      const modeArgs = approveForMe
        ? ["--approve-for-me"]
        : ["--sandbox", role === "executor" && !sandboxed ? "danger-full-access" : "workspace-write",
          "--ask-for-approval", "on-request"];
      return ["-m", this.defaultModel(config), ...modeArgs, "--add-dir", reports];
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
    models: ["gemini-4-neon-high", "gemini-4-carbon-high", "gemini-4-argon-high", "gemini-4-hydrogen-high", "gemini-3.8-flash-high"],
    efforts: ["low", "medium", "high", "xhigh", "max"],
    speeds: ["standard"],
    caps: { accounts: false, fork: false, quota: true, usage: true, skills: false, writer: false, runs: true },
    reportsQuota: true,
    promptArgs: (prompt) => ["-i", prompt],
    defaultModel: () => "",
    usageDirs: (_a, home) => [`${home}/.gemini/antigravity/brain`],
    modelArgs: (r, base) => [...base, ...(r.model ? ["--model", r.model] : []), ...(r.effort ? ["--effort", r.effort] : [])],
    // Auto mode approves edits and safe commands for writers. Not plan mode for reviewers: it asks before writing the
    // report. agy reads anywhere unless denied, a deny beats any allow, and its rules take absolute paths, not ~ or **.
    runArgs({ role, home, sandboxed, root, userHome }) {
      const reports = `${home}/relevo-workflow/reports`;
      if (role === "reviewer") {
        const settings = {
          toolPermission: "request-review",
          permissions: {
            allow: [`write_file(${reports})`, `edit_file(${reports})`],
            deny: ["command(*)", `write_file(${root})`, `edit_file(${root})`,
              ...[...SECRETS.map((name) => `${userHome}/${name}`), `${root}/.env`, `${root}/.env.local`].map((name) => `read_file(${name})`)],
          },
        };
        return ["--add-dir", reports, "--settings", JSON.stringify(settings), ...(sandboxed ? ["--sandbox"] : [])];
      }
      return ["--mode", "auto", "--add-dir", reports, ...(sandboxed ? ["--sandbox"] : [])];
    },
  },
};

// The CLIs with one login each, whose account Relevo adds from what it finds on the machine.
export const singleProviders = () => Object.values(PROVIDERS).filter((p) => !p.caps.accounts);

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
  for (const snapshot of candidates) {
    const windows = codexWindowsFrom(snapshot);
    if (windows) return windows;
  }
  return codexWindowsFrom(root);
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
