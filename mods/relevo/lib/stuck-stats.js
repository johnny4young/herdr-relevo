// Classifies stuck run tasks and formats combined prompt-cache + stuck stats. Pure, so Node tests feed fixtures.
import { WORKTREES } from "./run-folder.js";
import { compact } from "./usage.js";

export const STUCK_CAUSES = ["plan-limit", "reviewer-rejected", "timeout", "test-fail", "git-or-ci", "delivery-lost", "other"];

const STUCK_STATES = new Set(["blocked", "failed"]);
const REJECTED = new Set(["changes_requested", "blocked"]);
const MIN_CACHE_PROJECT_TOKENS = 10_000;

const pct = (ratio) => (ratio == null ? "n/a" : `${Math.round(ratio * 100)}%`);

const reviewerRejections = (task) =>
  (task.attempts ?? []).filter((a) => a.role === "reviewer" && REJECTED.has(a.report?.status));

const taskTimestamp = (task) => {
  const candidates = [
    task.attempts?.at(-1)?.at,
    task.attempts?.at(-1)?.finishedAt,
    task.attempts?.at(-1)?.startedAt,
    task.updatedAt,
    task.createdAt,
  ];
  for (const raw of candidates) {
    const ms = Date.parse(raw ?? "");
    if (Number.isFinite(ms)) return ms;
  }
  return null;
};

/** Classifies why a task got stuck using its runtime fields, attempts and error text. */
export function classifyStuck(task) {
  if (!task || typeof task !== "object") return "other";
  if (task.stoppedBy === "limit") return "plan-limit";
  const latest = task.attempts?.at(-1);
  const text = [task.error, latest?.error, latest?.report?.summary].filter(Boolean).join("\n");
  if (["uncertain", "lost"].includes(latest?.delivery) || /\b(?:delivery|unreachable|disconnected|socket|econnrefused)\b/i.test(text)) {
    return "delivery-lost";
  }
  if (/\b(?:timed?\s*out|timeout|exceeded\s+\d+\s*m(?:in)?|deadline\s+exceeded)\b/i.test(text)) {
    return "timeout";
  }
  if (reviewerRejections(task).length > 0) return "reviewer-rejected";
  if (/\b(?:tests?|vitest|jest|pytest|xctest|go\s+test|assert(?:ion)?|spec)\b[^\n]*\b(?:fail|error)|\bfail(?:ed|ing)?\b[^\n]*\b(?:tests?|suite|checks?)\b/i.test(text)) {
    return "test-fail";
  }
  if (/\b(?:git|merge|rebase|conflict|push|worktree|github|workflow|check[- ]?run|ci)\b/i.test(text)) {
    return "git-or-ci";
  }
  return "other";
}

// A run and a review work in `~/.herdr/worktrees/<repo>/<name>`; anything else is the repository's own folder.
const repoOf = (task) => {
  const folder = String(task.worktree?.base ?? task.reviewSource ?? task.root ?? "").replace(/\/+$/, "");
  const mark = `/${WORKTREES.join("/")}/`, at = folder.indexOf(mark);
  return (at < 0 ? folder.split("/").pop() : folder.slice(at + mark.length).split("/")[0]) || "unknown";
};

const normFindingKey = (f) => {
  const where = f?.where ? String(f.where).split("/").pop() : "";
  const issue = String(f?.issue ?? "").trim().replace(/\s+/g, " ").slice(0, 80);
  if (!issue) return null;
  return where ? `${where}: ${issue}` : issue;
};

/** Aggregates stuck causes, reviewer rejections, per-repo rates and recurring findings over `days`. */
export function summarizeStuck(state, { days = 30, now = new Date() } = {}) {
  const tasks = Array.isArray(state?.tasks) ? state.tasks : [];
  const cutoff = days != null ? now.getTime() - days * 86_400_000 : -Infinity;

  const causes = new Map();
  const repos = new Map();
  const findings = new Map();
  let totalTasks = 0;
  let stuckCount = 0;
  let retriedCount = 0;

  for (const task of tasks) {
    const ts = taskTimestamp(task);
    if (ts != null && ts < cutoff) continue;
    totalTasks += 1;
    const repo = repoOf(task);
    const repoRow = repos.get(repo) ?? { repo, total: 0, stuck: 0, rejected: 0 };
    repoRow.total += 1;

    const rej = reviewerRejections(task);
    if (rej.length > 0) {
      retriedCount += 1;
      repoRow.rejected += 1;
    }
    if (STUCK_STATES.has(task.state)) {
      stuckCount += 1;
      repoRow.stuck += 1;
      const cause = classifyStuck(task);
      causes.set(cause, (causes.get(cause) ?? 0) + 1);
    }
    repos.set(repo, repoRow);

    for (const attempt of rej) {
      for (const f of attempt.report?.findings ?? []) {
        const key = normFindingKey(f);
        if (!key) continue;
        findings.set(key, (findings.get(key) ?? 0) + 1);
      }
    }
  }

  return {
    totalTasks,
    stuckCount,
    retriedCount,
    byCause: [...causes.entries()].map(([cause, count]) => ({ cause, count })).sort((a, b) => b.count - a.count || a.cause.localeCompare(b.cause)),
    byRepo: [...repos.values()].filter((r) => r.stuck > 0 || r.rejected > 0).sort((a, b) => b.stuck - a.stuck || b.rejected - a.rejected || a.repo.localeCompare(b.repo)),
    topFindings: [...findings.entries()].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)).slice(0, 10),
  };
}

/** Plain-text summary for `relevo.mjs stats`. */
export function formatStats({ usage, stuck, days, account = null }) {
  const lines = [];
  const scope = `${days}d${account ? `, ${account}` : ""}`;
  lines.push(`Relevo stats (${scope})`);
  lines.push("");

  lines.push("Prompt cache");
  if (!usage || (usage.total.input + usage.total.write + usage.total.read + usage.total.output) === 0) {
    lines.push("  (no usage data in range)");
  } else {
    const t = usage.total;
    lines.push(`  total       ${pct(t.cacheHit)} hit  (${compact(t.read)} read / ${compact(t.write)} write / ${compact(t.input)} uncached / ${compact(t.output)} out)`);
    if (usage.paused.count > 0) {
      lines.push(`  paused      ${usage.paused.count}x re-cached after >1h idle (${compact(usage.paused.write)} write)`);
    }
    if (usage.surfaces.length > 0) {
      lines.push("  by harness:");
      for (const s of usage.surfaces) {
        lines.push(`    ${s.label.padEnd(13)} ${pct(s.cacheHit).padStart(4)} hit  ${compact(s.write).padStart(6)} write  ${compact(s.output).padStart(6)} out`);
      }
    }
    const eligible = usage.projects.filter((p) => p.cacheHit != null && (p.input + p.write + p.read) >= MIN_CACHE_PROJECT_TOKENS);
    const lowest = (eligible.length ? eligible : usage.projects.filter((p) => p.cacheHit != null))
      .slice()
      .sort((a, b) => a.cacheHit - b.cacheHit || b.write - a.write)
      .slice(0, 5);
    if (lowest.length > 0) {
      lines.push("  lowest cache hit by project:");
      for (const p of lowest) {
        lines.push(`    ${p.key.slice(0, 22).padEnd(23)} ${pct(p.cacheHit).padStart(4)} hit  (${compact(p.write)} write / ${compact(p.read)} read)`);
      }
    }
  }

  lines.push("");
  lines.push("Stuck & reviewer rejections");
  if (!stuck || stuck.totalTasks === 0) {
    lines.push("  (no run tasks in range)");
  } else {
    lines.push(`  tasks       ${stuck.stuckCount} stuck / ${stuck.retriedCount} rejected / ${stuck.totalTasks} total`);
    if (stuck.byCause.length > 0) {
      lines.push("  by cause:");
      for (const c of stuck.byCause) lines.push(`    ${c.cause.padEnd(19)} ${c.count}`);
    }
    if (stuck.byRepo.length > 0) {
      lines.push("  by repo:");
      for (const r of stuck.byRepo.slice(0, 8)) {
        lines.push(`    ${r.repo.slice(0, 22).padEnd(23)} ${r.stuck} stuck, ${r.rejected} rejected (${r.total} total)`);
      }
    }
    if (stuck.topFindings.length > 0) {
      lines.push("  repeated findings:");
      for (const f of stuck.topFindings.slice(0, 5)) lines.push(`    ${String(f.count).padStart(2)}x  ${f.label}`);
    }
  }
  return lines.join("\n");
}
