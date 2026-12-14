// Per-repo Run lifecycle hooks from user-trusted config.REPO_RUNS (never from cloned repos). Pure.

export const DEFAULT_BRANCH_PATTERN = "run/{slug}";
// Any non-default scoped branch name produced from a configured pattern (must contain a "/" prefix).
export const SAFE_RUN_BRANCH = /^[a-z0-9][a-z0-9._-]{0,30}\/[a-z0-9][a-z0-9._/-]{0,80}$/;
const RESERVED = new Set(["main", "master", "develop", "dev", "head", "refs", "heads", "tags", "remotes", "origin"]);

function validBranch(name) {
  if (typeof name !== "string" || !SAFE_RUN_BRANCH.test(name)) return false;
  if (name.includes("..") || name.includes("//") || name.includes("@{") || name.endsWith("/") || name.endsWith(".")) return false;
  const parts = name.split("/");
  if (RESERVED.has(parts[0].toLowerCase())) return false;
  return parts.every((seg) => seg && !seg.startsWith(".") && !seg.endsWith(".lock"));
}

// Commands run outside the sandbox, so only a key naming one repository (absolute path or owner/repo) may set them.
const isScopedKey = (k) => typeof k === "string" && (k.startsWith("/") || /^[\w.-]+\/[\w.-]+$/.test(k));
const isEntry = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));
const hasCommand = (v) => ["setupCommand", "acceptCommand"].some((f) => typeof v[f] === "string" && v[f].trim());

// Resolves user config.REPO_RUNS for a repository root (exact path > owner/repo slug > repo folder name > "*");
// setupCommand and acceptCommand come only from the path and slug keys.
export function repoRunConfig(repoRoot, repoRuns = null, { slug = null } = {}) {
  if (!isEntry(repoRuns)) return {};
  const cleanRoot = String(repoRoot ?? "").replace(/\/+$/, "");
  const name = cleanRoot.split("/").pop() || "";
  const pick = (k) => (k && isEntry(repoRuns[k]) ? repoRuns[k] : null);
  const scoped = (k) => (isScopedKey(k) ? pick(k) : null);
  const merged = {
    ...(pick("*") ?? {}),
    ...(pick(name) ?? {}),
    ...(pick(slug) ?? {}),
    ...(pick(cleanRoot) ?? {}),
  };
  const commands = { ...(scoped(slug) ?? {}), ...(scoped(cleanRoot) ?? {}) };
  return {
    ...(typeof merged.branchPattern === "string" && merged.branchPattern.trim() ? { branchPattern: merged.branchPattern.trim() } : {}),
    ...(typeof commands.setupCommand === "string" && commands.setupCommand.trim() ? { setupCommand: commands.setupCommand.trim() } : {}),
    ...(typeof commands.acceptCommand === "string" && commands.acceptCommand.trim() ? { acceptCommand: commands.acceptCommand.trim() } : {}),
  };
}

// REPO_RUNS keys whose commands repoRunConfig ignores, for the Health panel.
export function unscopedCommandKeys(repoRuns = null) {
  if (!isEntry(repoRuns)) return [];
  return Object.entries(repoRuns).filter(([k, v]) => !isScopedKey(k) && isEntry(v) && hasCommand(v)).map(([k]) => k);
}

// Formats a run branch from a user pattern (default "run/{slug}"); invalid patterns fall back safely to run/<slug>.
export function formatRunBranch(pattern, slug) {
  const safeSlug = String(slug ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "run";
  const tpl = typeof pattern === "string" && pattern.trim() ? pattern.trim() : DEFAULT_BRANCH_PATTERN;
  const candidate = tpl.includes("{slug}") ? tpl.replaceAll("{slug}", safeSlug) : `${tpl.replace(/\/+$/, "")}/${safeSlug}`;
  return validBranch(candidate) ? candidate : `run/${safeSlug}`;
}

export const isSafeRunBranch = (branch) => validBranch(branch);
