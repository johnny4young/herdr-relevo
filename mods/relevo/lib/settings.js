// config.js as data: rendering it back to source and checking a setup before it is written.
import { ATOMIC_WRITE_SCRIPT } from "./atomic-write.js";
import { CODEX_APPROVALS_SETTING } from "./glance.js";
import { DEFAULT_DEEP_REVIEW, checkDeepReview } from "./deep-setup.js";
import { OWNER } from "./github.js";
import { PROVIDERS, providerOf } from "./providers.js";
import { DEFAULT_CODEX_HOME, configuredCodexAccounts, extractLauncherCodexHome, hasExplicitCodexAccounts, launcherHomeConflict, normalizeCodexRelHome } from "./codex-home.js";
import { validateReviewRulesSource } from "./review-rules.js";
import { QUOTA_STRATEGIES } from "./quota-routing.js";
import { HANDOFF_ACCOUNT_DIALOG_MODES, configuredAccountDialog } from "./handoff.js";

const WIDTH = 130;
const SKILL_KEYS = ["review", "fix", "comments"];
const ACCOUNT_FIELDS = ["key", "label", "letter", "launcher", "bg", "fg"];

// sh -c WRITE_SCRIPT sh <path> <text> [<panels path> <panels text> [<notice path> <notice text>]]: atomic renames, so the
// mod never reloads a half-written config. The panels go first and may fail; the notice records a choice only once it is saved.
export const WRITE_SCRIPT = `if [ -n "$3" ]; then (set -- "$3" "$4"; ${ATOMIC_WRITE_SCRIPT}) 2>/dev/null; fi; (${ATOMIC_WRITE_SCRIPT}) || exit 1; if [ -n "$5" ]; then (set -- "$5" "$6"; ${ATOMIC_WRITE_SCRIPT}) 2>/dev/null; fi; exit 0`;

export const slug =(label) => (label ?? "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "")
  .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

export const parseList = (text) => (text ?? "").split(",").map((s) => s.trim()).filter(Boolean);

// The ABOUT line: what is installed, and a newer release when GitHub has one.
export function aboutLine({ relevo, herdr, latest, homebrew = null }) {
  const parts = [`Relevo ${relevo ?? "not installed by install.sh"}`, herdr && `Herdr ${herdr}`].filter(Boolean);
  const update = relevo && newer(latest, relevo) ? `${latest} available: ${homebrew ?? "relevo update, or run the installer again (in a clone, after git pull --ff-only)"}` : null;
  return { text: parts.join(" · "), update };
}

const parts = (v) => /^v?(\d+)\.(\d+)\.(\d+)$/.exec(v ?? "")?.slice(1).map(Number) ?? null;
// Whether `a` is a later x.y.z than `b`; anything else is never newer.
export function newer(a, b) {
  const x = parts(a), y = parts(b);
  if (!x || !y) return false;
  const i = x.findIndex((n, k) => n !== y[k]);
  return i >= 0 && x[i] > y[i];
}

export const isHex = (c) => /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(c ?? "");

const keyText = (k) => (/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k));

function value(v) {
  if (Array.isArray(v)) return `[${v.map(value).join(", ")}]`;
  if (v && typeof v === "object") return `{ ${Object.entries(v).map(([k, x]) => `${keyText(k)}: ${value(x)}`).join(", ")} }`;
  return JSON.stringify(v);
}

// One line when it fits, else its fields packed onto lines under WIDTH, like config.example.js.
function block(obj, indent, prefix, suffix) {
  const pad = " ".repeat(indent);
  const line = `${pad}${prefix}${value(obj)}${suffix}`;
  if (line.length <= WIDTH) return line;
  const inner = " ".repeat(indent + 2), rows = [];
  let row = "";
  for (const [k, x] of Object.entries(obj)) {
    const field = `${keyText(k)}: ${value(x)},`;
    if (row && inner.length + row.length + 1 + field.length > WIDTH) {
      rows.push(inner + row);
      row = field;
    } else {
      row = row ? `${row} ${field}` : field;
    }
  }
  if (row) rows.push(inner + row);
  return [`${pad}${prefix}{`, ...rows, `${pad}}${suffix}`].join("\n");
}

const list = (name, items) => [`export const ${name} = [`, ...items.map((o) => block(o, 2, "", ",")), "];"].join("\n");

const flat = (name, v) => {
  const line = `export const ${name} = ${value(v)};`;
  if (line.length <= WIDTH || !Array.isArray(v)) return line;
  return [`export const ${name} = [`, ...v.map((x) => `  ${value(x)},`), "];"].join("\n");
};

// What Settings edits; anything else config.js exports is written back as it was.
const EDITED = ["ACCOUNTS", "CODEX", "CODEX_ACCOUNTS", "USE_CODEX", "OTHER_CLIS", "IGNORED_CLIS", "CONTEXTS", "FALLBACK", "REPOS_ROOT", "BACKUPS_ROOT", "SKILLS", "REPLIES", "DEEP_REVIEW", "QUOTA_POLLING", "QUOTA_STRATEGY", "ALERTS_VIA", "HANDOFF_ACCOUNT_DIALOG", "REVIEW_OWNERS"];
export const QUOTA_POLLING_MODES = ["passive", "direct"];
export const configuredQuotaPolling = (c) => (QUOTA_POLLING_MODES.includes(c?.QUOTA_POLLING) ? c.QUOTA_POLLING : null);
export { QUOTA_STRATEGIES };
export const configuredQuotaStrategy = (c) => (QUOTA_STRATEGIES.includes(c?.QUOTA_STRATEGY) ? c.QUOTA_STRATEGY : null);
export const ALERTS_VIAS = ["herdr", "terminal-notifier"];
export const configuredAlertsVia = (c) => (ALERTS_VIAS.includes(c?.ALERTS_VIA) ? c.ALERTS_VIA : null);
export { HANDOFF_ACCOUNT_DIALOG_MODES, configuredAccountDialog };
const DIALOG_NOTE = "// \"ask\": let Claude Code show its account-switch prompt on handoff; \"skip\": pass CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1.";
const DIALOG_LINE = /^export const HANDOFF_ACCOUNT_DIALOG\s*=.*$/m;
// config.js's text with the choice and nothing else changed, so what you wrote there by hand stays.
export function withAccountDialog(text, choice) {
  const line = flat("HANDOFF_ACCOUNT_DIALOG", choice);
  if (DIALOG_LINE.test(text)) return text.replace(DIALOG_LINE, line);
  // Exported in some other way: a second one would stop the mod from loading.
  if (/^(?!\s*\/\/).*\bHANDOFF_ACCOUNT_DIALOG\b/m.test(text)) return null;
  return `${text.trimEnd()}\n\n${DIALOG_NOTE}\n${line}\n`;
}
const NOTES = {
  RUN_CODEX_MODEL: "// Optional model for a run's Codex agent (unset: Codex's own default).",
  RUN_CODEX_APPROVAL: "// \"approve-for-me\": Codex executors use --approve-for-me (implies workspace-write) instead of --ask-for-approval on-request. Without it, what Codex asks for goes to you.",
  RUN_MUST_FIX: "// A run's reviewer sends the work back only for findings at this level or above: \"blocker\", \"major\" or \"minor\".",
  RUN_DRAFT_PR: "// false: accepting a run in its own worktree only commits to its branch, without opening the draft pull request.",
  RUN_SANDBOX: "// true: a run's agents also keep Bash in the OS sandbox, where builds that need the network fail. Claude's auto mode still reviews each command.",
  MACHINE_LIMITS: "// Optional machine health limits for holding new runs: { startLoad, startMemory, startDisk } (null disables one).",
  REPO_RUNS: "// Per-repo Run hooks (trusted local config only): { \"owner/repo\": { branchPattern, setupCommand, acceptCommand } }.\n// setupCommand and acceptCommand only apply to \"owner/repo\" or exact absolute-path keys (never \"*\" or folder names).",
  REVIEW_RULES_SOURCE: "// Optional approved repository review rules (read-only data): local path, \"owner/repo:path\", or { repo, path, ref }.",
  GLANCE_ENABLED: "// true: export a compact <=15 KB snapshot to ~/.local/state/relevo/glance/snapshot.json for the opt-in Glance SSE daemon.",
  [CODEX_APPROVALS_SETTING]: "// true: Glance shows the command Codex waits to approve and lets a client answer it. The command can hold paths, tokens or private data, and every client with the Glance token sees it.\n// WARNING: any local process that can reach the port can approve, including a Codex agent with sandbox network access. Keep it off whenever Codex agents run with network on.",
  FIX_AGENT_LABELS: "// Optional PR labels watched by automated agents (warn before Fix with a run; replaces default [\"claude-pr-steward-watching\"], [] disables).",
};

function others(c) {
  return Object.entries(c).filter(([name, v]) => !EDITED.includes(name) && /^[A-Za-z_$][\w$]*$/.test(name) && v !== undefined && typeof v !== "function")
    .flatMap(([name, v]) => [...(NOTES[name] ? [NOTES[name]] : []),
      v && typeof v === "object" && !Array.isArray(v) ? block(v, 0, `export const ${name} = `, ";") : flat(name, v), ""]);
}

export function renderConfig(c) {
  const defaultCodex = () => {
    const { provider: _p, ...entry } = configuredCodexAccounts(c, PROVIDERS.codex.chip)[0];
    return entry;
  };
  const codexBlock = hasExplicitCodexAccounts(c)
    ? [
      "// Separate Codex accounts (e.g. personal and work), each with its own launcher and CODEX_HOME under home.",
      list("CODEX_ACCOUNTS", c.CODEX_ACCOUNTS),
    ]
    : [block(c.CODEX ?? defaultCodex(), 0, "export const CODEX = ", ";")];
  return [
    "// Everything personal to one setup: accounts, contexts, folders and skills. Relevo's Settings rewrites this file.",
    "",
    "// Each Claude account: `launcher` is the shell command that starts it, `claudeDir` its",
    "// CLAUDE_CONFIG_DIR under home, `bg`/`fg` its chip colors, `provider` its CLI (lib/providers.js; \"claude\" if unset).",
    "// An account outside ~/.claude doesn't load its CLAUDE.md and rules; Settings > Health can share them.",
    list("ACCOUNTS", c.ACCOUNTS),
    "",
    ...codexBlock,
    "// false: Codex stays out of every account list and every default (runs, second opinions, deep reviews, handoffs).",
    flat("USE_CODEX", c.USE_CODEX ?? true),
    "",
    "// Other CLIs with one login each (`provider` and `key` alike, lib/providers.js), added from Reviews; `on: false` turns one off.",
    list("OTHER_CLIS", c.OTHER_CLIS ?? []),
    "// The CLIs Reviews found and you turned down: it doesn't offer them again.",
    flat("IGNORED_CLIS", c.IGNORED_CLIS ?? []),
    "",
    "// The first context is the default. The others claim the repos whose GitHub owner is in `orgs`,",
    "// and each gets a space folder with that key.",
    list("CONTEXTS", c.CONTEXTS),
    "",
    "// Who takes over when the repo's account is out of quota, in order.",
    flat("FALLBACK", c.FALLBACK),
    "",
    "// Clones live directly under this folder in home.",
    flat("REPOS_ROOT", c.REPOS_ROOT),
    "",
    "// Where Save patch and Save commits write, under home.",
    flat("BACKUPS_ROOT", c.BACKUPS_ROOT ?? "relevo-backups"),
    "",
    "// The slash commands the Inbox launches on a PR: a review, a CI fix and answering review comments.",
    block(c.SKILLS, 0, "export const SKILLS = ", ";"),
    "",
    "// What the quick replies menu offers to send an agent (⌥⌘S, or ↩ beside an agent).",
    flat("REPLIES", c.REPLIES ?? []),
    "",
    "// Who reviews a PR in Deep review: an account (\"repo\" is the repo's own), its model (empty: the default) and effort.",
    "// \"opus\" is Opus 5.6 since Claude Code 2.1.354. If your organization needs zero data retention and isn't confirmed for 5.6,",
    "// use \"claude-opus-5-5\". Without an effort, 5.6 models start at medium.",
    list("DEEP_REVIEW", c.DEEP_REVIEW ?? DEFAULT_DEEP_REVIEW),
    "",
    ...(QUOTA_POLLING_MODES.includes(c.QUOTA_POLLING) ? [
      "// \"passive\": local statusline snapshots + official CLI usage only; \"direct\": opt-in provider usage endpoints.",
      flat("QUOTA_POLLING", c.QUOTA_POLLING),
      "",
    ] : []),
    ...(QUOTA_STRATEGIES.includes(c.QUOTA_STRATEGY) ? [
      "// \"least-used\": pick the alternate with the most quota left; \"expiring-first\": prefer the one whose weekly quota resets soonest;",
      "// \"wait-for-reset\": stay on the repo's account and wait for reset.",
      flat("QUOTA_STRATEGY", c.QUOTA_STRATEGY),
      "",
    ] : []),
    ...(ALERTS_VIAS.includes(c.ALERTS_VIA) ? [
      "// Alerts while Herdr is behind another app. \"herdr\": Herdr's own notifications when it offers them, else terminal-notifier.",
      "// \"terminal-notifier\" (macOS): always that, for when macOS doesn't allow Herdr's. If it isn't installed, alerts show",
      "// through osascript and a click on one doesn't open the agent.",
      flat("ALERTS_VIA", c.ALERTS_VIA),
      "",
    ] : []),
    ...(HANDOFF_ACCOUNT_DIALOG_MODES.includes(c.HANDOFF_ACCOUNT_DIALOG) ? [
      DIALOG_NOTE,
      flat("HANDOFF_ACCOUNT_DIALOG", c.HANDOFF_ACCOUNT_DIALOG),
      "",
    ] : []),
    "// GitHub users or orgs whose repos' open PRs by others show in Reviews, asked or not; \"@me\" is you, [] only review requests.",
    flat("REVIEW_OWNERS", c.REVIEW_OWNERS ?? ["@me"]),
    "",
    ...others(c),
  ].join("\n");
}

// Errors as { at, message }; `at` names the field ("accounts.1.bg", "codex.launcher", "fallback").
export function validate(c, { userHome = null } = {}) {
  const errors = [];
  const fail = (at, message) => errors.push({ at, message });
  const accounts = c.ACCOUNTS ?? [], contexts = c.CONTEXTS ?? [];
  const useCodexList = hasExplicitCodexAccounts(c);
  const emptyCodexList = Array.isArray(c.CODEX_ACCOUNTS) && c.CODEX_ACCOUNTS.length === 0;
  const codexList = useCodexList ? c.CODEX_ACCOUNTS : (c.CODEX ? [c.CODEX] : []);
  const legacyCodexKey = !useCodexList ? c.CODEX?.key : null;
  if (!accounts.length) fail("accounts", "Add at least one account");
  const seen = new Set();
  accounts.forEach((a, i) => {
    const name = a.label || `Account ${i + 1}`;
    for (const field of [...ACCOUNT_FIELDS, ...(providerOf(a).key === "claude" ? ["claudeDir"] : [])]) {
      if (!a[field]?.trim()) fail(`accounts.${i}.${field}`, `${name}: ${field} is required`);
    }
    if (a.provider && !PROVIDERS[a.provider]) fail(`accounts.${i}.provider`, `${name}: provider is one of ${Object.keys(PROVIDERS).join(", ")}`);
    if (a.key && !/^[A-Za-z0-9_-]+$/.test(a.key)) fail(`accounts.${i}.key`, `${name}: the key takes letters, digits and dashes`);
    else if (a.key && (seen.has(a.key) || (legacyCodexKey && a.key === legacyCodexKey))) fail(`accounts.${i}.key`, `${name}: key "${a.key}" is taken`);
    seen.add(a.key);
    if (a.letter && [...a.letter].length > 2) fail(`accounts.${i}.letter`, `${name}: the letter is one or two characters`);
    for (const field of ["bg", "fg"]) {
      if (a[field] && !isHex(a[field])) fail(`accounts.${i}.${field}`, `${name}: ${field} is a hex color like #1e2030`);
    }
  });
  if ((emptyCodexList || !codexList.length) && c.USE_CODEX !== false) {
    fail("codex", "Codex: add at least one Codex account or turn Codex off");
  }
  const codexKeys = new Set(), seenCodexHomes = new Set();
  codexList.forEach((a, i) => {
    const prefix = useCodexList ? `codex.${i}` : "codex";
    const name = useCodexList ? (a?.label || `Codex ${i + 1}`) : "Codex";
    const required = useCodexList ? ["key", "label", "letter", "launcher"] : ACCOUNT_FIELDS;
    for (const field of required) if (!a?.[field]?.trim()) fail(`${prefix}.${field}`, `${name}: ${field} is required`);
    if (a?.key && !/^[A-Za-z0-9_-]+$/.test(a.key)) fail(`${prefix}.key`, `${name}: the key takes letters, digits and dashes`);
    else if (a?.key && (seen.has(a.key) || codexKeys.has(a.key))) fail(`${prefix}.key`, `${name}: key "${a.key}" is taken`);
    if (a?.letter && [...a.letter].length > 2) fail(`${prefix}.letter`, `${name}: the letter is one or two characters`);
    for (const field of ["bg", "fg"]) {
      if (a?.[field] && !isHex(a[field])) fail(`${prefix}.${field}`, `${name}: ${field} is a hex color like #1e2030`);
    }
    const hasHome = a?.home != null && String(a.home).trim() !== "";
    const normHome = hasHome ? normalizeCodexRelHome(a.home) : (extractLauncherCodexHome(a?.launcher) ?? DEFAULT_CODEX_HOME);
    if (hasHome && !normHome) {
      fail(`${prefix}.home`, `${name}: home must be a relative folder under home (no /, .., quotes, backslashes, brackets or glob chars)`);
    } else if (hasHome) {
      const other = extractLauncherCodexHome(a?.launcher) || useCodexList ? launcherHomeConflict(a?.launcher, normHome, userHome) : null;
      if (other) fail(`${prefix}.home`, `${name}: home "${normHome}" does not match CODEX_HOME="${other}" in launcher`);
    } else if (useCodexList && launcherHomeConflict(a?.launcher, null, userHome)) {
      fail(`${prefix}.home`, `${name}: enter the folder its launcher sets as CODEX_HOME`);
    }
    if (normHome && seenCodexHomes.has(normHome)) fail(`${prefix}.home`, `${name}: Codex home "${normHome}" is already used by another account`);
    if (normHome) seenCodexHomes.add(normHome);
    if (a?.key) codexKeys.add(a.key);
  });
  const clis = new Set();
  (c.OTHER_CLIS ?? []).forEach((a, i) => {
    const p = PROVIDERS[a.provider], name = a.label || p?.name || `CLI ${i + 1}`;
    if (!p || p.caps.accounts || p.key === "codex") fail(`otherClis.${i}.provider`, `${name}: provider is a one-login CLI other than Codex`);
    else if (a.key !== p.key) fail(`otherClis.${i}.key`, `${name}: its key is "${p.key}", as its provider`);
    else if (seen.has(a.key) || codexKeys.has(a.key) || clis.has(a.key)) fail(`otherClis.${i}.key`, `${name}: key "${a.key}" is taken`);
    for (const field of ACCOUNT_FIELDS) if (!a[field]?.trim?.()) fail(`otherClis.${i}.${field}`, `${name}: ${field} is required`);
    clis.add(a.key);
  });
  if (!contexts.length) fail("contexts", "Add at least one context");
  const contextKeys = new Set();
  contexts.forEach((ctx, i) => {
    const name = ctx.label || `Context ${i + 1}`;
    if (!ctx.label?.trim()) fail(`contexts.${i}.label`, `Context ${i + 1}: label is required`);
    else if (!ctx.key) fail(`contexts.${i}.label`, `${name}: the label needs a letter or digit`);
    else if (contextKeys.has(ctx.key)) fail(`contexts.${i}.label`, `${name}: key "${ctx.key}" is taken`);
    contextKeys.add(ctx.key);
    if (!seen.has(ctx.account)) fail(`contexts.${i}.account`, `${name}: pick one of the accounts`);
    if (ctx.codexAccount != null && ctx.codexAccount !== "" && !codexKeys.has(ctx.codexAccount)) {
      fail(`contexts.${i}.codexAccount`, `${name}: pick one of the Codex accounts`);
    }
  });
  if (contexts[0]?.orgs?.length) fail("contexts.0.orgs", "The first context is the default and claims no orgs");
  const fallback = c.FALLBACK ?? [];
  for (const k of fallback) if (!seen.has(k)) fail("fallback", `Fallback: "${k}" is not an account key`);
  if (new Set(fallback).size !== fallback.length) fail("fallback", "Fallback: each account once");
  const root = c.REPOS_ROOT ?? "";
  if (!root.trim()) fail("reposRoot", "Repos root is required");
  else if (root.startsWith("/") || root.startsWith("~")) fail("reposRoot", "Repos root is relative to home, like code");
  const backups = c.BACKUPS_ROOT ?? "relevo-backups";
  if (!backups.trim()) fail("backupsRoot", "Backups folder is required");
  else if (backups.startsWith("/") || backups.startsWith("~")) fail("backupsRoot", "Backups folder is relative to home, like relevo-backups");
  const skills = c.SKILLS ?? {};
  // A conflicts skill is optional: without one, the built-in prompt runs.
  const keys = Object.keys(skills).filter((k) => k !== "conflicts");
  if (keys.sort().join() !== [...SKILL_KEYS].sort().join()) fail("skills", "Skills: review, fix and comments");
  for (const k of SKILL_KEYS) if (k in skills && !skills[k]?.trim()) fail(`skills.${k}`, `Skills: ${k} is required`);
  for (const o of c.REVIEW_OWNERS ?? []) if (!OWNER.test(o)) fail("reviewOwners", `Reviews: "${o}" is not a GitHub user or org`);
  if (c.QUOTA_POLLING != null && !QUOTA_POLLING_MODES.includes(c.QUOTA_POLLING)) {
    fail("quotaPolling", `Quota polling: choose ${QUOTA_POLLING_MODES.join(" or ")}`);
  }
  const rulesErr = validateReviewRulesSource(c.REVIEW_RULES_SOURCE);
  if (rulesErr) fail("reviewRulesSource", `Review rules source: ${rulesErr}`);
  if (c.FIX_AGENT_LABELS != null && (!Array.isArray(c.FIX_AGENT_LABELS) || c.FIX_AGENT_LABELS.some((s) => typeof s !== "string" || !s.trim()))) {
    fail("fixAgentLabels", "Fix agent labels: a list of non-empty label names");
  }
  if (c.QUOTA_STRATEGY != null && !QUOTA_STRATEGIES.includes(c.QUOTA_STRATEGY)) {
    fail("quotaStrategy", `Quota routing: choose ${QUOTA_STRATEGIES.join(" or ")}`);
  }
  if (c.ALERTS_VIA != null && !ALERTS_VIAS.includes(c.ALERTS_VIA)) {
    fail("alertsVia", `Alerts: choose ${ALERTS_VIAS.join(" or ")}`);
  }
  if (c.HANDOFF_ACCOUNT_DIALOG != null && !HANDOFF_ACCOUNT_DIALOG_MODES.includes(c.HANDOFF_ACCOUNT_DIALOG)) {
    fail("handoffAccountDialog", `Account prompt: choose ${HANDOFF_ACCOUNT_DIALOG_MODES.join(" or ")}`);
  }
  if (new Set(c.REPLIES ?? []).size !== (c.REPLIES ?? []).length) fail("replies", "Replies: each one once");
  const runnable = (c.OTHER_CLIS ?? []).filter((a) => PROVIDERS[a.provider]?.caps.runs);
  errors.push(...checkDeepReview(c.DEEP_REVIEW ?? DEFAULT_DEEP_REVIEW, [...accounts, ...codexList.filter((a) => a?.key).map((a) => ({ ...a, provider: "codex" })), ...runnable]));
  return errors;
}
