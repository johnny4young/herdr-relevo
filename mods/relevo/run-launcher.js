// A run started from the Inbox, with no window to fill in: its own worktree, its writer and reviewer, then the task.
// Each step is shared as it goes, so Runs shows the start as steps and asks there when an agent waits on a question.
import { appHome } from "herdr";
import { setSharedIfChanged } from "./shared-state.js";
import { accountOf, launchArgv, loadClaudeQuotas } from "./accounts.js";
import { resolveRunContext } from "./context.js";
import { RUN_LAUNCH, launchSteps, openAgent, repoChecks, runTab } from "./run-launch.js";
import { refuseBlockedRun, runAccountsFor, runAgentArgs } from "./workflow-runs.js";
import { runtimeCommand } from "./runtime-cli.js";

export const RUN_START = "relevo.runs.start";

// The opening of a run's late reviewer as Runs shows it, a trust question included: its process keeps it in the task.
export function reviewerLaunch(task) {
  const { ask, root, at } = task.reviewerOpening, key = task.reviewLater.account, label = task.reviewLater.label;
  return {
    goalId: task.goalId, at, words: ask ? `${label} asks whether to trust the run's worktree.` : `Opening ${label} to review…`,
    trust: ask ? { address: ask, reviewer: { key, args: runAgentArgs(key, "reviewer", appHome(), root), root } } : null,
    steps: launchSteps([["Writer", task.executor?.label ?? ""], ["Tests", "passed or noted"], ["Reviewer", label]], 2, Boolean(ask)),
  };
}

async function command(payload, opts = undefined) {
  const r = await runtimeCommand(payload, opts);
  const out = JSON.parse(r.stdout || "{}");
  if (r.code !== 0 || out.error) throw Object.assign(Error(out.error || r.stderr || "The runs coordinator did not answer"), { saved: Boolean(out.saved) });
  return out.result;
}

// `fields`: { goalId, title, root, criteria, maxRounds?, maxMinutes?, checks? }; `pr`: { url, headRef } for a fix.
// `adopted`: optional { path, base } from adopt-worktree to run in an existing external worktree without creating or deleting it.
export async function launchRun(fields, pr, cx, adopted = null) {
  const [quotas, { remote }] = await Promise.all([
    loadClaudeQuotas().catch(() => ({})),
    resolveRunContext(fields.root).catch(() => ({ remote: null })),
  ]);
  const accounts = runAccountsFor(fields.root, quotas, { remote }), at = Date.now();
  refuseBlockedRun(accounts, quotas);
  const name = fields.root.split("/").pop(), writer = accountOf(accounts.executor).label, reviewer = accountOf(accounts.reviewer).label;
  let labels = [["Worktree", adopted?.branch ? `${adopted.branch} (adopted)` : name], ["Writer", writer], ["Reviewer", reviewer], ["Tests", "reading"]];
  const say = (step, words, trust = null) => setSharedIfChanged(RUN_LAUNCH, { goalId: fields.goalId, words, trust, at, steps: launchSteps(labels, step, Boolean(trust)) });
  try {
    say(0, adopted ? `Adopting ${adopted.branch ?? name} for ${fields.title}…` : `Creating the worktree for ${fields.title}…`);
    const tree = adopted
      ? await command({ action: "adopt-worktree", path: adopted.path, base: adopted.base ?? fields.root })
      : await command({ action: "prepare-worktree", root: fields.root, title: fields.title, ...(pr ? { pr: { headRef: pr.headRef } } : {}) }, { timeout: 210000 });
    const checks = fields.checks ?? await repoChecks(tree.path);
    // The reviewer opens once the writing is done (openPendingReviewers), so a run starts with one tab.
    labels = [["Worktree", tree.adopted ? `${tree.branch} (adopted)` : tree.branch], ["Writer", writer], ["Tests", checks.length ? checks.map((c) => c.join(" ")).join("; ") : "none declared"], ["Reviewer", `${reviewer} · opens to review`]];
    say(1, `Opening ${writer}…`);
    const executor = await openAgent({ name, folder: tree.path, tab: runTab("executor", tree.branch), label: writer, cx, fresh: Boolean(adopted),
      argv: launchArgv(accounts.executor, null, runAgentArgs(accounts.executor, "executor", appHome()), { guardBin: tree.guardBin ?? `${appHome()}/relevo-workflow/guard/bin` }),
      ask: (trust) => say(1, trust ? `${writer} asks whether to trust the run's worktree.` : `Opening ${writer}…`, trust) });
    say(2, "Starting the run…");
    await command({ action: "create", start: true, task: { goalId: fields.goalId, title: fields.title, criteria: fields.criteria, root: tree.path,
      checks, maxRounds: fields.maxRounds ?? 2, maxMinutes: fields.maxMinutes ?? 20,
      executor: { address: executor.address, label: writer }, reviewLater: { account: accounts.reviewer, label: reviewer },
      worktree: { branch: tree.branch, base: tree.base, baseCommit: tree.baseCommit, baseBranch: tree.baseBranch,
        ...(tree.adopted ? { adopted: true } : {}),
        ...(tree.prHead ? { prHead: tree.prHead, prUrl: pr?.url } : {}) } } });
  } finally {
    setSharedIfChanged(RUN_LAUNCH, null);
  }
}
