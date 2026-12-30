// Pure helpers for Codex accounts and their CODEX_HOME folders under $HOME.

export const DEFAULT_CODEX_HOME = ".codex";

const hasControlChar = (s) => {
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c < 32 || c === 127) return true;
  }
  return false;
};

const DISALLOWED_HOME_CHARS = /[()[\]{}*?,$]/;

export const setsCodexHome = (launcher) => /\bCODEX_HOME=/.test(launcher ?? "");

// Relative folder under $HOME, safe for inline TOML permission rules, Claude/Antigravity deny globs, and shell args.
export function normalizeCodexRelHome(value) {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw || raw === "~" || hasControlChar(raw) || raw.includes('"') || raw.includes("\\") || DISALLOWED_HOME_CHARS.test(raw)) return null;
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

// What a launcher sets CODEX_HOME to when `home` isn't known to be that folder, else null: Codex would run on one while
// Relevo protects and reads another. The default folder doesn't answer for a value only the shell knows, since a form
// fills it in by itself. Without `userHome`, an absolute path counts by its end.
export function launcherHomeConflict(launcher, home, userHome = null) {
  if (!setsCodexHome(launcher)) return null;
  const read = extractLauncherCodexHome(launcher);
  if (read) return !home || home === read ? null : read;
  const last = [...launcher.matchAll(LAUNCHER_CODEX_HOME)].at(-1), raw = last?.[1] ?? last?.[2] ?? last?.[3] ?? "CODEX_HOME";
  if (!raw.startsWith("/")) return home && home !== DEFAULT_CODEX_HOME ? null : raw;
  const folder = raw.replace(/\/+$/, "");
  return home && (userHome ? folder === `${userHome.replace(/\/+$/, "")}/${home}` : folder.endsWith(`/${home}`)) ? null : raw;
}

export const hasExplicitCodexAccounts = (cfg) => Array.isArray(cfg?.CODEX_ACCOUNTS) && cfg.CODEX_ACCOUNTS.length > 0;

function normalizeCodexEntry(a, chip = {}, { listed = false } = {}) {
  const launcher = typeof a?.launcher === "string" ? a.launcher : "codex";
  const rawHome = a?.home != null && String(a.home).trim() !== "" ? String(a.home).trim() : null;
  const normExplicit = rawHome ? normalizeCodexRelHome(rawHome) : null;
  const invalidHome = rawHome && !normExplicit ? rawHome : (a?.invalidHome ?? (listed ? launcherHomeConflict(launcher, normExplicit) : null));
  const home = invalidHome ? null : (normExplicit ?? extractLauncherCodexHome(launcher) ?? DEFAULT_CODEX_HOME);
  const bg = a?.bg || chip?.bg;
  const fg = a?.fg || chip?.fg;
  return {
    ...chip,
    ...a,
    key: a?.key || "codex",
    label: a?.label || chip?.label || "Codex",
    letter: a?.letter || chip?.letter || "X",
    launcher,
    home,
    ...(invalidHome ? { invalidHome } : {}),
    ...(bg ? { bg } : {}),
    ...(fg ? { fg } : {}),
    provider: "codex",
  };
}

// Precedence: non-empty CODEX_ACCOUNTS > CODEX > default single Codex account.
export function configuredCodexAccounts(cfgOrAccounts, chip = {}) {
  if (Array.isArray(cfgOrAccounts)) {
    const list = cfgOrAccounts.filter((a) => a && typeof a === "object");
    return list.length ? list.map((a) => normalizeCodexEntry(a, chip)) : [normalizeCodexEntry({}, chip)];
  }
  if (hasExplicitCodexAccounts(cfgOrAccounts)) {
    return cfgOrAccounts.CODEX_ACCOUNTS.filter((a) => a && typeof a === "object").map((a) => normalizeCodexEntry(a, chip, { listed: true }));
  }
  if (cfgOrAccounts?.CODEX && typeof cfgOrAccounts.CODEX === "object") {
    return [normalizeCodexEntry(cfgOrAccounts.CODEX, chip)];
  }
  return [normalizeCodexEntry({}, chip)];
}

export function codexHomeDir(account, userHome) {
  if (account?.invalidHome) return null;
  const hasExplicit = account?.home != null && String(account.home).trim() !== "";
  const rel = hasExplicit
    ? normalizeCodexRelHome(account.home)
    : (extractLauncherCodexHome(account?.launcher) ?? DEFAULT_CODEX_HOME);
  if (!rel) return null;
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

// ~/.codex and every configured home, relative to the home folder.
export function codexHomes(cfgOrAccounts = null) {
  const configured = cfgOrAccounts ? configuredCodexAccounts(cfgOrAccounts).map((a) => normalizeCodexRelHome(a.home)) : [];
  return [...new Set([DEFAULT_CODEX_HOME, ...configured.filter(Boolean)])];
}

export const codexAuthSecrets = (cfgOrAccounts) => codexHomes(cfgOrAccounts).map((home) => `${home}/auth.json`);

export function codexWorktreeHomes(cfgOrAccounts = null, userHome = null) {
  const base = typeof userHome === "string" && userHome.trim() ? userHome.trim().replace(/\/+$/, "") : null;
  return codexHomes(cfgOrAccounts).map((rel) => (base ? `${base}/${rel}/worktrees/` : `/${rel}/worktrees/`));
}

// Returns the empty slot parent under `<home>/<rel>/worktrees/<slot>/<repo>`, or null if the path does not match.
export function codexWorktreeParent(worktreePath, prefixes, { anchored = false } = {}) {
  const normalized = String(worktreePath ?? "").replace(/\/+$/, "");
  if (!normalized) return null;
  for (const rawPrefix of prefixes ?? []) {
    const prefix = String(rawPrefix ?? "");
    if (!prefix) continue;
    let rest = null;
    if (anchored) {
      if (normalized.startsWith(prefix)) rest = normalized.slice(prefix.length);
    } else {
      const idx = normalized.indexOf(prefix);
      if (idx >= 0) rest = normalized.slice(idx + prefix.length);
    }
    if (!rest) continue;
    const parts = rest.split("/").filter(Boolean);
    if (parts.length >= 2 && !parts.some((seg) => seg === "." || seg === "..")) {
      return normalized.split("/").slice(0, -1).join("/");
    }
  }
  return null;
}

// Shell prefix isolating CODEX_HOME for a Codex account without interpolating untrusted values into the script.
export function codexHomeEnvPrefix(account, { explicitList = false, start = 1, pos } = {}) {
  if (!account || account.provider !== "codex") return { prefix: "", values: [] };
  if (account.invalidHome) throw Error(`Invalid Codex home for ${account.key || "codex"}: ${account.invalidHome}`);
  if (account.home != null && !normalizeCodexRelHome(account.home)) {
    throw Error(`Invalid Codex home for ${account.key || "codex"}: ${account.home}`);
  }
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
