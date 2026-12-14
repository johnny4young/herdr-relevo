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

// Resolves user config.REPO_RUNS for a repository root (exact path > owner/repo slug > repo folder name > "*").
export function repoRunConfig(repoRoot, repoRuns = null, { slug = null } = {}) {
  if (!repoRuns || typeof repoRuns !== "object" || Array.isArray(repoRuns)) return {};
  const cleanRoot = String(repoRoot ?? "").replace(/\/+$/, "");
  const name = cleanRoot.split("/").pop() || "";
  const pick = (k) => (k && repoRuns[k] && typeof repoRuns[k] === "object" && !Array.isArray(repoRuns[k]) ? repoRuns[k] : null);
  const merged = {
    ...(pick("*") ?? {}),
    ...(pick(name) ?? {}),
    ...(pick(slug) ?? {}),
    ...(pick(cleanRoot) ?? {}),
  };
  return {
    ...(typeof merged.branchPattern === "string" && merged.branchPattern.trim() ? { branchPattern: merged.branchPattern.trim() } : {}),
    ...(typeof merged.setupCommand === "string" && merged.setupCommand.trim() ? { setupCommand: merged.setupCommand.trim() } : {}),
    ...(typeof merged.acceptCommand === "string" && merged.acceptCommand.trim() ? { acceptCommand: merged.acceptCommand.trim() } : {}),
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

// A branch someone named themselves can be any plain name but a default branch or one that reads as a ref.
const ADOPTED_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$/;
const NOT_ADOPTED = /^(?:(?:main|master|develop|dev|head)$|(?:refs|heads|tags|remotes|origin)(?:\/|$))/i;
export const isSafeAdoptedBranch = (branch, baseBranch = "") => typeof branch === "string" && ADOPTED_BRANCH.test(branch) &&
  wellFormed(branch) && !NOT_ADOPTED.test(branch) && branch !== baseBranch;
