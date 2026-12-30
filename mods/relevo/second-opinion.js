// A second opinion: another model reviews an open agent's uncommitted work in a detached snapshot worktree, so it
// never shares a checkout with the writer. The coordinator runs the repository's tests, sends the diff and brings the
// verdict to Runs.
import { appHome, exec, home, notify, run, terminals } from "herdr";
import { sandbox } from "./lib/trusted-git.js";
import { setSharedIfChanged } from "./shared-state.js";
import { accountOf, runnableAccounts, blockDoubt, full, launchArgv, loadClaudeQuotas, providerFor, resolveAccount, terminalAccountOf } from "./accounts.js";
import { contextOf, resolveRunContext } from "./context.js";
import { RUN_LAUNCH, labelledArgv, openAgent, repoChecks, reviewerLabels } from "./run-launch.js";
import { newSessionId } from "./lib/launch.js";
import { PROVIDERS, providerOfApp } from "./lib/providers.js";
import { newGoal } from "./lib/goals.js";
import { writeGoal } from "./goals-store.js";
import { runtimeCommand } from "./runtime-cli.js";
import { runAgentArgs } from "./workflow-runs.js";
import { checkReviewerSandbox, reviewerRoot } from "./reviewer-sandbox.js";
import { noteUse } from "./run-usage.js";
import { loadConfiguredReviewRules } from "./review-rules.js";

const parseJson = (text) => { try { return JSON.parse(text || "{}"); } catch { return {}; } };
const inSandbox = sandbox(exec);
const trimSlash = (p) => String(p ?? "").replace(/\/+$/, "");

// The repository to review from `cwd`. A folder below its top counts only when it is part of it: in the last commit,
// not ignored, and not in the home folder's repository. Otherwise `cwd` stands, which the snapshot refuses.
async function repoOf(cwd) {
  const git = (args, dir = cwd) => inSandbox(["git", ...args], { cwd: dir }).catch(() => null);
  const probed = await git(["rev-parse", "--show-toplevel", "--show-prefix"]);
  const [root, prefix] = probed?.code === 0 ? probed.stdout.split("\n") : [];
  const sub = trimSlash(prefix);
  if (!root || !sub || root === trimSlash(home())) return { root: cwd, sub: "" };
  const [ignored, committed] = await Promise.all([git(["check-ignore", "-q", "--no-index", "--", sub], root), git(["rev-parse", "-q", "--verify", `HEAD:${sub}`])]);
  return ignored?.code === 1 && committed?.code === 0 ? { root, sub } : { root: cwd, sub: "" };
}

// Who reviews: another provider than the writer's when it has quota, else another account that does, else one whose block
// may be over. When the repo's context names a Codex account, other Codex accounts stay out.
export function opinionAccount(writer, quotas, { root = null, remote = null, app = null } = {}) {
  const ctxCodex = root || remote ? contextOf(root || remote, { remote })?.codexAccount ?? null : null;
  const keys = runnableAccounts()
    .map((account) => account.key)
    .filter((key) => !ctxCodex || providerFor(key) !== PROVIDERS.codex || key === ctxCodex);
  const mine = providerOfApp(app) ?? providerFor(writer);
  // A provider whose quota Relevo reads goes before one it can't, within each group.
  const known = (list) => [...list.filter((key) => providerFor(key).caps.quota), ...list.filter((key) => !providerFor(key).caps.quota)];
  const order = [...known(keys.filter((key) => providerFor(key) !== mine)), ...known(keys.filter((key) => providerFor(key) === mine))];
  const others = order.filter((key) => key !== writer);
  return others.find((key) => !full(quotas?.[key])) ?? others.find((key) => blockDoubt(key, quotas?.[key])) ?? null;
}

// `agent` is the one whose work is reviewed; `cwd` its folder. Returns the task id, or throws with what went wrong.
export async function askSecondOpinion(agent, cwd, cx) {
  noteUse("opinion");
  const term = terminals().find((k) => k.address === agent.address);
  const writer = terminalAccountOf(term);
  const { root: repoRoot, sub } = await repoOf(trimSlash(cwd));
  const [quotas, { remote }] = await Promise.all([
    loadClaudeQuotas().catch(() => ({})),
    resolveRunContext(repoRoot).catch(() => ({ remote: null })),
  ]);
  const reviewer = opinionAccount(writer, quotas, { root: repoRoot, remote, app: term?.agent });
  if (!reviewer) throw Error("Every other account is out of quota");
  const doubt = blockDoubt(reviewer, quotas?.[reviewer]);
  if (doubt) notify({ title: "Second opinion", body: doubt, level: "warning" });
  const repo = repoRoot.split("/").pop(), tab = `${repo} · second opinion`, label = accountOf(reviewer).label;
  const where = sub ? `${repo} (started in ${sub})` : repo;
  const goal = { ...newGoal(`goal-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, `Second opinion · ${repo}`),
    criteria: `Review the uncommitted work of ${agent.name ?? agent.address} in ${where}: is it correct, complete and safe to keep?` };
  await writeGoal(goal, 0);
  const launch = (words, trust = null) => setSharedIfChanged(RUN_LAUNCH, { goalId: goal.id, words, trust, at });
  const at = Date.now();
  launch(`Opening ${label} to review ${repo}…`);
  let tree = null, found = null, saved = false;
  try {
    const [prep, { rules, note }] = await Promise.all([
      runtimeCommand({ action: "prepare-snapshot-review", root: repoRoot }),
      loadConfiguredReviewRules({ root: repoRoot }),
    ]);
    const prepOut = parseJson(prep.stdout);
    if (prep.code !== 0 || prepOut.error || !prepOut.result?.path) {
      throw Error(prepOut.error || prep.stderr || "Could not snapshot the checkout for review");
    }
    tree = prepOut.result;
    const root = await reviewerRoot(reviewer, tree.path);
    const sessionId = providerFor(reviewer) === PROVIDERS.claude ? newSessionId() : null;
    const args = runAgentArgs(reviewer, "reviewer", appHome(), root, { sessionId });
    await checkReviewerSandbox(reviewer, args, root);
    const checks = await repoChecks(tree.path);
    // Not an agent yet: it may be asking to trust the snapshot worktree, which the person answers from Runs.
    found = await openAgent({ name: repo, folder: tree.path, tab, label, cx, reviewer: { key: reviewer, args, root },
      argv: labelledArgv(reviewerLabels(reviewer, { sessionId }), launchArgv(reviewer, null, args, { guardBin: tree.guardBin ?? `${appHome()}/relevo-workflow/guard/bin` })),
      ask: (trust) => launch(trust ? `${label} asks whether to trust ${repo} before it reviews.` : `Opening ${label} to review ${repo}…`, trust) });
    const result = await runtimeCommand({ action: "create", start: true, task: { goalId: goal.id, title: goal.title, criteria: goal.criteria,
      root: tree.path, reviewBase: tree.base, reviewSource: tree.source,
      executor: { address: agent.address, label: resolveAccount(writer)?.label ?? agent.name ?? agent.address }, reviewer: { address: found.address, label },
      checks, maxRounds: 2, maxMinutes: 20, reviewOnly: true, ...(rules.length ? { reviewRules: rules } : {}), ...(note ? { reviewRulesNote: note } : {}) } });
    const response = parseJson(result.stdout);
    saved = Boolean(response.saved);
    if (result.code !== 0 || response.error) throw Error(response.error || result.stderr || "Could not start the review");
    return response.result?.taskId ?? null;
  } catch (error) {
    // The task exists and only the coordinator failed to start: it still needs both.
    if (saved) throw error;
    if (found?.address) run("terminal.kill", { terminal: found.address });
    if (tree?.source && tree?.path && tree.source !== tree.path) {
      await runtimeCommand({ action: "remove-snapshot-review", base: tree.source, path: tree.path }).catch(() => null);
    }
    throw error;
  } finally {
    setSharedIfChanged(RUN_LAUNCH, null);
  }
}

export function secondOpinionNotice(error) {
  notify({ title: "Second opinion not started", body: String(error?.message ?? error), level: "error" });
}
