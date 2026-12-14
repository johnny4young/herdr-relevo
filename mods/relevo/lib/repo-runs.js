// Per-repo Run lifecycle hooks from user-trusted config.REPO_RUNS (never from cloned repos). Pure.

export const DEFAULT_BRANCH_PATTERN = "run/{slug}";
// Any non-default scoped branch name produced from a configured pattern (must contain a "/" prefix).
export const SAFE_RUN_BRANCH = /^[a-z0-9][a-z0-9._-]{0,30}\/[a-z0-9][a-z0-9._/-]{0,80}$/;
const RESERVED = new Set(["main", "master", "develop", "dev", "head", "refs", "heads", "tags", "remotes", "origin"]);
const SLUG_OWNER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const SLUG_REPO = /^[A-Za-z0-9._-]{1,100}$/;
const COMMAND_FIELDS = ["setupCommand", "acceptCommand"];

function validBranch(name) {
  if (typeof name !== "string" || !SAFE_RUN_BRANCH.test(name)) return false;
  if (name.includes("..") || name.includes("//") || name.includes("@{") || name.endsWith("/") || name.endsWith(".")) return false;
  const parts = name.split("/");
  if (RESERVED.has(parts[0].toLowerCase())) return false;
  return parts.every((seg) => seg && !seg.startsWith(".") && !seg.endsWith(".lock"));
}

const isEntry = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));
const hasOwn = (obj, k) => Boolean(k) && Object.prototype.hasOwnProperty.call(obj, k);

// Canonicalizes an unambiguous absolute path (rejects bare "/", "..", ".", "//", and NUL).
function normalizeAbsPath(p) {
  if (typeof p !== "string" || !p.startsWith("/") || p.includes("\0")) return null;
  const trimmed = p.replace(/\/+$/, "");
  if (!trimmed) return null;
  const segs = trimmed.slice(1).split("/");
  if (segs.some((s) => !s || s === "." || s === "..")) return null;
  return trimmed;
}

// Canonicalizes an unambiguous "owner/repo" slug (case-insensitive, two safe segments).
function normalizeSlug(s) {
  if (typeof s !== "string" || s.includes("\0")) return null;
  const parts = s.split("/");
  if (parts.length !== 2) return null;
  const [owner, repo] = parts;
  if (!SLUG_OWNER.test(owner) || !SLUG_REPO.test(repo)) return null;
  if (owner.includes("..") || repo === "." || repo === ".." || repo.includes("..")) return null;
  return `${owner}/${repo}`.toLowerCase();
}

export const isScopedRepoKey = (key) => normalizeAbsPath(key) !== null || normalizeSlug(key) !== null;

function ignoredCommandWarning(key, entry) {
  if (!isEntry(entry)) return null;
  const fields = COMMAND_FIELDS.filter((f) => typeof entry[f] === "string" && entry[f].trim());
  if (!fields.length) return null;
  return `REPO_RUNS[${JSON.stringify(key)}] ignored ${fields.join(" and ")}: commands require an "owner/repo" slug or absolute path`;
}

function pickNormalized(repoRuns, normalize, target, exactKey = null) {
  if (!target) return null;
  let merged = null;
  let exact = null;
  for (const [k, v] of Object.entries(repoRuns)) {
    if (!isEntry(v) || normalize(k) !== target) continue;
    if (exactKey && k === exactKey) exact = v;
    else merged = { ...(merged ?? {}), ...v };
  }
  if (exact) merged = { ...(merged ?? {}), ...exact };
  return merged;
}

// Lists warnings for any REPO_RUNS entry that declares commands under an unscoped key ("*", folder name, or malformed key).
export function repoRunWarnings(repoRuns = null) {
  if (!isEntry(repoRuns)) return [];
  const warnings = [];
  for (const [key, entry] of Object.entries(repoRuns)) {
    if (isScopedRepoKey(key)) continue;
    const warning = ignoredCommandWarning(key, entry);
    if (warning) warnings.push(warning);
  }
  return warnings;
}

// Resolves user config.REPO_RUNS for a repository root.
// branchPattern merges exact path > owner/repo slug > repo folder name > "*".
// setupCommand and acceptCommand only resolve from unambiguous keys: exact path > owner/repo slug.
export function repoRunConfig(repoRoot, repoRuns = null, { slug = null } = {}) {
  if (!isEntry(repoRuns)) return {};
  const cleanRoot = String(repoRoot ?? "").replace(/\/+$/, "");
  const absRoot = normalizeAbsPath(cleanRoot);
  const cleanSlug = typeof slug === "string" ? slug.trim() : null;
  const normSlug = normalizeSlug(cleanSlug);
  const name = cleanRoot.split("/").pop() || "";
  const pickExact = (k) => (hasOwn(repoRuns, k) && isEntry(repoRuns[k]) ? repoRuns[k] : null);

  const starEntry = pickExact("*");
  const nameEntry = name && name !== "*" ? pickExact(name) : null;
  const slugEntry = pickNormalized(repoRuns, normalizeSlug, normSlug, cleanSlug);
  const pathEntry = pickNormalized(repoRuns, normalizeAbsPath, absRoot, absRoot);

  const branchMerged = {
    ...(starEntry ?? {}),
    ...(nameEntry ?? {}),
    ...(slugEntry ?? {}),
    ...(pathEntry ?? {}),
  };
  const commandMerged = {
    ...(slugEntry ?? {}),
    ...(pathEntry ?? {}),
  };

  const warnings = [];
  const checked = new Set();
  const rawRoot = cleanRoot || (String(repoRoot ?? "").startsWith("/") ? "/" : null);
  for (const key of ["*", name, !absRoot ? rawRoot : null, !normSlug ? cleanSlug : null]) {
    if (!key || checked.has(key) || isScopedRepoKey(key)) continue;
    checked.add(key);
    const warning = ignoredCommandWarning(key, pickExact(key));
    if (warning) warnings.push(warning);
  }

  return {
    ...(typeof branchMerged.branchPattern === "string" && branchMerged.branchPattern.trim() ? { branchPattern: branchMerged.branchPattern.trim() } : {}),
    ...(typeof commandMerged.setupCommand === "string" && commandMerged.setupCommand.trim() ? { setupCommand: commandMerged.setupCommand.trim() } : {}),
    ...(typeof commandMerged.acceptCommand === "string" && commandMerged.acceptCommand.trim() ? { acceptCommand: commandMerged.acceptCommand.trim() } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

// Formats a run branch from a user pattern (default "run/{slug}"); invalid patterns fall back safely to run/<slug>.
export function formatRunBranch(pattern, slug) {
  const safeSlug = String(slug ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "run";
  const tpl = typeof pattern === "string" && pattern.trim() ? pattern.trim() : DEFAULT_BRANCH_PATTERN;
  const candidate = tpl.includes("{slug}") ? tpl.replaceAll("{slug}", safeSlug) : `${tpl.replace(/\/+$/, "")}/${safeSlug}`;
  return validBranch(candidate) ? candidate : `run/${safeSlug}`;
}

export const isSafeRunBranch = (branch) => validBranch(branch);
