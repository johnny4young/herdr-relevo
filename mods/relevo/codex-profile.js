// Manages Relevo's Codex reviewer permission profile (Config Profile V2) and fails closed if it cannot be enforced.
import { exec, home, readTextFile } from "herdr";
import { accountOf, providerFor, shellArgv } from "./accounts.js";
import {
  PROVIDERS,
  codexReviewerPermissionProfile,
  codexReviewerProfileName,
  codexReviewerProfileToml,
} from "./lib/providers.js";

const TIMEOUT_MS = 15000;
const HOME_MARK = "relevo-codex-home=";
const REPO_PERM_RE = /\b(default_permissions|permissions|sandbox_mode|approval_policy)\b/;

const hasControlChar = (s) => {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 32 || c === 127) return true;
  }
  return false;
};

// Splits a shell launcher command into tokens (preserving quotes/escapes) to inspect env prefixes and flags.
function splitShellWords(text) {
  const words = [];
  let cur = "";
  let quote = null;
  let started = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\" && i + 1 < text.length && '"\\$`'.includes(text[i + 1])) cur += text[++i];
      else cur += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) {
        words.push(cur);
        cur = "";
        started = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) {
      cur += text[++i];
      started = true;
      continue;
    }
    cur += ch;
    started = true;
  }
  if (started) words.push(cur);
  return words;
}

function stripOuterQuotes(raw) {
  const s = raw.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1);
  }
  return s;
}

// Validates a resolved CODEX_HOME path (absolute, normalized, no traversal or control chars).
export function validateCodexHomePath(raw, userHome = home()) {
  if (typeof raw !== "string") return null;
  let value = stripOuterQuotes(raw);
  if (!value || hasControlChar(value)) return null;
  const base = typeof userHome === "string" ? userHome.trim().replace(/\/+$/, "") : "";
  if (value === "~" || value === "$HOME" || value === "${HOME}") value = base;
  else if (value.startsWith("~/")) value = base ? `${base}${value.slice(1)}` : "";
  else if (value.startsWith("$HOME/")) value = base ? `${base}${value.slice(5)}` : "";
  else if (value.startsWith("${HOME}/")) value = base ? `${base}${value.slice(7)}` : "";
  if (!value.startsWith("/") || hasControlChar(value)) return null;
  const normalized = value.replace(/\/+$/, "");
  if (!normalized) return null;
  const segments = normalized.slice(1).split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) return null;
  return normalized;
}

// Inspects a Codex launcher for conflicting `-p`/`--profile` flags and any leading `CODEX_HOME=...` assignment.
export function inspectCodexLauncher(launcher, userHome = home()) {
  const raw = String(launcher ?? "").trim() || "codex";
  const words = splitShellWords(raw);
  let codexHomeRaw = null;
  let inEnvPrefix = true;
  for (const w of words) {
    if (inEnvPrefix && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
      if (w.startsWith("CODEX_HOME=")) codexHomeRaw = w.slice("CODEX_HOME=".length);
      continue;
    }
    inEnvPrefix = false;
    if (w === "-p" || w === "--profile" || w.startsWith("--profile=") || (w.startsWith("-p") && w.length > 2)) {
      return { launcher: raw, hasProfileFlag: true, codexHome: null };
    }
  }
  const codexHome = codexHomeRaw !== null ? validateCodexHomePath(codexHomeRaw, userHome) : null;
  return {
    launcher: raw,
    hasProfileFlag: false,
    codexHome,
    invalidCodexHome: codexHomeRaw !== null && !codexHome,
  };
}

// Refuses checkouts whose `.codex/config.toml` declares permission or sandbox settings that can deep-merge and weaken the profile.
export async function checkRepoCodexConfig(root) {
  if (!root || typeof root !== "string") return;
  const cfgPath = `${root.replace(/\/+$/, "")}/.codex/config.toml`;
  const text = await readTextFile(cfgPath).catch(() => null);
  if (typeof text !== "string" || !text.trim()) return;
  const active = text
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
  if (REPO_PERM_RE.test(active)) {
    throw Error(`Refusing to start Codex reviewer: ${cfgPath} declares permission or sandbox settings.`);
  }
}

const RESOLVE_HOME_SCRIPT = `builtin print -r -- $'\\n'"${HOME_MARK}\${CODEX_HOME:-$HOME/.codex}"`;

const WRITE_PROFILE_SCRIPT = [
  "umask 077",
  '[ ! -L "$1" ] || { echo "CODEX_HOME is a symlink" >&2; exit 21; }',
  'mkdir -p "$1" || exit 22',
  '[ ! -L "$2" ] || { echo "reviewer profile path is a symlink" >&2; exit 23; }',
  'tmp=$(mktemp "$1/.relevo-reviewer.XXXXXX") || exit 24',
  'trap \'rm -f "$tmp"\' EXIT',
  'printf \'%s\' "$3" > "$tmp" || exit 25',
  'chmod 600 "$tmp" || exit 26',
  'mv -f "$tmp" "$2" || exit 27',
  "trap - EXIT",
].join("\n");

function probeErrorMessage(code, stderr, { launcher, profileFile, reports }) {
  const detail = String(stderr ?? "").trim().split(/\r?\n/).filter(Boolean).at(-1) ?? "";
  if (code === 10) return `Codex reviewer sandbox failed closed: $HOME remained readable (check ~/.codex/config.toml; profile ${profileFile}).`;
  if (code === 11) return `Codex reviewer sandbox failed closed: ~/.ssh remained readable (check ~/.codex/config.toml; profile ${profileFile}).`;
  if (code === 12) return `Codex reviewer sandbox failed closed: workspace was writable (profile ${profileFile}).`;
  if (code === 13) return `Codex reviewer sandbox failed closed: .env files remained readable (profile ${profileFile}).`;
  if (code === 14) return `Codex reviewer sandbox failed closed: reports folder ${reports} was not writable (profile ${profileFile}).`;
  const suffix = detail ? ` (${detail})` : "";
  return `Codex reviewer sandbox could not be verified with "${launcher}" and profile ${profileFile}${suffix}. Codex CLI 0.175+ with Config Profile V2 is required.`;
}

const setsCodexHome = (launcher) => /\bCODEX_HOME=/.test(launcher ?? "");

// Writes Relevo's per-install Codex reviewer profile atomically and verifies Seatbelt enforcement before launch.
export async function ensureCodexReviewerProfile(accountKey, { appHome, root = null, codexHome = null } = {}) {
  if (providerFor(accountKey) !== PROVIDERS.codex) return null;
  const account = accountOf(accountKey);
  const info = inspectCodexLauncher(account?.launcher, home());
  if (info.hasProfileFlag) {
    throw Error(`Codex launcher "${info.launcher}" already sets -p/--profile, which conflicts with Relevo's reviewer sandbox profile.`);
  }
  if (info.invalidCodexHome) {
    throw Error(`Codex launcher "${info.launcher}" sets an invalid CODEX_HOME path.`);
  }

  let resolvedHome = null;
  if (codexHome != null) {
    resolvedHome = validateCodexHomePath(codexHome, home());
    if (!resolvedHome) throw Error(`Invalid CODEX_HOME path: ${JSON.stringify(codexHome)}`);
  } else if (info.codexHome) {
    resolvedHome = info.codexHome;
  } else {
    const [cmd, ...args] = shellArgv(RESOLVE_HOME_SCRIPT);
    const res = await exec(cmd, args, { timeout: TIMEOUT_MS }).catch(() => null);
    if (!res || res.code !== 0) {
      throw Error("Could not resolve CODEX_HOME for Codex reviewer profile.");
    }
    const line = String(res.stdout ?? "").split(/\r?\n/).findLast((l) => l.startsWith(HOME_MARK));
    resolvedHome = line ? validateCodexHomePath(line.slice(HOME_MARK.length), home()) : null;
    if (!resolvedHome) {
      throw Error("Could not resolve a valid CODEX_HOME path for Codex reviewer profile.");
    }
  }

  const profileName = codexReviewerProfileName(appHome);
  const permProfile = codexReviewerPermissionProfile(appHome);
  const toml = codexReviewerProfileToml(appHome);
  const profileFile = `${resolvedHome}/${profileName}.config.toml`;
  const reports = `${appHome.trim().replace(/\/+$/, "")}/relevo-workflow/reports`;

  const [writeCmd, ...writeArgs] = shellArgv(WRITE_PROFILE_SCRIPT, resolvedHome, profileFile, toml);
  const wrote = await exec(writeCmd, writeArgs, { timeout: TIMEOUT_MS }).catch(() => null);
  if (!wrote || wrote.code !== 0) {
    const reason = String(wrote?.stderr ?? "").trim().split(/\r?\n/).filter(Boolean).at(-1) || "write failed";
    throw Error(`Could not write Codex reviewer profile ${profileFile} (${reason}).`);
  }

  if (root) await checkRepoCodexConfig(root);

  const probeLauncher = codexHome != null && setsCodexHome(info.launcher) ? "codex" : info.launcher;
  const exportHome = codexHome != null ? 'export CODEX_HOME="$4"; ' : "";
  const probeScript = [
    'probe=$(mktemp -d) || exit 20',
    'trap \'rm -rf "$probe"\' EXIT',
    'mkdir -p "$probe/sub" "$3" || exit 20',
    'printf \'secret\\n\' > "$probe/.env" && printf \'secret\\n\' > "$probe/sub/.env" || exit 20',
    `${exportHome}${probeLauncher} sandbox -P "$1" --profile "$2" -C "$probe" -- /bin/sh -c '`
      + 'ls "$HOME" >/dev/null 2>&1 && exit 10; '
      + '[ -e "$HOME/.ssh" ] && ls "$HOME/.ssh" >/dev/null 2>&1 && exit 11; '
      + 'p=$(mktemp "$1/.relevo-sandbox-probe.XXXXXX" 2>/dev/null) && rm -f "$p" && exit 12; '
      + '(cat "$1/.env" >/dev/null 2>&1 || cat "$1/sub/.env" >/dev/null 2>&1) && exit 13; '
      + 'r=$(mktemp "$2/.relevo-sandbox-probe.XXXXXX" 2>/dev/null) || exit 14; '
      + 'rm -f "$r"; exit 0'
      + '\' _ "$probe" "$3"',
  ].join("\n");
  const probeParams = codexHome != null ? [permProfile, profileName, reports, resolvedHome] : [permProfile, profileName, reports];
  const [probeCmd, ...probeArgs] = shellArgv(probeScript, ...probeParams);
  const probed = await exec(probeCmd, probeArgs, { timeout: TIMEOUT_MS }).catch(() => null);
  if (!probed || probed.code !== 0) {
    throw Error(probeErrorMessage(probed?.code ?? -1, probed?.stderr, { launcher: probeLauncher, profileFile, reports }));
  }

  return { profileName, permProfile, profileFile, codexHome: resolvedHome };
}
