// A deep review of a pull request: the reviewers DEEP_REVIEW names each review its whole change against its base, in a
// worktree of their own, with the repository's tests and the PR's CI. Their findings meet in Runs, to post as a draft
// review or fix with a run.
import { appHome, exec, notify, run, setShared } from "herdr";
import { setSharedIfChanged } from "./shared-state.js";
import { RUN_START } from "./run-launcher.js";
import { GOAL_MODE, GOAL_SCOPE } from "./inbox-goals.js";
import { accountOf, blockDoubt, runnableAccounts, full, hasRoom, launchArgv, loadClaudeQuotas, pausedAccounts, providerFor, resolveAccount, routing, withRoom } from "./accounts.js";
import { fableLimit, isWaitStrategy, quotaRisk } from "./lib/quota-routing.js";
import { limitResetAt } from "./lib/limit-wait.js";
import { clock } from "./lib/time.js";
import { accountFor } from "./context.js";
import * as config from "./config.js";
import { DEFAULT_DEEP_REVIEW, reviewerLabel } from "./lib/deep-setup.js";
import { RUN_LAUNCH, labelledArgv, openAgent, repoChecks, reviewerLabels } from "./run-launch.js";
import { newSessionId } from "./lib/launch.js";
import { PROVIDERS } from "./lib/providers.js";
import { runAgentArgs } from "./workflow-runs.js";
import { checkReviewerSandbox, reviewerRoot } from "./reviewer-sandbox.js";
import { removeTree } from "./worktrees.js";
import { runtimeCommand } from "./runtime-cli.js";
import { newGoal } from "./lib/goals.js";
import { readGoals, writeGoal } from "./goals-store.js";
import { openWorkflow } from "./workflow-window.js";
import { noteUse } from "./run-usage.js";
import { draftReview, findingsPrompt, reviewTitle } from "./lib/deep-review.js";
import { loadConfiguredReviewRules } from "./review-rules.js";

export const deepSetup = () => config.DEEP_REVIEW ?? DEFAULT_DEEP_REVIEW;

// Each reviewer of the setup on an account with room: a Claude account past 90% hands over to the one with the most
// left, and a provider with a single account sits out. One that can't start says why in `out`; `limited`, by its limit.
// A block that may be over only adds a warning.
function seats(repo, quotas, setup, opts) {
  const { strategy, limits } = routing(opts);
  const seat = (r, key, note = null) => {
    const { label } = accountOf(key), q = quotas?.[key], doubt = blockDoubt(key, q), fable = fableLimit(limits, key, r.model);
    const isFull = full(q) && !doubt;
    if (!isFull && !fable) return { ...r, key, note: doubt ?? note, doubt: Boolean(doubt) };
    // No reset ends a block, so nothing waits for it.
    if (isFull && q.blocked) return { ...r, key, out: `${label} ${quotaRisk(q).reason}` };
    const resets = isFull ? limitResetAt(q) : fable.resets;
    return { ...r, key, limited: true, out: `${label} is ${isFull ? "at its limit" : "out of Fable"}${resets ? ` until ${clock(resets)}` : ""}` };
  };
  return setup.map((asked) => {
    const named = asked.account === "repo" ? null : resolveAccount(asked.account);
    if (asked.account !== "repo" && !named) return { ...asked, key: asked.account, out: `${asked.account} is not set up` };
    const r = named ? { ...asked, account: named.key } : asked;
    if (named && providerFor(r.account) !== PROVIDERS.claude) {
      const { label } = accountOf(r.account), q = quotas?.[r.account];
      if (!runnableAccounts().some((a) => a.key === r.account)) return { ...r, key: r.account, out: `${label} is not set up` };
      // Waiting for the reset, only a full account stops it.
      return full(q) || hasRoom(q) || isWaitStrategy(strategy) ? seat(r, r.account) : { ...r, key: r.account, limited: true, out: `${label} ${quotaRisk(q).reason}` };
    }
    // A pause moves only the repo's reviewer; one named in the setup keeps its account.
    const key = r.account === "repo" ? accountFor(repo) : r.account;
    const pick = withRoom(key, quotas, { ...opts, model: r.model, ...(r.account === "repo" ? {} : { disabled: [...pausedAccounts()].filter((k) => k !== key) }) });
    return seat(r, pick.key, pick.note);
  });
}

export const deepReviewers = (repo, quotas, setup = deepSetup(), opts = {}) => seats(repo, quotas, setup, opts).filter((r) => !r.out);

// What GitHub's checks say of the PR, for every reviewer: one line each.
async function ciOf(pr) {
  const r = await exec("gh", ["pr", "checks", String(pr.number), "--repo", pr.repo, "--json", "name,bucket"]).catch(() => null);
  try {
    const list = JSON.parse(r?.stdout || "[]");
    return list.length ? list.map((c) => `${c.name}: ${c.bucket}`).join("\n").slice(0, 4000) : "None reported.";
  } catch { return "Could not be read."; }
}

async function command(payload, opts) {
  const r = await runtimeCommand(payload, opts);
  const out = JSON.parse(r.stdout || "{}");
  if (r.code !== 0 || out.error) throw Error(out.error || r.stderr || "The runs coordinator did not answer");
  return out.result;
}

const SLOTS = ["first", "second", "third", "fourth", "fifth", "sixth"];

export async function startDeepReview(pr, clone, cx, setup = deepSetup(), opts = {}) {
  if (pr?.untrusted || pr?.isCrossRepository) throw Error("Deep review is disabled on fork pull requests");
  noteUse("deep-review");
  const name = pr.repo.split("/").pop(), at = Date.now();
  const all = seats(pr.repo, await loadClaudeQuotas().catch(() => ({})), setup, opts), reviewers = all.filter((r) => !r.out);
  const left = [...new Set(all.map((r) => r.out).filter(Boolean))].join(" · ");
  if (isWaitStrategy(routing(opts).strategy) && all.some((r) => r.limited)) throw Error(`${left}. Quota routing waits for the reset.`);
  if (!reviewers.length) throw Error(`No reviewer can start: ${left}`);
  if (left) notify({ title: "Deep review", body: `Without ${left}`, level: "info", timeout: 5000 });
  const goal = { ...newGoal(`goal-${at}-${Math.random().toString(36).slice(2, 8)}`, reviewTitle({ url: pr.url, number: pr.number, head: pr.headRefOid }).slice(0, 240)),
    criteria: `Review pull request ${pr.url} (“${pr.title}”) as a whole against ${pr.baseRefName}: is it correct, complete, safe and ready to merge?` };
  await writeGoal(goal, 0);
  const say = (words, trust = null) => setSharedIfChanged(RUN_LAUNCH, { goalId: goal.id, words, trust, at });
  try {
    const [ci, { rules, note }] = await Promise.all([ciOf(pr), loadConfiguredReviewRules({ repo: pr.repo, root: clone })]);
    let first = null;
    // Every sandbox is tried before the first reviewer opens, so a refusal leaves none running.
    const ready = [];
    try {
      for (const [i, r] of reviewers.entries()) {
        const provider = providerFor(r.key), label = reviewerLabel(accountOf(r.key).label, r, provider.defaultModel(config));
        say(`Opening ${label} on #${pr.number}…`);
        const tree = await command({ action: "prepare-review", root: clone, who: SLOTS[i] ?? "extra", pr: { number: pr.number, head: pr.headRefOid, base: pr.baseRefName } }, { timeout: 210000 });
        const seat = { r, label, tree };
        ready.push(seat); // before anything that can throw, so its worktree is removed
        seat.root = await reviewerRoot(r.key, tree.path);
        seat.sessionId = provider === PROVIDERS.claude ? newSessionId() : null;
        seat.args = provider.modelArgs(r, runAgentArgs(r.key, "reviewer", appHome(), seat.root, { sessionId: seat.sessionId }));
        await checkReviewerSandbox(r.key, seat.args, seat.root);
      }
    } catch (error) {
      const left = [];
      for (const { tree } of ready) if (tree.created && (await removeTree(clone, tree.path)).code !== 0) left.push(tree.path);
      throw left.length ? Error(`${error.message}. Worktree left: ${left.join(", ")}`) : error;
    }
    for (const [i, { r, label, tree, root, args, sessionId }] of ready.entries()) {
      say(`Opening ${label} on #${pr.number}…`);
      // The tests run once, in the first reviewer's worktree; the other reviewer reads their results there.
      const checks = i === 0 ? await repoChecks(tree.path) : [];
      const agent = await openAgent({ name, folder: tree.path, tab: `${name}#${pr.number} · review ${i + 1} ${label}`, label, cx, reviewer: { key: r.key, args, root },
        argv: labelledArgv(reviewerLabels(r.key, { sessionId, model: r.model }), launchArgv(r.key, null, args, { guardBin: tree.guardBin ?? `${appHome()}/relevo-workflow/guard/bin` })),
        ask: (trust) => say(trust ? `${label} asks whether to trust ${name} before it reviews.` : `Opening ${label} on #${pr.number}…`, trust) });
      const made = await command({ action: "create", start: true, task: { goalId: goal.id, title: `${label} · #${pr.number} ${pr.title}`.slice(0, 240), criteria: goal.criteria,
        root: tree.path, reviewer: { address: agent.address, label }, checks, maxRounds: 1, maxMinutes: 30, reviewOnly: true, reviewBase: tree.base,
        pr: { url: pr.url, number: pr.number, headRef: pr.headRefName, clone, head: pr.headRefOid, isCrossRepository: pr.isCrossRepository }, prChecks: ci,
        ...(rules.length ? { reviewRules: rules } : {}), ...(note ? { reviewRulesNote: note } : {}), ...(first ? { checksFrom: first } : {}) } });
      first ??= made?.taskId ?? null;
      if (r.note) notify({ title: "Deep review", body: r.note, level: r.doubt ? "warning" : "info", timeout: 5000 });
    }
  } finally {
    setSharedIfChanged(RUN_LAUNCH, null);
  }
  return goal.id;
}

// A pending review, edited and sent by you on GitHub. Lines outside the diff make GitHub refuse the comments, so it
// tries again with every finding in the body.
export async function postDraftReview(tasks) {
  const pr = tasks[0].pr, [, owner, repo] = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\//.exec(pr.url ?? "") ?? [];
  if (!owner || !repo) throw Error("Not a GitHub pull request URL");
  const post = (review) => exec("sh", ["-c", 'printf "%s" "$1" | gh api -X POST "$2" --input -', "sh", JSON.stringify(review),
    `repos/${owner}/${repo}/pulls/${pr.number}/reviews`]);
  let r = await post(draftReview(tasks, true));
  if (r.code !== 0 && /line|position|diff|422/i.test(r.stderr ?? "")) r = await post(draftReview(tasks, false));
  if (r.code !== 0) throw Error((r.stderr || "gh failed").trim().split("\n")[0]);
  try { return JSON.parse(r.stdout || "{}").html_url ?? pr.url; } catch { return pr.url; }
}

// A run on a copy of the PR's branch, asked to fix what the reviewers found. It starts at once, from the Inbox, and
// Runs shows it starting; `adjust` opens the run window's form instead, to change who works on it or its tests.
export async function fixFindings(tasks, { adjust = false } = {}) {
  const pr = tasks[0].pr, source = `pr:${pr.url}`, prompt = findingsPrompt(pr, tasks);
  const { doc } = await readGoals();
  let goal = doc.goals.find((g) => g.state !== "completed" && g.sources.includes(source));
  if (!goal) {
    // A work item belongs to one run: a closed run that had it leaves the new one unlinked. The findings travel in
    // the task's prompt; the goal keeps a line.
    const taken = doc.goals.some((g) => g.sources.includes(source));
    goal = { ...newGoal(`goal-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, `Fix #${pr.number} · deep review`, taken ? [] : [source]),
      criteria: `Fix what the deep review of ${pr.url} found.`, from: tasks[0].goalId };
    await writeGoal(goal, 0);
  }
  if (adjust) return openWorkflow(goal.id, null, { fixPR: { url: pr.url, number: pr.number, headRef: pr.headRef, root: pr.clone, prompt } });
  setShared(RUN_START, { fields: { goalId: goal.id, title: goal.title, root: pr.clone, criteria: prompt }, pr: { url: pr.url, headRef: pr.headRef }, at: Date.now() });
  setSharedIfChanged(GOAL_MODE, true); setSharedIfChanged(GOAL_SCOPE, null);
  run("relevo.run-start");
}

// A closed review's worktrees hold nothing of anyone's: PR worktrees go unless git finds a change; disposable snapshot
// worktrees always go.
export async function dropReviewTrees(reviews) {
  for (const r of reviews) {
    if (r.reviewSource && r.root && r.reviewSource !== r.root) {
      await runtimeCommand({ action: "remove-snapshot-review", base: r.reviewSource, path: r.root }).catch(() => null);
      continue;
    }
    if (r.pr?.clone && r.root && r.pr.clone !== r.root) {
      await removeTree(r.pr.clone, r.root);
    }
  }
}

export function deepReviewNotice(title, error) {
  notify({ title, body: String(error?.message ?? error), level: "error" });
}
