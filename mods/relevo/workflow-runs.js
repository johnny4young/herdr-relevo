import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, terminals, exec, appHome, home as userHome, notify, run, panes, shared, setShared, spaces } from "herdr";
import { runtimeCommand } from "./runtime-cli.js";
import { button, openUrl } from "./ui.js";
import { accountOf, resolveAccount, runnableAccounts, chip, launchArgv, openInFolder, loadClaudeQuotas, full, providerFor, quotaError, routing } from "./accounts.js";
import { marginOf } from "./lib/margin.js";
import { isWaitStrategy, quotaRisk } from "./lib/quota-routing.js";
import { WorkflowDraftView } from "./workflow-draft-view.js";
import { contextOf, resolveRunContext } from "./context.js";
import { PROVIDERS } from "./lib/providers.js";
import { RUN_LAUNCH, answerTrust, launchSteps, ownFolderKeys, reportsFolder, repoChecks, runTab, trustKeys } from "./run-launch.js";
import { launchStepsView } from "./deep-review-view.js";
import { refuseUnknownHomes, runArgsFor } from "./lib/launch.js";
import { taskBag } from "./lib/tasks.js";
import { openTaskIn, runFolder } from "./lib/run-folder.js";
import { checksText, parseChecks } from "./lib/run-checks.js";
import { removeWhole } from "./worktrees.js";
import { setSharedIfChanged } from "./shared-state.js";
import { gitRead } from "./lib/git.js";
import { readTerminalTail, sendSingleKey } from "./terminal-io.js";


// The repository a folder belongs to: a run's own worktree gives the repository it was made from.
export async function repoOf(cwd) {
  if (!runFolder(cwd)) return cwd;
  const r = await exec(...gitRead("-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")).catch(() => null);
  const common = r?.code === 0 ? r.stdout.trim().replace(/\/+$/, "") : "";
  return common.endsWith("/.git") ? common.slice(0, -5) : cwd;
}

export { trustKeys };

const RUN_ACCOUNTS = "relevo.runs.accounts";

// With a Codex account set for the context, only that one is picked without a click.
const allowedAuto = (ctx, key) => !ctx.codexAccount || providerFor(key) !== PROVIDERS.codex || key === ctx.codexAccount;

// The roles picked by hand for a context. A choice made before its Codex account was set, or changed, can't go against
// it; nor can one saved for every repo, as it was before contexts had their own.
function savedRunAccounts(ctx) {
  const raw = shared(RUN_ACCOUNTS) ?? {}, own = raw[ctx.key] && typeof raw[ctx.key] === "object" ? raw[ctx.key] : null;
  const from = own ?? raw, current = own && (own.codexAccount ?? null) === (ctx.codexAccount ?? null);
  return Object.fromEntries(["executor", "reviewer"].map((role) => [role, typeof from[role] === "string" ? resolveAccount(from[role])?.key : null])
    .filter(([, key]) => key && (current || allowedAuto(ctx, key))));
}

function saveRunAccount(ctx, role, key) {
  const raw = shared(RUN_ACCOUNTS) ?? {};
  setShared(RUN_ACCOUNTS, { ...raw, [ctx.key]: { ...savedRunAccounts(ctx), [role]: key, codexAccount: ctx.codexAccount ?? null } });
}

// Who writes and who reviews a new run: the last choice unless it is full or filling soon; else a writer provider
// with comfortable room, and a reviewer other than the writer, the repository's own account first. Waiting for the reset, it writes too.
export function runAccountsFor(root, quotas, opts = {}) {
  const ctx = contextOf(root, { remote: opts.remote }), ctxCodex = ctx.codexAccount ?? null, saved = savedRunAccounts(ctx);
  const { strategy, disabled: paused } = routing(opts);
  const all = runnableAccounts().map((account) => account.key);
  const autoPool = all.filter((key) => allowedAuto(ctx, key));
  // Waiting for the reset, a role keeps its account whatever its quota, unless it is blocked; one in place of a paused account needs room.
  const kept = (choice, candidates) => {
    const key = all.includes(choice) ? choice : candidates.find((k) => all.includes(k));
    return isWaitStrategy(strategy) && !paused.has(key) && !quotas?.[key]?.blocked ? key : null;
  };
  // A pause demotes an account below others with room, but not below a full one or the picker's choice.
  const room = (key) => all.includes(key) && !quotaRisk(quotas?.[key]);
  const clear = (key) => room(key) && !paused.has(key);
  const open = (key) => all.includes(key) && !full(quotas?.[key]);
  const writers = [...new Set([
    ...(isWaitStrategy(strategy) ? [ctx.account] : []),
    ...(ctxCodex && autoPool.includes(ctxCodex) ? [ctxCodex] : []),
    ...autoPool.filter((key) => providerFor(key).caps.writer),
    ...(autoPool.includes(ctx.account) ? [ctx.account] : []),
    ...autoPool,
  ])].sort((a, b) => (a === saved.reviewer) - (b === saved.reviewer));
  const executor = kept(saved.executor, writers) ?? (room(saved.executor) ? saved.executor
    : writers.find(clear) ?? (open(saved.executor) ? saved.executor : writers.find(open)) ?? autoPool[0]);
  const reviewers = [...new Set([ctx.account, ...autoPool])].filter((key) => key && key !== executor);
  const other = saved.reviewer !== executor ? saved.reviewer : null;
  const reviewer = kept(other, reviewers) ?? (room(other) ? other
    : reviewers.find(clear) ?? (open(other) ? other : reviewers.find(open)) ?? autoPool.find((key) => key !== executor));
  return { executor, reviewer };
}

export function runQuotaAdvice(chosen, quotas) {
  const out = [];
  for (const [role, key] of [["Writer", chosen?.executor], ["Reviewer", chosen?.reviewer]]) {
    const risk = key ? quotaRisk(quotas?.[key]) : null;
    if (risk) out.push(`${role} (${accountOf(key).label}) ${risk.reason}`);
  }
  return out;
}

export const roleLabel = (key) => (key ? accountOf(key).label : "no account");

// Refuses a run without an account for each role, or on a blocked one. One whose last read failed may be free again, so
// that is only a warning.
export function refuseBlockedRun(chosen, quotas) {
  const none = !chosen?.executor ? "writer" : !chosen.reviewer ? "reviewer" : null;
  if (none) throw Error(`No account of this repository's context can be the ${none}. Pick one, or turn one on in Settings`);
  refuseUnknownHomes(); // before any work, since its reviewer would be refused at the end
  const blocked = [["Writer", chosen?.executor], ["Reviewer", chosen?.reviewer]]
    .filter(([, key]) => key && quotas?.[key]?.blocked)
    .map(([role, key]) => ({ says: `${role} (${accountOf(key).label}) is blocked (${quotas[key].blocked.reason})`, error: quotaError(key) }));
  const sure = blocked.find(({ error }) => !error);
  if (sure) throw Error(sure.says);
  for (const { says, error } of blocked) notify({ title: says, body: `Starting anyway: the last read failed · ${error}`, level: "warning" });
}
// The name of the tab a terminal is shown in, if any.
const tabName = (address) => {
  const tab = panes().find((pane) => pane.terminal === address)?.tab;
  return spaces().flatMap((space) => space.tabs ?? []).find((item) => item.id === tab)?.name ?? null;
};
const LAUNCH_TIMEOUT = 180000;
// Codex asks to update before it starts; Esc is its own "skip" and changes nothing.
export const codexUpdatePrompt = (screen) => /Update available · \S+ → \S+/.test(screen) && /esc skip/.test(screen);

export const runAgentArgs = (key, role, home, root = null, { sessionId = null } = {}) => runArgsFor(key, role, { home, userHome: userHome(), root, sessionId });

export class WorkflowRuns extends WorkflowDraftView {
  loadQuotas(cx) {
    taskBag(this).replace("quotas", cx.spawn(async (cx) => {
      try { this.quotas = await loadClaudeQuotas(); } catch { this.quotas = {}; }
      if (!this.closed && !taskBag(this).closed) cx.notify();
    }));
  }

  resolveRootContext(cx) {
    if (this.runMode?.() !== "worktree") return;
    const root = this.form.root.value().trim();
    if (!root.startsWith("/") || this.rootContextFor === root) return;
    this.rootContextFor = root;
    taskBag(this).replace("root-context", cx.spawn(async (cx) => {
      await this.readRootRemote(root);
      if (!this.closed && !taskBag(this).closed) cx.notify();
    }));
  }

  // Those who ask while it is being read share the answer, in the order they asked.
  readRootRemote(root) {
    const reads = this.rootReads ??= new Map();
    if (!reads.has(root)) {
      reads.set(root, resolveRunContext(root).catch(() => ({ remote: null })).then(({ remote }) => {
        (this.rootRemotes ??= new Map()).set(root, remote);
        reads.delete(root);
        return remote;
      }));
    }
    return reads.get(root);
  }

  // The repository's origin says whose it is, so a click before it was read waits for it.
  chooseRunAccount(role, key, cx) {
    const root = this.form.root.value().trim(), save = () => saveRunAccount(contextOf(root, { remote: this.rootRemotes?.get(root) ?? null }), role, key);
    if (!root.startsWith("/") || this.rootRemotes?.has(root)) { save(); return cx.notify(); }
    taskBag(this).track(cx.spawn(async (cx) => {
      await this.readRootRemote(root);
      save();
      if (!this.closed && !taskBag(this).closed) cx.notify();
    }));
  }

  runAccounts() {
    const root = this.form.root.value().trim();
    return runAccountsFor(root, this.quotas, { remote: this.rootRemotes?.get(root) ?? null });
  }

  // One line per role: the label, then each account as its colored letter, its name and how full its quota is.
  accountPicker(t, role, label) {
    const chosen = this.runAccounts(), other = chosen[role === "executor" ? "reviewer" : "executor"];
    return h_flex().w_full().min_w(0).gap(8).items_center()
      .child(div().w(80).flex_none().text_size(11).text_color(t.dim).child(label))
      .child(h_flex().flex_1().min_w(0).flex_wrap().gap(4).children(runnableAccounts().map((account) => {
        const q = this.quotas?.[account.key], blocked = Boolean(q?.blocked), room = marginOf(q);
        const pct = blocked || room === null ? null : Math.round(100 - room), on = chosen[role] === account.key, taken = other === account.key;
        return h_flex().id(`workflow-${role}-account-${account.key}`).h(28).px(8).gap(6).items_center().rounded(7).border_1()
          .border_color(on ? t.accent : t.border).bg(on ? t.selected : t.background)
          .when(!taken, (el) => el.cursor_pointer().hover((st) => st.border_color(t.accent))
            .on_click((_e, cx) => this.chooseRunAccount(role, account.key, cx)))
          .when(taken, (el) => el.opacity(0.4).tooltip("Already chosen for the other role"))
          .child(chip(div, account, 16)).child(div().text_size(13).text_color(full(q) ? t.dim : t.foreground).child(account.label))
          .when(blocked, (el) => el.child(div().text_size(11).text_color(t.blocked).child("blocked")))
          .when(pct !== null, (el) => el.child(div().text_size(11).text_color(pct >= 90 ? t.blocked : t.dim).child(`${pct}%`)));
      })));
  }

  // The terminal of a role that has not started, to open its tab and answer what it asks.
  launchTerminal(role) {
    const l = this.launch;
    return l?.worktree ? terminals().find((k) => k.cwd === l.worktree.path && tabName(k.address) === l.tabs?.[role]) ?? null : null;
  }

  keepWaiting(cx) {
    if (!this.launch) return;
    Object.assign(this.launch, { stage: "waiting", at: Date.now(), readAt: 0 });
    this.busy = true; cx.notify();
  }

  // Gives up a start: a newly created worktree has no work yet so it goes with its run branch; an adopted one stays untouched.
  cancelLaunch(cx) {
    const l = this.launch;
    if (!l) return;
    this.launch = null; this.launchNotice = null; this.busy = false; this.error = null; this.shareLaunch(null);
    const opened = new Set(Object.values(l.tabs ?? {}));
    for (const tab of spaces().flatMap((space) => space.tabs ?? []).filter((tab) => opened.has(tab.name))) run("tab.close", { id: tab.id, confirmed: true });
    // Not in a task: a view that closes now would stop it before it starts, and nothing else knows the worktree.
    if (l.worktree && !l.worktree.adopted) removeWhole({ how: "cancel", main: l.worktree.base, path: l.worktree.path, branch: l.worktree.branch })
      .then(({ error }) => { if (error) notify({ title: "Could not remove the run's worktree", body: error, level: "warning" }); });
    cx.notify();
  }

  // While a run starts, or stalls, this card stands in for the form: each step, why one waits, and the way on.
  launchCard(t) {
    const l = this.launch, steps = this.launchStepsNow() ?? [], stalled = l.stage === "stalled", failed = l.stage === "failed";
    const stuckRole = !l.ready?.executor ? "executor" : null, term = stuckRole && this.launchTerminal(stuckRole);
    const why = l.trust ? "asks whether to trust the run's worktree" : l.stuck ? "waits on a question in its tab" : stalled ? "has not started yet" : null;
    return v_flex().id("workflow-launch-card").w_full().min_w(0).gap(12).p(14).rounded(10).bg(t.raised)
      .child(div().font_semibold().child(`${failed ? "Did not start" : stalled ? "Still starting" : "Starting"} · ${l.fields.title}`))
      .when(failed, (el) => el.child(div().id("workflow-launch-failure").text_size(13).text_color(t.blocked).child(l.failure)))
      .child(launchStepsView(t, "workflow-launch-steps", steps.map((s, i) => (i === 1 && stuckRole && why ? { ...s, note: `${s.note} · ${why}` } : s))))
      .child(h_flex().gap(6).items_center().flex_wrap()
        .when(Boolean(l.trust), (bar) => bar.child(button(t, "workflow-launch-trust", "Trust and continue", (cx) => this.trustLaunch(cx), { kind: "solid" })))
        .when(Boolean(term), (bar) => bar.child(button(t, "workflow-launch-open", "Open its tab", () => run("agent.focus", { terminal: term.address }),
          { kind: l.trust ? "outline" : "solid", tip: "Answer it there; the start goes on by itself" })))
        .when(stalled, (bar) => bar.child(button(t, "workflow-launch-wait", "Keep waiting", (cx) => this.keepWaiting(cx))))
        .when(failed, (bar) => bar.child(button(t, "workflow-launch-again", "Start again", (cx) => this.create(cx, { start: true }), { kind: "solid", tip: "Asks the coordinator again with the same writer" })))
        .child(div().flex_1())
        .child(button(t, "workflow-launch-cancel", "Cancel start", (cx) => this.cancelLaunch(cx), { kind: "ghost", tip: l.worktree?.adopted ? "Closes the tab; leaves the adopted worktree and branch untouched" : "Removes the new worktree and its branch; nothing was written there" })));
  }

  // The worktree to adopt, while the form still names its repository.
  adoptedFor(root = this.form.root.value().trim()) {
    return this.adoptedTarget?.base === root ? this.adoptedTarget : null;
  }

  // A worktree run: create the checkout, open its writer beside the repo's tabs, then start once it is ready.
  // The reviewer opens when the review comes (openPendingReviewers), as for a run started from the Inbox.
  launchWorktreeRun(fields, cx) {
    let accounts = this.runAccounts();
    this.busy = true; this.error = null; this.launch = { stage: "preparing", fields, accounts, at: Date.now() }; cx.notify();
    cx.spawn(async (cx) => {
      try {
        const [fresh, remote] = await Promise.all([loadClaudeQuotas().catch(() => null), this.readRootRemote(fields.root)]);
        if (this.closed || taskBag(this).closed) return;
        if (fresh) this.quotas = fresh;
        accounts = runAccountsFor(fields.root, this.quotas, { remote });
        refuseBlockedRun(accounts, this.quotas);
        this.launch = { ...this.launch, accounts };
        const adopted = this.adoptedFor(fields.root);
        const pr = !adopted && this.prTarget?.root === fields.root ? this.prTarget : null;
        const result = adopted
          ? await runtimeCommand({ action: "adopt-worktree", path: adopted.path, base: adopted.base })
          : await runtimeCommand({ action: "prepare-worktree", root: fields.root, title: fields.title, ...(pr ? { pr: { headRef: pr.headRef } } : {}) }, { timeout: 210000 });
        const response = JSON.parse(result.stdout || "{}");
        if (response.error || result.code !== 0) throw Error(response.error || result.stderr || (adopted ? "Could not adopt the worktree" : "Could not create the worktree"));
        this.launch = { ...this.launch, stage: "waiting", worktree: response.result, prUrl: pr?.url ?? null, tabs: { executor: runTab("executor", response.result.branch) },
          // An adopted worktree can still hold the writer of an earlier start, with that start's prompt in it.
          known: adopted ? agents().map((agent) => agent.address) : [] };
        openInFolder({ name: fields.root.split("/").pop(), folder: response.result.path, tab: this.launch.tabs.executor, argv: launchArgv(accounts.executor, null, runAgentArgs(accounts.executor, "executor", appHome()), { guardBin: response.result.guardBin ?? `${appHome()}/relevo-workflow/guard/bin` }) });
        this.launch.openedAt = Date.now();
      } catch (error) {
        if (!this.closed && !taskBag(this).closed) { this.launch = null; this.busy = false; this.error = `Could not start the run: ${error.message ?? error}`; }
      }
      if (!this.closed && !taskBag(this).closed) cx.notify();
    });
  }

  // A new task's tests start as what its repository declares, until the person picks them or a past setup does.
  detectChecks(cx) {
    this.resolveRootContext(cx);
    const root = this.adoptedFor()?.path ?? this.form.root.value().trim();
    if (!root.startsWith("/") || this.checksFor === root || this.checksPicked) return;
    this.checksFor = root;
    taskBag(this).replace("checks", cx.spawn(async (cx) => {
      const checks = await repoChecks(root);
      if (this.closed || taskBag(this).closed || this.checksFor !== root || this.checksPicked) return;
      this.useChecks(checks);
      cx.notify();
    }));
  }

  useChecks(checks) {
    const npm = checks.length === 1 && checks[0].length === 2 && checks[0][0] === "npm" && checks[0][1] === "test";
    this.checkPreset = !checks.length ? "none" : npm ? "npm-test" : "custom";
    this.form.checks.set_value(this.checkPreset === "custom" ? checksText(checks) : "");
  }

  // The checks the form holds now, as the coordinator will get them; null when the custom ones don't parse.
  checksNow() {
    if (this.checkPreset === "npm-test") return [["npm", "test"]];
    if (this.checkPreset !== "custom") return [];
    try { const checks = parseChecks(this.form.checks.value()); return Array.isArray(checks) ? checks : null; } catch { return null; }
  }

  // A finished run's worktree state is read once per task and again after each worktree action.
  refreshWorktreeInfo(cx) {
    const task = this.tasks?.find((item) => item.id === this.selected);
    if (!task?.worktree || !["accepted", "cancelled"].includes(task.state) || task.worktree.removed || this.busy) return;
    this.worktreeInfo ??= {};
    if (this.worktreeInfo[task.id] !== undefined) return;
    this.worktreeInfo[task.id] = null;
    // Not through command(): a status read neither holds the window busy nor clears its error.
    taskBag(this).track(cx.spawn(async (cx) => {
      let result = null;
      try { result = JSON.parse((await runtimeCommand({ action: "worktree-status", taskId: task.id })).stdout || "{}").result ?? null; } catch { /* said below */ }
      if (this.closed || taskBag(this).closed) return;
      this.worktreeInfo[task.id] = result ?? { failed: true };
      cx.notify();
    }));
  }

  worktreeAction(task, action, cx) {
    if (this.busy) return;
    this.confirmDiscard = null;
    if (action === "worktree-remove") {
      // The coordinator refuses it too, but by then the other run's tabs would be closed.
      const other = openTaskIn((this.tasks ?? []).filter((item) => item.id !== task.id), task.root);
      if (other) { this.error = `“${other.title}” is open in this worktree; finish it first`; cx.notify(); return; }
      const slug = task.worktree.branch.replace(/^run\//, "");
      for (const tab of spaces().flatMap((space) => space.tabs ?? []).filter((tab) => tab.name.startsWith(`${slug} · `))) run("tab.close", { id: tab.id, confirmed: true });
    }
    this.command({ action, taskId: task.id }, cx, () => { delete this.worktreeInfo?.[task.id]; });
  }

  worktreePanel(t, task) {
    const wt = task.worktree, read = this.worktreeInfo?.[task.id], info = read?.failed ? null : read;
    const gone = wt.removed || info?.exists === false, cancelled = task.state === "cancelled";
    const state = wt.pushed ? `pushed to ${wt.prHead} · ${wt.pushed.slice(0, 7)}` : gone ? "worktree removed" : read?.failed ? "could not read its state" : !info ? "checking…" : info.dirty ? "uncommitted changes" : wt.commit ? `committed ${wt.commit.slice(0, 7)}` : info.ahead ? `${info.ahead} commits` : "no changes";
    const canCommit = !cancelled && !gone && Boolean(info?.dirty) && !wt.commit && !wt.settled;
    const canPropose = !cancelled && !gone && info && !info.dirty && info.ahead !== 0 && info.origin !== false && !wt.pr && !wt.prHead;
    const canPush = !cancelled && !gone && info && !info.dirty && info.ahead !== 0 && Boolean(wt.prHead) && !wt.pushed;
    const discarding = this.confirmDiscard === task.id;
    return v_flex().id("workflow-worktree").w_full().min_w(0).gap(6).p(10).rounded(8).bg(t.raised)
      .child(div().text_size(11).text_color(t.muted).truncate().child(`${wt.branch}${wt.adopted ? " · adopted" : ""} · ${state}`))
      .child(h_flex().gap(6).flex_wrap()
        .when(Boolean(read?.failed), (el) => el.child(button(t, "workflow-worktree-reread", "Read again", (cx) => { delete this.worktreeInfo[task.id]; cx.notify(); })))
        .when(Boolean(wt.pr), (el) => el.child(button(t, "workflow-worktree-open-pr", "Open PR", () => openUrl(wt.pr), { kind: "solid", tip: wt.pr })))
        .when(canPush, (el) => el.child(button(t, "workflow-worktree-push", `Push to ${wt.prHead}`, (cx) => this.worktreeAction(task, "worktree-push", cx),
          { kind: "solid", disabled: this.busy, tip: `Adds the accepted commit to the pull request's branch on GitHub; never forced, so a branch that moved refuses it` })))
        .when(canPropose, (el) => el.child(button(t, "workflow-worktree-pr", "Open draft PR", (cx) => this.worktreeAction(task, "worktree-pr", cx), { kind: "solid", disabled: this.busy, tip: wt.adopted ? "Pushes the branch and opens a draft PR" : "Pushes the run branch and opens a draft PR" })))
        .when(canCommit, (el) => el.child(button(t, "workflow-worktree-commit", "Commit accepted changes", (cx) => this.worktreeAction(task, "worktree-commit", cx),
          { kind: "solid", disabled: this.busy, tip: "The acceptance was saved but its commit did not land; this commits the accepted revision" })))
        .when(!gone && Boolean(wt.indexStale && info?.dirty), (el) => el.child(button(t, "workflow-worktree-index", "Refresh git index", (cx) => this.worktreeAction(task, "worktree-commit", cx),
          { kind: "solid", disabled: this.busy, tip: "The commit landed but git's index did not follow; committing in the worktree before this would undo it" })))
        .when(!wt.adopted && cancelled && !gone && Boolean(info), (el) => el.child(button(t, "workflow-worktree-discard", discarding ? "Confirm discard" : "Discard worktree", (cx) => {
          if (info?.dirty && !discarding) { this.confirmDiscard = task.id; cx.notify(); return; }
          this.worktreeAction(task, "worktree-remove", cx);
        }, { kind: discarding ? "danger" : "ghost", disabled: this.busy, tip: info?.dirty ? "Closes its tabs and deletes the worktree with its uncommitted changes" : "Closes its tabs and removes the worktree" })))
        .when(!wt.adopted && !cancelled && !gone && Boolean(info) && !info.dirty, (el) => el.child(button(t, "workflow-worktree-remove", "Remove worktree", (cx) => this.worktreeAction(task, "worktree-remove", cx),
          { kind: "ghost", disabled: this.busy, tip: info?.ahead === 0 ? "Closes its tabs and removes the worktree and its empty branch" : "Closes its tabs and removes the worktree; the branch stays" }))));
  }

  // A run terminal that never became an agent may be sitting on Codex's update prompt: skip it, once per terminal.
  // A trust question is noted for the person to answer with Trust and continue.
  skipUpdatePrompts(launch, found, cx) {
    if (launch.reading || Date.now() - (launch.readAt ?? 0) < 5000) return;
    const known = new Set(Object.values(found).filter(Boolean).map((agent) => agent.address));
    launch.skipped ??= new Set();
    const waiting = terminals().filter((k) => k.cwd === launch.worktree.path && !known.has(k.address) && !launch.skipped.has(k.address));
    if (!waiting.length) { if (launch.trust) { launch.trust = null; cx.notify(); } return; }
    launch.reading = true; launch.readAt = Date.now();
    cx.spawn(async (cx) => {
      try {
        let trust = null;
        for (const k of waiting) {
          const screen = await readTerminalTail(k.address, 30);
          const own = ownFolderKeys(screen, reportsFolder());
          if (own) { await exec("hc", ["keys", k.address, ...own]); continue; }
          const keys = trustKeys(screen);
          if (keys) trust ??= { address: k.address, keys, tab: tabName(k.address) };
          if (!codexUpdatePrompt(screen)) continue;
          launch.skipped.add(k.address);
          // send_key reports nothing, so the screen says whether it landed; history can still show the old prompt.
          if (sendSingleKey(k.address, "esc")) {
            await cx.sleep(250);
            if (!codexUpdatePrompt(await readTerminalTail(k.address, 0))) continue;
          }
          await exec("hc", ["keys", k.address, "esc"]);
        }
        if (!taskBag(this).closed && JSON.stringify(trust) !== JSON.stringify(launch.trust ?? null)) { launch.trust = trust; cx.notify(); }
      } catch { /* the notice still asks for the prompt to be answered */ }
      launch.reading = false;
    });
  }

  // The person's yes to the trust question of a run agent; the next tick reads its screen again.
  trustLaunch(cx) {
    const trust = this.launch?.trust;
    if (!trust) return;
    this.launch.trust = null; this.launch.readAt = 0;
    cx.spawn(async (cx) => {
      await answerTrust(trust);
      if (!taskBag(this).closed) cx.notify();
    });
  }

  // Starting a run moves the person to its new space, away from this window: Runs shows what the launch waits on.
  // Where the start is: the worktree, then each agent, the one waiting on a question marked.
  launchStepsNow() {
    const l = this.launch;
    if (!l) return null;
    const labels = [["Worktree", l.worktree?.branch ?? l.fields.root.split("/").pop()], ["Writer", roleLabel(l.accounts.executor)], ["Reviewer", `${roleLabel(l.accounts.reviewer)} · opens to review`]];
    const at = l.stage === "preparing" ? 0 : !l.ready?.executor ? 1 : 2;
    return launchSteps(labels, at, Boolean(l.trust || l.stuck));
  }

  shareLaunch(words) {
    const launch = this.launch, next = launch && words ? { goalId: launch.fields.goalId, words, trust: launch.trust ?? null, at: launch.at, steps: this.launchStepsNow() } : null;
    setSharedIfChanged(RUN_LAUNCH, next);
  }

  launchTick(cx) {
    this.refreshWorktreeInfo(cx);
    if (this.composing()) this.detectChecks(cx);
    const launch = this.launch;
    if (this.closed || !launch?.worktree) return;
    if (["stalled", "failed"].includes(launch.stage)) return;
    if (Date.now() - launch.at > LAUNCH_TIMEOUT) {
      launch.stage = "stalled"; this.busy = false; this.launchNotice = null; this.shareLaunch(null); cx.notify(); return;
    }
    if (launch.stage !== "waiting") return;
    const inTree = (agent) => terminals().find((k) => k.address === agent.address)?.cwd === launch.worktree.path;
    const found = Object.fromEntries(["executor"].map((role) => {
      const named = agents().filter((agent) => agent.tab_name === launch.tabs[role] && !launch.known?.includes(agent.address));
      return [role, named.find(inTree) ?? named[0]];
    }));
    // The coordinator waits for a free agent itself; here an agent only has to exist and not wait on a prompt.
    const waiting = Object.entries(found).filter(([, agent]) => !agent || !["idle", "done", "working"].includes(agent.status));
    const stuck = waiting.find(([, agent]) => agent?.status === "blocked" || (!agent && Date.now() - launch.openedAt > 10000));
    launch.ready = Object.fromEntries(Object.entries(found).map(([role, agent]) => [role, Boolean(agent && ["idle", "done", "working"].includes(agent.status))]));
    launch.stuck = Boolean(stuck);
    if (stuck && !stuck[1]) this.skipUpdatePrompts(launch, found, cx);
    const notice = launch.trust ? `“${launch.trust.tab ?? "A run agent"}” asks whether to trust the run's worktree before it starts.`
      : stuck ? `Answer the prompt in “${launch.tabs[stuck[0]]}” to continue.` : `Opening ${accountOf(launch.accounts.executor).label}…`;
    if (this.launchNotice !== notice) { this.launchNotice = notice; cx.notify(); }
    this.shareLaunch(notice);
    if (waiting.length) return;
    this.shareLaunch(null);
    this.launch = null; this.launchNotice = null; this.busy = false;
    const label = (role) => accountOf(launch.accounts[role]).label;
    this.command({ action: "create", start: true, task: { ...launch.fields, root: launch.worktree.path,
      executor: { address: found.executor.address, label: label("executor") }, reviewLater: { account: launch.accounts.reviewer, label: label("reviewer") },
      worktree: { branch: launch.worktree.branch, base: launch.worktree.base, baseCommit: launch.worktree.baseCommit, baseBranch: launch.worktree.baseBranch,
        ...(launch.worktree.adopted ? { adopted: true } : {}),
        ...(launch.worktree.prHead ? { prHead: launch.worktree.prHead, prUrl: launch.prUrl } : {}) } } }, cx, (response) => {
      this.explicitNew = false; this.adoptedTarget = null; this.selected = response.result?.taskId ?? null; this.filter = "In progress";
    }, (error) => {
      // The writer is open and waiting: the card says why the run did not start, and a toast says it wherever you are.
      const failure = String(error.message ?? error);
      this.launch = { ...launch, stage: "failed", failure }; this.error = null;
      notify({ title: `“${launch.fields.title}” did not start`, body: failure, level: "error" });
    });
  }
}
