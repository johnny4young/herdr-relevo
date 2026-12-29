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

// gh exits 1 when any stored account is broken, even if the active one works.
export function ghLogin(auth) {
  const text = `${auth?.stdout ?? ""}\n${auth?.stderr ?? ""}`;
  const active = /Logged in to \S+ account ([^\s(]+)[^\n]*\n\s*- Active account: true/i.exec(text)?.[1];
  return { ok: auth?.code === 0 || Boolean(active), user: active ?? /Logged in to \S+ account ([^\s(]+)/i.exec(text)?.[1] };
}

export function summarizeDiagnostics({ git, ghAuth, hc, hook, state, quotas, accounts = [], quotaMode = null, statusline = null, repoRuns = null, rules = null, codex = null }) {
  const rows = [];
  const gitVer = /\d+\.\d+\.\d+/.exec(git?.stdout ?? "")?.[0];
  rows.push({
    id: "git",
    label: "Git",
    status: git?.code === 0 ? "ok" : "bad",
    detail: git?.code === 0 ? (gitVer ? `git ${gitVer}` : "available") : "git not found on PATH",
  });
  const { ok: ghOk, user: ghUser } = ghLogin(ghAuth);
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
  const statuslineWarn = quotaMode === "passive" && statusline && !statusline.ready;
  const statuslineNote = statuslineWarn
    ? (statusline.missing?.length ? " · statusline not set up" : " · waiting for statusline snapshot")
    : "";
  let quotaStatus = !total ? "warn" : live === total ? "ok" : live > 0 || quotaMode === "passive" ? "warn" : "bad";
  if (statuslineWarn && quotaStatus === "ok") quotaStatus = "warn";
  rows.push({
    id: "quotas",
    label: "Account quotas",
    status: quotaStatus,
    detail: total ? `${live}/${total} accounts reporting${modeNote}${statuslineNote}` : "no active accounts",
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
  return rows;
}
