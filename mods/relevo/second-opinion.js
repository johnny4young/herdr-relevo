// A second opinion: another model reviews an open agent's uncommitted work. Relevo opens the reviewer beside it, and
// the coordinator runs the repository's tests, sends the reviewer the diff and brings its verdict to Runs.
import { appHome, notify, setShared, terminals } from "herdr";
import { accountOf, runnableAccounts, full, launchArgv, loadClaudeQuotas, providerFor } from "./accounts.js";
import { RUN_LAUNCH, openAgent, repoChecks } from "./run-launch.js";
import { newGoal } from "./lib/goals.js";
import { writeGoal } from "./goals-store.js";
import { runtimeCommand } from "./runtime-cli.js";
import { runAgentArgs } from "./workflow-runs.js";
import { noteUse } from "./run-usage.js";


// Who reviews: another provider than the writer's when it has quota, else another account that does.
export function opinionAccount(writer, quotas) {
  const keys = runnableAccounts().map((account) => account.key), mine = providerFor(writer);
  // A provider whose quota Relevo reads goes before one it can't, within each group.
  const known = (list) => [...list.filter((key) => providerFor(key).caps.quota), ...list.filter((key) => !providerFor(key).caps.quota)];
  const order = [...known(keys.filter((key) => providerFor(key) !== mine)), ...known(keys.filter((key) => providerFor(key) === mine))];
  return order.find((key) => key !== writer && !full(quotas?.[key])) ?? null;
}

// `agent` is the one whose work is reviewed; `cwd` its folder. Returns the task id, or throws with what went wrong.
export async function askSecondOpinion(agent, cwd, cx) {
  noteUse("opinion");
  const writer = terminals().find((k) => k.address === agent.address)?.labels?.["agent.account"] ?? null;
  const reviewer = opinionAccount(writer, await loadClaudeQuotas().catch(() => ({})));
  if (!reviewer) throw Error("Every other account is out of quota");
  const repo = cwd.replace(/\/+$/, "").split("/").pop(), tab = `${repo} · second opinion`, label = accountOf(reviewer).label;
  const goal = { ...newGoal(`goal-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, `Second opinion · ${repo}`),
    criteria: `Review the uncommitted work of ${agent.name ?? agent.address} in ${repo}: is it correct, complete and safe to keep?` };
  await writeGoal(goal, 0);
  const launch = (words, trust = null) => setShared(RUN_LAUNCH, { goalId: goal.id, words, trust, at });
  const at = Date.now();
  launch(`Opening ${label} to review ${repo}…`);
  try {
    const checks = await repoChecks(cwd);
    // Not an agent yet: it may be asking to trust the folder, which the person answers from Runs.
    const guard = await runtimeCommand({ action: "ensure-guard" }).then((r) => JSON.parse(r.stdout || "{}").result?.guardBin).catch(() => null);
    const found = await openAgent({ name: repo, folder: cwd, tab, label, cx, argv: launchArgv(reviewer, null, runAgentArgs(reviewer, "reviewer", appHome()), { guardBin: guard ?? `${appHome()}/relevo-workflow/guard/bin` }),
      ask: (trust) => launch(trust ? `${label} asks whether to trust ${repo} before it reviews.` : `Opening ${label} to review ${repo}…`, trust) });
    const result = await runtimeCommand({ action: "create", start: true, task: { goalId: goal.id, title: goal.title, criteria: goal.criteria, root: cwd,
      executor: { address: agent.address, label: writer ? accountOf(writer).label : agent.name ?? agent.address }, reviewer: { address: found.address, label },
      checks, maxRounds: 2, maxMinutes: 20, reviewOnly: true } });
    const response = JSON.parse(result.stdout || "{}");
    if (result.code !== 0 || response.error) throw Error(response.error || result.stderr || "Could not start the review");
    return response.result?.taskId ?? null;
  } finally {
    setShared(RUN_LAUNCH, null);
  }
}

export function secondOpinionNotice(error) {
  notify({ title: "Second opinion not started", body: String(error?.message ?? error), level: "error" });
}
