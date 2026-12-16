// Per-repo Run lifecycle hooks from user-trusted config.REPO_RUNS (never from cloned repos). Pure.

export const DEFAULT_BRANCH_PATTERN = "run/{slug}";
// Any non-default scoped branch name produced from a configured pattern (must contain a "/" prefix).
export const SAFE_RUN_BRANCH = /^[a-z0-9][a-z0-9._-]{0,30}\/[a-z0-9][a-z0-9._/-]{0,80}$/;
const RESERVED = new Set(["main", "master", "develop", "dev", "head", "refs", "heads", "tags", "remotes", "origin"]);

function wellFormed(name) {
  if (name.includes("..") || name.includes("@{") || name.endsWith(".")) return false;
  return name.split("/").every((seg) => seg && !seg.startsWith(".") && !seg.endsWith(".lock"));
}

function validBranch(name) {
  return typeof name === "string" && SAFE_RUN_BRANCH.test(name) && wellFormed(name) && !RESERVED.has(name.split("/")[0].toLowerCase());
}

// Commands run outside the sandbox, so only a key naming one repository (absolute path or owner/repo) may set them.
const SLUG_KEY = /^[\w.-]+\/[\w.-]+$/;
const isScopedKey = (k) => typeof k === "string" && (k.startsWith("/") || SLUG_KEY.test(k));
const isEntry = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));
const filled = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
const COMMANDS = ["setupCommand", "acceptCommand"];

export const ignoredCommandNote = (field, key) => `${field} under ${JSON.stringify(key)} skipped: REPO_RUNS commands need an "owner/repo" or path key`;

// Resolves user config.REPO_RUNS for a repository root (exact path > owner/repo slug > repo folder name > "*");
// setupCommand and acceptCommand come only from the path and slug keys, and `ignored` names the key that lost each one.
// Slugs match case-insensitively; `realpath` resolves path keys so a symlinked folder and its git toplevel agree.
export function repoRunConfig(repoRoot, repoRuns = null, { slug = null, realpath = (p) => p } = {}) {
  if (!isEntry(repoRuns)) return {};
  const cleanRoot = String(repoRoot ?? "").replace(/\/+$/, "");
  const name = cleanRoot.split("/").pop() || "";
  const pick = (k) => (k && isEntry(repoRuns[k]) ? repoRuns[k] : null);
  const find = (match) => Object.entries(repoRuns).find(([k, v]) => isEntry(v) && match(k))?.[1] ?? null;
  const wantSlug = typeof slug === "string" && SLUG_KEY.test(slug) ? slug.toLowerCase() : null;
  const root = cleanRoot.startsWith("/") ? realpath(cleanRoot) : null;
  const slugEntry = wantSlug && find((k) => SLUG_KEY.test(k) && k.toLowerCase() === wantSlug);
  const pathEntry = root && find((k) => k.startsWith("/") && realpath(k.replace(/\/+$/, "") || "/") === root);
  const loose = (field) => (filled(pick(name)?.[field]) ? name : filled(pick("*")?.[field]) ? "*" : null);
  const merged = { ...pick("*"), ...pick(name), ...slugEntry, ...pathEntry };
  const commands = { ...slugEntry, ...pathEntry };
  const ignored = Object.fromEntries(COMMANDS.filter((f) => !filled(commands[f]) && loose(f)).map((f) => [f, loose(f)]));
  return {
    ...(filled(merged.branchPattern) ? { branchPattern: filled(merged.branchPattern) } : {}),
    ...Object.fromEntries(COMMANDS.filter((f) => filled(commands[f])).map((f) => [f, filled(commands[f])])),
    ...(Object.keys(ignored).length ? { ignored } : {}),
  };
}

// REPO_RUNS keys whose commands repoRunConfig ignores, for the Health panel.
export function unscopedCommandKeys(repoRuns = null) {
  if (!isEntry(repoRuns)) return [];
  return Object.entries(repoRuns).filter(([k, v]) => !isScopedKey(k) && isEntry(v) && COMMANDS.some((f) => filled(v[f]))).map(([k]) => k);
}

// Formats a run branch from a user pattern (default "run/{slug}"); invalid patterns fall back safely to run/<slug>.
export function formatRunBranch(pattern, slug) {
  const safeSlug = String(slug ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "run";
  const tpl = typeof pattern === "string" && pattern.trim() ? pattern.trim() : DEFAULT_BRANCH_PATTERN;
  const candidate = tpl.includes("{slug}") ? tpl.replaceAll("{slug}", safeSlug) : `${tpl.replace(/\/+$/, "")}/${safeSlug}`;
  return validBranch(candidate) ? candidate : `run/${safeSlug}`;
}

export const isSafeRunBranch = (branch) => validBranch(branch);

// A branch someone named themselves can be any plain name but a default branch or one that reads as a ref.
const ADOPTED_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$/;
const NOT_ADOPTED = /^(?:(?:main|master|develop|dev|head)$|(?:refs|heads|tags|remotes|origin)(?:\/|$))/i;
export const isSafeAdoptedBranch = (branch, baseBranch = "") => typeof branch === "string" && ADOPTED_BRANCH.test(branch) &&
  wellFormed(branch) && !NOT_ADOPTED.test(branch) && branch !== baseBranch;
