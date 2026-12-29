// Pure helpers for Codex accounts and their CODEX_HOME folders under $HOME.

export const DEFAULT_CODEX_HOME = ".codex";
export const DEFAULT_CODEX_CHIP = { label: "Codex", letter: "X", bg: "#4fd6be", fg: "#1e2030" };

const hasControlChar = (s) => {
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c < 32 || c === 127) return true;
  }
  return false;
};

export const setsCodexHome = (launcher) => /\bCODEX_HOME=/.test(launcher ?? "");

// Relative folder under $HOME, safe for inline TOML permission rules and shell positional arguments.
export function normalizeCodexRelHome(value) {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw || raw === "~" || hasControlChar(raw) || raw.includes('"') || raw.includes("\\")) return null;
  const stripped = raw.startsWith("~/") ? raw.slice(2) : raw;
  const trimmed = stripped.replace(/\/+$/, "");
  if (!trimmed || trimmed.startsWith("/")) return null;
  const parts = trimmed.split("/");
  if (parts.some((seg) => !seg || seg === "." || seg === "..")) return null;
  return trimmed;
}

// Extracts a literal $HOME / ${HOME} / ~ relative CODEX_HOME assignment from a launcher command, or null.
const LAUNCHER_CODEX_HOME = /(?:^|[\s;|&])CODEX_HOME=(?:"([^"]+)"|'([^']+)'|([^\s;|&'"]+))/g;
export function extractLauncherCodexHome(launcher) {
  if (typeof launcher !== "string" || !launcher) return null;
  let last = null;
  for (const m of launcher.matchAll(LAUNCHER_CODEX_HOME)) {
    const raw = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (!raw) continue;
    if (raw.startsWith("$HOME/")) last = normalizeCodexRelHome(raw.slice("$HOME/".length));
    else if (raw.startsWith("${HOME}/")) last = normalizeCodexRelHome(raw.slice("${HOME}/".length));
    else if (raw.startsWith("~/")) last = normalizeCodexRelHome(raw);
    else last = null;
  }
  return last;
}

export const hasExplicitCodexAccounts = (cfg) => Array.isArray(cfg?.CODEX_ACCOUNTS) && cfg.CODEX_ACCOUNTS.length > 0;

function normalizeCodexEntry(a) {
  const launcher = typeof a?.launcher === "string" ? a.launcher : "codex";
  const rawHome = a?.home != null && String(a.home).trim() !== "" ? a.home : null;
  const home = (rawHome ? normalizeCodexRelHome(rawHome) : extractLauncherCodexHome(launcher)) ?? DEFAULT_CODEX_HOME;
  return {
    ...DEFAULT_CODEX_CHIP,
    ...a,
    key: a?.key || "codex",
    label: a?.label || DEFAULT_CODEX_CHIP.label,
    letter: a?.letter || DEFAULT_CODEX_CHIP.letter,
    launcher,
    home,
    bg: a?.bg || DEFAULT_CODEX_CHIP.bg,
    fg: a?.fg || DEFAULT_CODEX_CHIP.fg,
    provider: "codex",
  };
}

// Precedence: non-empty CODEX_ACCOUNTS > CODEX > default single Codex account.
export function configuredCodexAccounts(cfgOrAccounts) {
  if (Array.isArray(cfgOrAccounts)) {
    const list = cfgOrAccounts.filter((a) => a && typeof a === "object");
    return list.length ? list.map(normalizeCodexEntry) : [normalizeCodexEntry({})];
  }
  if (hasExplicitCodexAccounts(cfgOrAccounts)) {
    return cfgOrAccounts.CODEX_ACCOUNTS.filter((a) => a && typeof a === "object").map(normalizeCodexEntry);
  }
  if (cfgOrAccounts?.CODEX && typeof cfgOrAccounts.CODEX === "object") {
    return [normalizeCodexEntry(cfgOrAccounts.CODEX)];
  }
  return [normalizeCodexEntry({})];
}

export function codexHomeDir(account, userHome) {
  const rel = normalizeCodexRelHome(account?.home) ?? extractLauncherCodexHome(account?.launcher) ?? DEFAULT_CODEX_HOME;
  const base = String(userHome ?? "").replace(/\/+$/, "");
  return `${base}/${rel}`;
}

export function codexAccountForHome(rawHome, accounts, userHome) {
  const base = String(userHome ?? "").replace(/\/+$/, "");
  if (!base) return null;
  let target;
  if (rawHome == null || String(rawHome).trim() === "") {
    target = `${base}/${DEFAULT_CODEX_HOME}`;
  } else {
    const raw = String(rawHome).trim();
    const expanded = raw.startsWith("~/") ? `${base}${raw.slice(1)}` : raw;
    target = expanded.replace(/\/+$/, "");
  }
  const list = (accounts ?? []).filter((a) => a?.provider === "codex");
  return list.find((a) => codexHomeDir(a, base) === target) ?? null;
}

export function codexAuthSecrets(cfgOrAccounts) {
  const out = new Set([`${DEFAULT_CODEX_HOME}/auth.json`]);
  if (cfgOrAccounts) {
    for (const a of configuredCodexAccounts(cfgOrAccounts)) {
      const rel = normalizeCodexRelHome(a.home);
      if (rel) out.add(`${rel}/auth.json`);
    }
  }
  return [...out];
}

export function codexWorktreeHomes(cfgOrAccounts) {
  const out = new Set([`/${DEFAULT_CODEX_HOME}/worktrees/`]);
  if (cfgOrAccounts) {
    for (const a of configuredCodexAccounts(cfgOrAccounts)) {
      const rel = normalizeCodexRelHome(a.home);
      if (rel) out.add(`/${rel}/worktrees/`);
    }
  }
  return [...out];
}

// Shell prefix isolating CODEX_HOME for a Codex account without interpolating untrusted values into the script.
export function codexHomeEnvPrefix(account, { explicitList = false, start = 1, pos } = {}) {
  if (!account || account.provider !== "codex") return { prefix: "", values: [] };
  if (setsCodexHome(account.launcher)) return { prefix: "", values: [] };
  const rel = normalizeCodexRelHome(account.home) ?? DEFAULT_CODEX_HOME;
  if (rel !== DEFAULT_CODEX_HOME) {
    return { prefix: `export CODEX_HOME="$HOME/"${pos(start)}; `, values: [rel] };
  }
  if (explicitList) {
    return { prefix: "unset CODEX_HOME; ", values: [] };
  }
  return { prefix: "", values: [] };
}
