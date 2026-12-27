// Pure health summary for the Settings Diagnostics panel.
import { unscopedCommandKeys } from "./repo-runs.js";

// --check prints one line per account; name the first one that is not installed.
const hookProblem = (hook) => {
  const lines = `${hook.stdout ?? ""}\n${hook.stderr ?? ""}`.split("\n").map((l) => l.trim()).filter(Boolean);
  return (lines.find((l) => !/: (installed|no such folder, skipped)$/.test(l)) ?? lines[0] ?? "missing or outdated").slice(0, 80);
};

// Says only what was tried: Codex checks some arguments when its screen opens (codex-health.js).
function codexRow({ version, role, problem, notice }) {
  const who = role === "reviewer" ? "a reviewer" : "a writer";
  const [status, detail] = !version ? ["warn", "codex did not say its version"]
    : problem ? ["bad", `codex ${version} refuses how ${who} starts: ${problem}`]
      : problem === "" ? ["warn", `codex ${version} did not answer for ${who}`]
        : notice ? ["warn", `codex ${version}: ${notice}`]
          : ["ok", `codex ${version} takes Relevo's options`];
  return { id: "codex", label: "Codex CLI", status, detail: detail.slice(0, 200) };
}

function claudeInstructionDetail(a) {
  const mdOk = a.claudeMd === "imported" || a.claudeMd === "linked";
  const rulesOk = a.rules === "linked";
  if (a.ok) {
    if (a.claudeMd && a.rules) return "shares ~/.claude/CLAUDE.md and rules";
    if (a.claudeMd === "linked") return "links ~/.claude/CLAUDE.md";
    if (a.claudeMd === "imported") return "imports ~/.claude/CLAUDE.md";
    if (a.rules === "linked") return "links ~/.claude/rules";
    return "shares global instructions";
  }
  const mdMiss = a.claudeMd && !mdOk;
  const rulesMiss = a.rules && !rulesOk;
  if (mdMiss && rulesMiss) {
    if (a.rules === "own") return "misses ~/.claude/CLAUDE.md; keeps its own rules/";
    if (a.claudeMd === "unreadable") return "CLAUDE.md unreadable; missing link to ~/.claude/rules";
    if (a.claudeMd === "conflict" || a.claudeMd === "own-symlink") return "keeps its own CLAUDE.md; missing link to ~/.claude/rules";
    return "missing ~/.claude/CLAUDE.md import and rules link";
  }
  if (mdMiss) {
    if (a.claudeMd === "missing") return "missing ~/.claude/CLAUDE.md import";
    if (a.claudeMd === "missing-import") return "CLAUDE.md does not import ~/.claude/CLAUDE.md";
    if (a.claudeMd === "unreadable") return "CLAUDE.md could not be read or is too large";
    return "uses its own CLAUDE.md (not ~/.claude/CLAUDE.md)";
  }
  if (a.rules === "own") return "uses its own rules/ (not ~/.claude/rules)";
  return "missing link to ~/.claude/rules";
}

export function claudeInstructionRow(a) {
  return {
    id: `claude-instructions-${a.key}`,
    label: `${a.label || a.key} instructions`,
    status: a.ok ? "ok" : "warn",
    detail: claudeInstructionDetail(a),
    claudeInstruction: {
      key: a.key,
      label: a.label,
      claudeDir: a.claudeDir,
      displayDir: a.displayDir,
      ok: a.ok,
      canApply: a.canApply,
      changes: a.changes,
      kept: a.kept,
      dismissed: a.dismissed,
    },
  };
}

export function summarizeDiagnostics({ git, ghAuth, hc, hook, state, quotas, accounts = [], quotaMode = null, repoRuns = null, rules = null, codex = null, claudeInstructions = null }) {
  const rows = [];
  const gitVer = /\d+\.\d+\.\d+/.exec(git?.stdout ?? "")?.[0];
  rows.push({
    id: "git",
    label: "Git",
    status: git?.code === 0 ? "ok" : "bad",
    detail: git?.code === 0 ? (gitVer ? `git ${gitVer}` : "available") : "git not found on PATH",
  });
  // gh exits 1 when any stored account is broken, even if the active one works.
  const ghText = `${ghAuth?.stdout ?? ""}\n${ghAuth?.stderr ?? ""}`;
  const ghActive = /Logged in to \S+ account ([^\s(]+)[^\n]*\n\s*- Active account: true/i.exec(ghText)?.[1];
  const ghOk = ghAuth?.code === 0 || Boolean(ghActive);
  const ghUser = ghActive ?? /Logged in to \S+ account ([^\s(]+)/i.exec(ghText)?.[1];
  rows.push({
    id: "gh",
    label: "GitHub CLI",
    status: ghOk ? "ok" : "bad",
    detail: ghOk ? (ghUser ? `signed in as ${ghUser}` : "authenticated") : "not signed in · run gh auth login",
  });
  rows.push({
    id: "hc",
    label: "Herdr CLI (hc)",
    status: hc?.code === 0 ? "ok" : "warn",
    detail: hc?.code === 0 ? "available" : "hc not found on PATH",
  });
  if (hook) {
    rows.push({
      id: "hook",
      label: "Claude hook",
      status: hook.code === 0 ? "ok" : "warn",
      detail: hook.code === 0
        ? "installed"
        : hookProblem(hook),
    });
  }
  if (codex) rows.push(codexRow(codex));
  const tasks = Array.isArray(state?.tasks) ? state.tasks : null;
  const active = tasks ? tasks.filter((t) => !["accepted", "cancelled"].includes(t.state)).length : 0;
  rows.push({
    id: "runs",
    label: "Runs runtime",
    status: tasks ? "ok" : "warn",
    detail: tasks
      ? `${state.engine?.enabled === false ? "paused" : "ready"} · ${active} open / ${tasks.length} total`
      : "no state yet",
  });
  const total = accounts.length;
  const live = accounts.filter((a) => Boolean(quotas?.[a.key])).length;
  const modeNote = quotaMode ? ` · ${quotaMode}` : "";
  const quotaStatus = !total ? "warn" : live === total ? "ok" : live > 0 || quotaMode === "passive" ? "warn" : "bad";
  rows.push({
    id: "quotas",
    label: "Account quotas",
    status: quotaStatus,
    detail: total ? `${live}/${total} accounts reporting${modeNote}` : "no active accounts",
  });
  const unscoped = unscopedCommandKeys(repoRuns);
  if (unscoped.length) {
    rows.push({
      id: "repo-runs",
      label: "REPO_RUNS",
      status: "warn",
      detail: `commands need an "owner/repo" or path key, ignored under ${unscoped.map((k) => JSON.stringify(k)).join(", ")}`.slice(0, 120),
    });
  }
  if (rules) rows.push({ id: "review-rules", label: "Review rules", status: rules.error || rules.problem ? "warn" : "ok", detail: rules.error || ((rules.problem || !rules.rules?.length) && rules.note) || "readable" });
  if (claudeInstructions?.hasGlobal && Array.isArray(claudeInstructions.accounts)) {
    for (const acct of claudeInstructions.accounts) rows.push(claudeInstructionRow(acct));
  }
  return rows;
}
