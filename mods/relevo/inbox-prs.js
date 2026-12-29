// The Inbox's pull requests: fetch, cards, skill buttons. Mixed into Inbox, so `this` is the Inbox.
import { div } from "gpui-kit";
import { h_flex, Button } from "gpui-base";
import { agents, home, exec, run, notify, shared, setShared, openOverlay, readTextFile } from "herdr";
import { setSharedIfChanged } from "./shared-state.js";
import { accountOf, pickAccount, chip, warnBlocked } from "./accounts.js";
import { contextFor } from "./context.js";
import { reviewAlerts, prAlerts, mergedAlert, reconcilePrAlerts } from "./alerts.js";
import { REPOS_ROOT } from "./config.js";
import * as config from "./config.js";
import { LAUNCHED, SKILLS, configuredSkill, launched, launchSkill } from "./skills.js";
import { spinner, withKey, icon, seg, diffRatio, openUrl, litInRow, cardTitle, cardFact, isFilled } from "./ui.js";
import { CI_WORDS, ciRunning, prFacts, prName, prReason, prTurn } from "./lib/lanes.js";
import { BASE_CACHE_MS, applySystemicHolds, baseCheckVerdict, baseKey, failingCheckNames, onlyFailingCI } from "./lib/systemic-ci.js";
import { STACK_CACHE_MS, detectMergedBase, isStackedPR, isValidRefName, restackNotice } from "./lib/stack.js";
import { runtimeCommand } from "./runtime-cli.js";
import { reviewPR } from "./review.js";
import { scanWorktrees } from "./worktrees.js";
import { ago } from "./lib/time.js";
import { DETAILS, OWNER, othersQuery, detailsQuery, joinPRs, mineQuery, minePRs, otherPRs, signOf, staleDetails, parseGraphqlResponse, cancelledRuns, checksCut, checksOf, ciOf, seconds, mapDrafts, mapMine, mapAnswered, mapReady, mapRequested, openPRs, prChanges } from "./lib/github.js";
import { mergeFlag, prMoves } from "./lib/land.js";
import { agentOnPR } from "./lib/github.js";
import { keepListed } from "./lib/addressed.js";
import { GIT_READ } from "./lib/git.js";
import { PROTOCOLS } from "./lib/trusted-git.js";
import { atomicWriteArgv } from "./lib/atomic-write.js";
import { DESKTOP } from "./desktop.js";
import { ELSEWHERE } from "./elsewhere.js";
import { THREADS_QUERY, fixAgentLabels, fixPrompt, fixable, stewardLabel, unresolvedThreads } from "./lib/fix-prompt.js";
import { newGoal } from "./lib/goals.js";
import { readGoals, writeGoal } from "./goals-store.js";
import { openWorkflow } from "./workflow-window.js";
import { desktopKey } from "./lib/desktop.js";
import { ELSEWHERE_MARK_TTL_S, elsewhereKey } from "./lib/elsewhere.js";
import { noteUse } from "./run-usage.js";
import { deepReviewNotice, startDeepReview } from "./deep-review.js";
import { DEEP_ASK, openDeepReview } from "./deep-review-dialog.js";
import { RUN_START, launchRun } from "./run-launcher.js";
import { taskBag } from "./lib/tasks.js";

const ADDRESSED = ".local/state/relevo/addressed.json";

const contextKey = (repo) => contextFor(repo).key;
const STUCK_MS = 120000;
// A half of a filled split button keeps its color, as a filled button does.
const solidHalf = (fill) => (el) => el.hover((s) => s.bg(fill)).active((s) => s.opacity(0.8));

// The card beside a PR's row: its whole title, then what the row has no room for.
export const prHover = (t, pr) => [
  cardTitle(pr.title),
  div().text_color(t.dim).child(`${pr.repo} #${pr.number} · updated ${ago(seconds(pr.updatedAt))}`),
  ...prFacts({ ...pr, ci: pr.ci ?? ciOf(pr) }).map(([label, value]) => cardFact(t, label, value)),
];

export class PrViews {
  // Launched skills, read once per render.
  launchedMap() {
    return this.snap?.launched ?? launched();
  }

  loadAddressed(cx) {
    taskBag(this).replace("addressed", cx.spawn(async (cx) => {
      try {
        this.addressed = JSON.parse(await readTextFile(`${home()}/${ADDRESSED}`) ?? "{}") ?? {};
      } catch {
        this.addressed = {};
      }
      if (taskBag(this).closed) return;
      this.addressedRead = true;
      this.publish();
      cx.notify();
    }));
  }

  // Marks or unmarks a PR as addressed and writes the marks file.
  setAddressed(pr, on, cx) {
    const next = { ...this.addressed };
    if (on) next[pr.url] = Math.ceil(Date.now() / 1000);
    else delete next[pr.url];
    this.saveAddressed(next);
    this.publish();
    cx.notify();
  }

  saveAddressed(marks) {
    this.addressed = marks;
    const body = JSON.stringify(marks);
    this.addressedSave = (this.addressedSave ?? Promise.resolve())
      .then(() => exec("sh", atomicWriteArgv(`${home()}/${ADDRESSED}`, body)))
      .catch(() => null);
  }

  // A scan stuck past STUCK_MS (an exec that never answered) no longer blocks the next one.
  // `full`: read every PR whole, whatever is kept.
  scanPRs(cx, { full = false } = {}) {
    if (this.scanningPRs && Date.now() - this.scanStarted < STUCK_MS) return;
    if (full) this.prDetails = new Map();
    this.scanningPRs = true;
    this.scanStarted = Date.now();
    if (!this.prsAt) cx.notify();
    taskBag(this).replace("scan-prs", cx.spawn(async (cx) => {
      try {
        await this.loadPRs();
      } catch (e) {
        this.error = `PRs: ${e?.message ?? e}`;
      } finally {
        this.scanningPRs = false;
        if (!taskBag(this).closed) cx.notify();
      }
    }));
  }

  // One GraphQL query, tried twice: GitHub's 502s and cut answers come and go.
  async graphql(query) {
    let last = "gh failed";
    for (let i = 0; i < 2; i++) {
      const r = await exec("gh", ["api", "graphql", "-f", `query=${query}`]);
      const parsed = parseGraphqlResponse(r.stdout, r.code);
      if (parsed) return parsed;
      if (r.code === 0) {
        last = "GitHub's answer was cut short";
        continue;
      }
      last = (r.stderr?.trim() || last).split("\n")[0];
    }
    return { error: last };
  }

  // The PRs in full: kept ones as they are, the rest read in parallel queries, with what left your open list.
  async loadDetails({ mine, others }) {
    const kept = this.prDetails ?? new Map(), at = Date.now(), open = new Set(mine.map((p) => p.id));
    const asks = [], ask = (kind, ids) => { for (let i = 0; i < ids.length; i += DETAILS) asks.push([kind, ids.slice(i, i + DETAILS)]); };
    ask("mine", staleDetails(mine, kept, at));
    ask("others", staleDetails(others.filter((p) => !open.has(p.id)), kept, at));
    ask("gone", (this.mineIds ?? []).filter((id) => !open.has(id)));
    const answers = await Promise.all(asks.map(([kind, ids]) => this.graphql(detailsQuery(kind, ids))));
    const failed = answers.find((r) => r.error);
    if (failed) return failed;
    const read = new Map(), gone = [];
    answers.forEach((r, i) => {
      for (const pr of (r.data.nodes ?? []).filter((p) => p?.id)) {
        if (asks[i][0] === "gone") gone.push(pr);
        else read.set(pr.id, pr);
      }
    });
    const next = new Map();
    for (const p of [...others, ...mine]) {
      if (read.has(p.id)) next.set(p.id, { sign: signOf(p), at, pr: read.get(p.id) });
      else if (kept.has(p.id)) next.set(p.id, kept.get(p.id));
    }
    return { kept: next, gone };
  }

  async loadPRs() {
    const owners = (config.REVIEW_OWNERS ?? ["@me"]).filter((o) => OWNER.test(o));
    const [mine, others] = await Promise.all([this.graphql(mineQuery()), this.graphql(othersQuery(owners))]);
    const light = { mine: minePRs(mine.data), others: otherPRs(others.data) };
    const failed = mine.error ?? others.error;
    const details = failed ? { error: failed } : await this.loadDetails(light);
    if (details.error) {
      this.error = details.error;
      return;
    }
    this.error = null;
    this.prDetails = details.kept;
    this.mineIds = light.mine.map((p) => p.id);
    const data = joinPRs(mine.data, others.data, new Map([...details.kept].map(([id, k]) => [id, k.pr])), details.gone);
    // gh reads one login; a later failure is that login's, so its row can name it.
    this.prLogin = data.viewer.login ?? this.prLogin;
    this.mine = mapMine(data);
    this.requested = mapRequested(data);
    this.answered = mapAnswered(data);
    const listed = new Set(this.mine.map((p) => p.url));
    this.ready = mapReady(data).filter((p) => !listed.has(p.url));
    this.drafts = mapDrafts(data);
    this.openPRs = openPRs(data);
    // Before the first count: a PR that fails only because its base does is not yours to fix.
    await this.refreshSystemic();
    this.prsTruncated = Boolean(data.truncated);
    this.prsAt = Date.now() / 1000;
    // The clones and stacks read below can take a while; the lists don't need them.
    this.publish();
    const changes = prChanges(this.prState, data);
    this.prState = changes.state;
    this.away?.events.push(...changes.events);
    const heldUrls = this.systemic?.byUrl;
    prAlerts(changes.events.filter((e) => e.kind !== "merged" && !(e.kind === "ci-failed" && heldUrls?.has(e.url))), contextKey);
    reconcilePrAlerts(this.prState);
    for (const e of changes.events.filter((x) => x.kind === "merged")) await this.merged(e);
    for (const p of [...this.mine, ...this.ready, ...this.requested]) {
      if (p.repo in this.clones) continue;
      const path = `${home()}/${REPOS_ROOT}/${p.repo.split("/")[1]}`;
      // Same folder name can belong to another owner's repo.
      const origin = await exec("git", [...GIT_READ, "-C", path, "remote", "get-url", "origin"]);
      const same = origin.code === 0 && origin.stdout.trim().replace(/\.git$/, "").toLowerCase()
        .endsWith(`github.com${origin.stdout.includes("@github.com:") ? ":" : "/"}${p.repo.toLowerCase()}`);
      this.clones[p.repo] = same ? path : null;
    }
    await this.refreshStacked();
    // Keep marks for every still-open PR (including quiet, draft, and answered ones) so they survive across scans.
    const live = new Set([...this.openPRs, ...this.answered, ...this.drafts, ...this.mine, ...this.ready, ...this.requested].map((p) => p.url));
    for (const s of shared(DESKTOP) ?? []) live.add(desktopKey(s));
    for (const s of shared(ELSEWHERE) ?? []) live.add(elsewhereKey(s));
    const nowSec = Math.floor(Date.now() / 1000);
    for (const [key, markedAt] of Object.entries(this.addressed)) {
      if (key.startsWith("review:")) live.add(key);
      else if (key.startsWith("elsewhere:") && nowSec - (markedAt ?? 0) < ELSEWHERE_MARK_TTL_S) live.add(key);
    }
    const marks = keepListed(this.addressed, live);
    if (Object.keys(marks).length !== Object.keys(this.addressed).length) this.saveAddressed(marks);
    const kept = Object.entries(this.launchedMap()).filter(([url]) => live.has(url));
    if (kept.length !== Object.keys(this.launchedMap()).length) setShared(LAUNCHED, Object.fromEntries(kept));
    reviewAlerts(this.requested, contextKey);
    this.publish();
  }

  // A merged PR's worktree shows at once, selected for the shortcut that opens the Inbox, so Remove is one look away.
  async merged(e) {
    const clone = this.clones[e.repo], name = e.repo.split("/")[1];
    let tree = null;
    if (e.head) {
      this.treesAt = Date.now();
      const all = await scanWorktrees(true, { scratch: true }).catch(() => this.worktrees);
      tree = all.find((w) => w.merged && w.branch === e.head && (clone ? w.main === clone : w.repo === name)) ?? null;
      this.worktrees = all.filter((w) => !w.scratch || w === tree);
    }
    if (tree) this.pendingSel = { id: `wt-${tree.path}`, at: Date.now() };
    mergedAlert(e, tree, contextKey);
  }

  openSkillMenu(pr, skill = pr.skills?.[0] ?? "review", reviews = false) {
    if (!this.clones[pr.repo]) return;
    const current = pickAccount(pr.repo, this.quotas).key;
    openOverlay({ mod: "relevo", kind: "popup", width: 360, height: 176 + 34 * (reviews ? 6 : Object.keys(SKILLS).length),
      props: { role: "account-menu", pr: { url: pr.url, number: pr.number, repo: pr.repo, updatedAt: pr.updatedAt, title: pr.title,
        headRefName: pr.headRefName, baseRefName: pr.baseRefName, headRefOid: pr.headRefOid, isCrossRepository: pr.isCrossRepository, untrusted: Boolean(pr.untrusted) },
      skill, reviews, folder: this.clones[pr.repo], current } });
  }

  // The left part runs the skill with the picked account; ▾ picks the account, other skills or a new session.
  skillButton(t, pr, skill, solid) {
    const folder = this.clones[pr.repo], action = configuredSkill(skill), available = Boolean(action);
    const pick = pickAccount(pr.repo, this.quotas), acct = accountOf(pick.key);
    const tip = available ? pick.note ?? `Runs with ${acct.label}, the account for ${pr.repo.split("/")[0]}` : "This action is no longer configured. Choose another action from the picker.";
    const fg = solid ? t.solid_foreground : t.foreground;
    const fill = skill === "conflicts" ? t.blocked : t.solid;
    return h_flex().id(`skill-${skill}-${pr.url}`).h(24).flex_none().rounded(6).overflow_hidden()
      .when(solid, (el) => el.bg(fill))
      .when(!solid, (el) => el.border_1().border_color(t.border))
      .child(Button.new(`run-${skill}-${pr.url}`).id(`run-${skill}-${pr.url}`).tab_index(0)
        .disabled(!available).tab_stop(available)
        .accessibility_label(available ? `Run ${action.name} with ${acct.label}. ${tip}` : `Skill unavailable. ${tip}`).focus((s) => s.border_2().border_color(t.accent))
        .flex().h_full().pl(9).pr(7).gap(5).items_center().cursor_pointer()
        .text_size(11).text_color(available ? fg : t.dim).when(solid && skill === "conflicts", (el) => el.font_semibold())
        .tooltip(tip).map(solid ? solidHalf(fill) : litInRow(t))
        .when(available, (el) => el.on_click((_e, cx) => {
          cx.stop_propagation();
          warnBlocked(pick, this.quotas);
          launchSkill(pr, skill, pick.key, folder);
          this.publish();
          cx.notify();
        }))
        .child(action?.name ?? "Skill unavailable")
        .child(chip(div, acct, 15)))
      .child(Button.new(`pick-${skill}-${pr.url}`).id(`pick-${skill}-${pr.url}`).tab_index(0)
        .accessibility_label("Choose skill and account").focus((s) => s.border_2().border_color(t.accent))
        .h_full().px(6).flex().items_center().cursor_pointer()
        .text_size(11).text_color(fg)
        .border_l(1).border_color(solid ? t.solid_foreground : t.border)
        .map(solid ? solidHalf(fill) : litInRow(t)).tooltip("Choose the account")
        .on_click((_e, cx) => {
          cx.stop_propagation();
          this.openSkillMenu(pr, skill);
        })
        .child(icon("chevron-down", null, 10)));
  }

  // A deep review of your PR on the left; your most used review skills on the right.
  deepButton(t, pr) {
    const busy = this.deepFor === pr.url;
    return h_flex().id(`deep-${pr.url}`).h(24).flex_none().rounded(6).overflow_hidden().border_1().border_color(t.border)
      .child(Button.new(`deep-run-${pr.url}`).id(`deep-run-${pr.url}`).tab_index(0).disabled(busy).accessibility_label("Deep review")
        .focus((s) => s.border_2().border_color(t.accent)).flex().h_full().px(9).items_center().cursor_pointer()
        .text_size(11).text_color(busy ? t.dim : t.foreground).map(litInRow(t))
        .tooltip("Claude and Codex each review the whole PR against its base after its tests run; their findings wait in Runs")
        .on_click((_e, cx) => { cx.stop_propagation(); openDeepReview(pr, this.clones[pr.repo]); })
        .child(busy ? "Starting review…" : "Deep review"))
      .child(Button.new(`deep-pick-${pr.url}`).id(`deep-pick-${pr.url}`).tab_index(0).accessibility_label("Choose a review skill")
        .focus((s) => s.border_2().border_color(t.accent)).h_full().px(6).flex().items_center().cursor_pointer()
        .text_size(11).text_color(t.foreground).border_l(1).border_color(t.border)
        .map(litInRow(t)).tooltip("Your most used review skills")
        .on_click((_e, cx) => { cx.stop_propagation(); this.openSkillMenu(pr, null, true); })
        .child(icon("chevron-down", null, 10)));
  }

  // A run asked for without its window (Fix with a run): the Inbox starts it, and Runs shows its steps.
  takeRunStart(cx) {
    const ask = shared(RUN_START);
    if (!ask || Date.now() - ask.at > 60000 || this.runStarting) return;
    setSharedIfChanged(RUN_START, null);
    this.runStarting = true;
    cx.spawn(async (cx) => {
      try { await launchRun(ask.fields, ask.pr, cx, ask.adoptedWorktree ?? null); }
      catch (error) { notify({ title: "The run did not start", body: String(error?.message ?? error), level: "error" }); }
      this.runStarting = false;
      if (taskBag(this).closed) return;
      this.loadGoals?.(cx); cx.notify();
    });
  }

  // The deep review dialog closes on Start; the Inbox, which stays, opens the reviewers it asked for.
  takeDeepAsk(cx) {
    const ask = shared(DEEP_ASK);
    if (!ask || Date.now() - ask.at > 60000) return;
    setSharedIfChanged(DEEP_ASK, null);
    if (ask.pr?.untrusted || ask.pr?.isCrossRepository) {
      return deepReviewNotice("Deep review not started", "Deep review is disabled on fork pull requests");
    }
    this.deepReview(ask.pr, cx, ask.setup);
  }

  deepReview(pr, cx, setup = undefined) {
    if (this.deepFor) return;
    if (pr?.untrusted || pr?.isCrossRepository) {
      return deepReviewNotice("Deep review not started", "Deep review is disabled on fork pull requests");
    }
    this.deepFor = pr.url; cx.notify();
    cx.spawn(async (cx) => {
      try { await startDeepReview(pr, this.clones[pr.repo], cx, setup); }
      catch (error) { deepReviewNotice("Deep review not started", error); }
      this.deepFor = null;
      if (!taskBag(this).closed) cx.notify();
    });
  }

  // Only the failed and cancelled jobs of each run go again; a run with none left says so.
  retryCI(pr, cx) {
    this.retrying ??= new Set();
    if (this.retrying.has(pr.url)) return;
    this.retrying.add(pr.url);
    cx.notify();
    cx.spawn(async (cx) => {
      const name = `${pr.repo.split("/")[1]} #${pr.number}`;
      try {
        // gh exits non-zero when checks failed, so only the answer tells.
        const checks = await exec("gh", ["pr", "checks", String(pr.number), "--repo", pr.repo, "--json", "state,link"]);
        let runs;
        try {
          runs = cancelledRuns(JSON.parse(checks.stdout));
        } catch {
          return notify({ title: `Could not read CI · ${name}`, body: checks.stderr?.trim().split("\n")[0], level: "warning" });
        }
        if (!runs.length) return notify({ title: `Nothing to retry · ${name}`, body: "No failed or cancelled GitHub Actions run", level: "warning" });
        for (const id of runs) {
          const r = await exec("gh", ["run", "rerun", id, "--failed", "--repo", pr.repo]);
          if (r.code !== 0) return notify({ title: `Could not retry CI · ${name}`, body: r.stderr?.trim().split("\n")[0], level: "warning" });
        }
        notify({ title: `CI restarted · ${name}`, level: "success" });
        if (!taskBag(this).closed) this.scanPRs(cx);
      } finally {
        this.retrying.delete(pr.url);
        if (!taskBag(this).closed) cx.notify();
      }
    });
  }

  // One gh pr command on a PR, then a fresh look.
  prCommand(pr, args, done, cx) {
    cx.spawn(async (cx) => {
      const name = `${pr.repo.split("/")[1]} #${pr.number}`;
      const r = await exec("gh", ["pr", ...args, String(pr.number), "--repo", pr.repo]);
      if (r.code !== 0) return notify({ title: `Could not do it · ${name}`, body: r.stderr?.trim().split("\n")[0], level: "warning" });
      notify({ title: `${done} · ${name}`, level: "success" });
      if (!taskBag(this).closed) this.scanPRs(cx);
    });
  }

  // What a draft row can do, for its buttons, its keys and its keycaps alike.
  draftActions(pr) {
    const open = { id: `open-${pr.url}`, key: "o", label: "Open PR", run: () => openUrl(pr.url) };
    return {
      main: { id: `ready-${pr.url}`, label: "Ready for review", run: (cx) => this.prCommand(pr, ["ready"], "Ready for review", cx) },
      actions: [
        open,
        this.sourceContextAction(`pr:${pr.url}`),
        { id: `source-skills-pr:${pr.url}`, label: "Skills…", run: () => this.openSkillMenu(pr), size: "sm", disabled: !this.clones[pr.repo], tip: "Choose a skill and account before running" },
      ],
    };
  }

  draftCard(t, pr) {
    return this.item(t, `pr-${pr.url}`, {
      turn: "open", kind: "pr", title: prName(pr), detail: pr.title, reason: "draft", tip: pr.title, card: () => prHover(t, pr), age: ago(seconds(pr.updatedAt), true),
      lines: this.prLines(t, pr),
      ...this.draftActions(pr),
    });
  }

  prStewardLabel(pr) {
    return stewardLabel(pr, fixAgentLabels(config));
  }

  // The selected PR's lines: title, which checks failed by name and which passed, its size and review, its agent.
  prLines(t, pr, agentLine = null, { requested = false } = {}) {
    const ci = ciOf(pr), checks = checksOf(pr), names = (state) => [...new Set(checks.filter((c) => c.state === state).map((c) => c.name))];
    const boxes = div().flex_none().max_w(160).overflow_hidden().child(seg(t, checks.map((c) => c.state)));
    const failed = names("bad"), passed = names("ok"), running = names("run"), cancelled = names("cancel");
    const line = (id, glyph, text, tone, after = null) => h_flex().id(id).gap(6).items_center().min_w(0).text_size(11).text_color(t.muted)
      .child(glyph).child(div().flex_1().min_w(0).truncate().text_color(tone ?? t.muted).child(text)).when(Boolean(after), (el) => el.child(after));
    const files = Number.isFinite(pr.changedFiles) ? `${pr.changedFiles} ${pr.changedFiles === 1 ? "file" : "files"}` : null;
    const ciLine = ci ? line(`ci-${pr.url}`, ciRunning(ci) ? spinner(t.working, 11) : ci === "SUCCESS" ? icon("check", t.done) : ci === "CANCELLED" ? icon("warn", t.ansi3) : icon("x", t.blocked), CI_WORDS[ci] ?? ci) : null;
    const watchedBy = !requested ? this.prStewardLabel(pr) : null;
    const stewardNotice = watchedBy
      ? line(`steward-${pr.url}`, icon("warn", t.ansi3), "An automated agent is watching this PR", t.ansi3).tooltip(`Label: ${watchedBy}`)
      : null;
    return [
      div().min_w(0).text_size(13).text_color(t.foreground).child(pr.title),
      ...(checks.length ? [
        failed.length ? line(`ci-failed-${pr.url}`, icon("x", t.blocked), `${failed.join(", ")} failed`, t.blocked, passed.length ? null : boxes) : null,
        cancelled.length ? line(`ci-cancelled-${pr.url}`, icon("warn", t.ansi3), `${cancelled.join(", ")} cancelled`) : null,
        running.length ? line(`ci-running-${pr.url}`, spinner(t.working, 11), `${running.join(", ")} running`) : null,
        passed.length ? line(`ci-passed-${pr.url}`, icon("check", t.done), `${passed.join(", ")} passed`, null,
          boxes) : null,
        // Past the first 50 checks the names say too little: the rollup has the last word.
        checksCut(pr) ? ciLine : null,
      ] : [ciLine]),
      h_flex().id(`size-${pr.url}`).flex_wrap().gap(6).items_center().min_w(0).text_size(11).text_color(t.muted)
        .child(icon("file", t.muted))
        .when(Boolean(files), (el) => el.child(div().flex_none().child(files)))
        .when(Number.isFinite(pr.additions), (el) => el.child(div().flex_none().text_color(t.ansi2).child(`+${pr.additions}`))
          .child(div().flex_none().text_color(t.ansi1).child(`−${pr.deletions ?? 0}`)).child(diffRatio(t, pr.additions, pr.deletions ?? 0)))
        .when(pr.threads > 0, (el) => el.child(h_flex().id(`threads-${pr.url}`).flex_none().gap(4).items_center().child(icon("comment", t.ansi3)).child(`${pr.threads} unresolved`)))
        .when(pr.reviewed === false, (el) => el.child(div().min_w(0).truncate().child("nobody reviewed it yet")))
        .child(div().flex_1())
        .when(Boolean(pr.createdAt), (el) => el.child(div().flex_none().text_color(t.dim).child(`opened ${ago(seconds(pr.createdAt))}`))),
      stewardNotice,
      agentLine,
    ];
  }

  // What the PR's agent left running when its turn ended, like a monitor waiting on CI: null when nothing.
  backgroundOf(agent) {
    const labels = agent ? this.terms?.get(agent.address)?.labels : null;
    return labels?.["agent.wait"] === "watch" ? labels["agent.bg"] ?? "" : null;
  }

  // An agent you didn't launch from here, at work on the PR or on its base branch. Cached per render frame.
  otherAgent(pr) {
    if (this.prAgents?.[pr.url]) return null;
    if (this.snap?.otherAgent?.has(pr.url)) return this.snap.otherAgent.get(pr.url);
    const status = this.snap?.agentStatus ?? new Map(agents().map((a) => [a.address, a.status]));
    const found = agentOnPR(pr, this.places ?? [], (address) => status.get(address));
    this.snap?.otherAgent?.set(pr.url, found);
    return found;
  }

  // An agent is still on it: working, asking, or waiting on something it started.
  prBusy(pr) {
    const agent = this.prAgents?.[pr.url];
    if (!agent) return Boolean(this.otherAgent(pr)?.on);
    return Boolean(this.launchedMap()[pr.url]) && (agent.status === "working" || agent.status === "blocked" || this.backgroundOf(agent) !== null);
  }

  agentLine(pr, agent) {
    const l = this.launchedMap()[pr.url], name = configuredSkill(l.skill)?.name ?? "Previous skill", bg = this.backgroundOf(agent);
    if (!agent) return `${name} ran ${ago(l.at)}`;
    if (agent.status === "working") return `${name} working…`;
    if (bg !== null && agent.status !== "blocked") return `${name} waiting in the background${bg ? ` · ${bg}` : ""}`;
    if (agent.status === "blocked") return `${name} is waiting for you`;
    return l.skill === "review" ? "draft review ready on GitHub" : `${name} finished`;
  }

  // What a PR row can do, for its buttons, its keys and its keycaps alike: r reviews, o opens, l lands (twice), a marks.
  // A run that fixes this pull request: its prompt is written from GitHub here, since the agent works offline. A run
  // already linked to the PR is opened again rather than made twice.
  fixWithRun(pr, cx) {
    if (this.fixing) return;
    noteUse("fix");
    this.fixing = pr.url; cx.notify();
    cx.spawn(async (cx) => {
      try {
        const [owner, name] = pr.repo.split("/"), source = `pr:${pr.url}`;
        const r = await exec("gh", ["api", "graphql", "-f", `query=${THREADS_QUERY}`, "-F", `owner=${owner}`, "-F", `name=${name}`, "-F", `number=${pr.number}`]).catch(() => null);
        let threads = [];
        if (r?.code === 0) {
          try { threads = unresolvedThreads(JSON.parse(r.stdout)); } catch { threads = []; }
        }
        const prompt = fixPrompt(pr, threads, undefined, this.prStewardLabel(pr));
        const { doc } = await readGoals();
        let goal = doc.goals.find((g) => g.state !== "completed" && g.sources.includes(source));
        if (!goal) {
          // A work item belongs to one run: a closed run that had it leaves the new one unlinked.
          const taken = doc.goals.some((g) => g.sources.includes(source));
          goal = { ...newGoal(`goal-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, `Fix #${pr.number} · ${pr.title}`.slice(0, 240), taken ? [] : [source]), criteria: prompt };
          await writeGoal(goal, 0);
        }
        openWorkflow(goal.id, null, { fixPR: { url: pr.url, number: pr.number, headRef: pr.headRefName, root: this.clones[pr.repo], prompt } });
      } catch (error) {
        notify({ title: "Could not prepare the run", body: String(error?.message ?? error), level: "error" });
      }
      this.fixing = null;
      if (!taskBag(this).closed) cx.notify();
    });
  }

  prActions(t, pr, requested, addressed = false) {
    const l = this.launchedMap()[pr.url], agent = this.prAgents[pr.url], seen = this.seen(pr), busy = this.prBusy(pr), other = this.otherAgent(pr);
    const reviewed = Boolean(l && seen) && (!agent || agent.status === "idle" || agent.status === "done") && l.skill === "review";
    const openPR = { id: `open-${pr.url}`, key: "o", label: "Open PR", run: () => openUrl(pr.url), kind: reviewed ? "solid" : "outline" };
    const all = reviewed ? [openPR] : [];
    if (agent) all.push({ id: `agent-${pr.url}`, label: "Agent", run: () => run("agent.focus", { terminal: agent.address }) });
    else if (other?.on) all.push({ id: `agent-${pr.url}`, label: "Agent", run: () => run("agent.focus", { terminal: other.address }) });
    if (this.clones[pr.repo] && !(seen && agent) && !busy) {
      // Built only when drawn: a row that isn't open shows its first action alone; `run` aligns Enter and ⌘K.
      pr.skills.forEach((s) => all.push({
        id: `skill-${s}-${pr.url}`,
        text: configuredSkill(s)?.name ?? s,
        run: () => {
          const picked = pickAccount(pr.repo, this.quotas);
          warnBlocked(picked, this.quotas);
          launchSkill(pr, s, picked.key, this.clones[pr.repo]);
          this.publish();
        },
        kind: !seen && !requested && (s === "conflicts" || (pr.hot && s === "fix")) ? "solid" : undefined,
        el: (kind) => this.skillButton(t, pr, s, isFilled(kind)),
      }));
    }
    const review = this.clones[pr.repo]
      ? { id: `review-pr-${pr.url}`, key: "r", label: "Review", run: () => this.reviewPR(pr), tip: withKey("The whole PR against its base, line by line", "relevo.review") }
      : null;
    if (review) all.push(review);
    if (!requested && this.clones[pr.repo] && !pr.untrusted && pr.headRefOid) all.push({ id: `deep-${pr.url}`, text: "Deep review", run: () => openDeepReview(pr, this.clones[pr.repo]), el: () => this.deepButton(t, pr) });
    if (!requested && fixable(pr, this.clones[pr.repo])) {
      const watchedBy = this.prStewardLabel(pr);
      const fixKey = `fix-run-${pr.url}`, fixArmed = Boolean(watchedBy) && this.armed(fixKey);
      all.push({
        id: fixKey,
        label: this.fixing === pr.url ? "Preparing…" : fixArmed ? "Confirm fix with a run" : "Fix with a run",
        kind: watchedBy ? (fixArmed ? "danger" : "ghost") : "outline",
        keepOpen: Boolean(watchedBy) && !fixArmed && this.fixing !== pr.url,
        disabled: this.fixing === pr.url,
        run: watchedBy ? (cx) => this.arm(fixKey, cx, () => this.fixWithRun(pr, cx)) : (cx) => this.fixWithRun(pr, cx),
        tip: watchedBy
          ? `An automated agent is watching this PR (${watchedBy}). Click again to confirm launching a fix run anyway.`
          : "Opens a run on a copy of this PR's branch with its failing checks and unresolved comments as the prompt; one agent fixes, another reviews, you push",
      });
    }
    const moves = requested ? {} : prMoves(pr);
    let land = null;
    const baseAgent = !agent && !busy && other && !other.on
      ? { id: `agent-${pr.url}`, label: `Agent (${pr.baseRefName})`, run: () => run("agent.focus", { terminal: other.address }), tip: `An agent is working on ${pr.baseRefName} here` }
      : null;
    if ((moves.land || moves.auto) && !this.landing()[pr.url]) {
      const key = `land-${pr.url}`, armed = this.armed(key), how = mergeFlag(pr.repository).slice(2);
      const label = moves.land ? "Land" : "Land when ready";
      land = {
        id: `land-btn-${pr.url}`, key: "l", label: armed ? `Confirm ${label.toLowerCase()}` : label,
        run: (cx) => this.arm(key, cx, () => this.land(pr, !moves.land, cx)), kind: armed ? "danger" : "outline",
        tip: moves.land
          ? `Merges (${how}), follows the workflows it starts, then removes its worktree if nothing would be lost`
          : `Turns on auto-merge (${how}) and follows it like Land`,
      };
      // An agent on the PR or on its base may be about to merge it: go to it first; l still lands.
      if (busy) all.splice(1, 0, land);
      else if (other) all.unshift({ id: `agent-${pr.url}`, label: "Agent", run: () => run("agent.focus", { terminal: other.address }), tip: `An agent is working on ${pr.baseRefName} here and may merge it` }, land);
      else all.unshift(land);
    } else if (baseAgent) {
      all.push(baseAgent);
    }
    // What the row's reason asks for goes first when nothing else of yours comes before it.
    const fixes = [];
    if (moves.update) {
      fixes.push({ id: `update-${pr.url}`, label: "Update branch", run: (cx) => this.prCommand(pr, ["update-branch"], "Branch updated", cx), tip: `Merges ${pr.baseRefName} into it on GitHub` });
    }
    const stackMove = !requested ? this.stackedMerged?.[pr.url] : null;
    if (stackMove && this.clones[pr.repo]) {
      const key = `restack-${pr.url}`, armed = this.armed(key);
      all.push({
        id: `restack-btn-${pr.url}`,
        label: this.restacking === pr.url ? "Restacking…" : armed ? `Confirm restack onto ${stackMove.into}` : `Restack onto ${stackMove.into}`,
        kind: armed ? "danger" : "outline",
        disabled: this.restacking === pr.url,
        tip: `Base ${stackMove.from} merged into ${stackMove.into}; retargets the PR and runs git rebase --onto`,
        run: (cx) => this.arm(key, cx, () => this.restackPR(pr, stackMove, cx)),
      });
    }
    if (moves.rerun) {
      fixes.push({ id: `retry-ci-${pr.url}`, label: "Retry CI", run: (cx) => this.retryCI(pr, cx), tip: "Runs the failed and cancelled jobs again", disabled: this.retrying?.has(pr.url) });
    }
    if (fixes.length && !pr.skills.length && !busy && !agent) all.unshift(...fixes);
    else all.push(...fixes);
    if (!all.includes(openPR)) all.push(openPR);
    const link = this.sourceContextAction(`pr:${pr.url}`);
    if (link) all.push(link);
    const primarySkill = all.find((a) => a?.id?.startsWith("skill-")) ?? null;
    const deep = all.find((a) => a?.id === `deep-${pr.url}`) ?? null;
    const skillsFallback = this.clones[pr.repo] && !primarySkill && !deep ? {
      id: `skills-menu-${pr.url}`,
      label: ["Skills", icon("chevron-down", null, 10)],
      tip: "Choose an account, most used skills, or a new worktree session",
      accessibleLabel: "Choose skill and account",
      run: () => this.openSkillMenu(pr, pr.skills?.[0] ?? "review", !requested),
    } : null;
    if (skillsFallback) all.push(skillsFallback);
    const main = all[0];
    // Keep primary action, account/skill pickers (skillButton / deepButton), Review and Open PR direct; overflow lives in ⋯.
    const direct = [...new Set([main, land, primarySkill, deep, skillsFallback, review, openPR].filter(Boolean))];
    const overflow = all.filter((a) => !direct.includes(a));
    // Snooze only hides Now rows; Maintenance's old PRs would stay put.
    const snooze = !addressed && this.openActionMenu && this.reviewView?.() !== "maintenance" ? {
      id: `snooze-pr-${pr.url}`, key: "h", label: [icon("clock")], tip: "Snooze · h", accessibleLabel: "Snooze pull request",
      run: (cx) => this.openActionMenu(this.prMenuEntry(t, pr, requested, addressed), cx, { mode: "snooze" }),
    } : null;
    const more = (overflow.length || pr.url) && this.openActionMenu ? {
      id: `more-pr-${pr.url}`, label: [icon("more")], tip: "More actions · ⌘K", accessibleLabel: "More actions",
      run: (cx) => this.openActionMenu(this.prMenuEntry(t, pr, requested, addressed), cx, { mode: "more" }),
    } : null;
    return {
      main,
      actions: [...direct, snooze, more].filter(Boolean),
      allActions: all,
      overflow,
      mark: this.markAction(pr.url, addressed, (on, cx) => this.setAddressed(pr, on, cx), "Addressed: hide until there's new activity"),
    };
  }

  prMenuEntry(t, pr, requested, addressed = false) {
    const canSnooze = !addressed && this.reviewView?.() !== "maintenance";
    return {
      id: `pr-${pr.url}`,
      title: prName(pr),
      copyUrl: pr.url,
      snooze: canSnooze ? { id: `pr-${pr.url}`, ci: pr.ci ?? ciOf(pr), updatedAt: seconds(pr.updatedAt), label: prName(pr) } : null,
      allActions: () => {
        const table = this.prActions(t, pr, requested, addressed);
        return [...(table.allActions ?? table.actions), table.mark].filter(Boolean);
      },
      moreActions: () => this.prActions(t, pr, requested, addressed).overflow ?? [],
    };
  }

  // Fetches base-branch check runs only when >=1 PR fails CI alone, cached per (repo, base) for 120s.
  async refreshSystemic(now = Date.now()) {
    this.baseChecks ??= {};
    this.systemicHolds ??= {};
    const gen = (this.systemicGen = (this.systemicGen ?? 0) + 1);
    const mine = [...(this.mine ?? [])];
    // Prune stale cached base verdicts older than 3x cache TTL so failed fetches never reuse old red state.
    for (const [k, v] of Object.entries(this.baseChecks)) {
      if (now - (v?.at ?? 0) > BASE_CACHE_MS * 3) delete this.baseChecks[k];
    }
    const pairs = new Map();
    for (const pr of mine) {
      if (!pr.repo || !pr.baseRefName || !onlyFailingCI(pr) || !failingCheckNames(pr).length) continue;
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(pr.repo) || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$/.test(pr.baseRefName) || pr.baseRefName.includes("..")) continue;
      pairs.set(baseKey(pr.repo, pr.baseRefName), { repo: pr.repo, base: pr.baseRefName });
    }
    if (!pairs.size) {
      if (gen === this.systemicGen) {
        this.systemic = { holds: {}, byUrl: new Map(), summaries: [] };
        this.systemicHolds = {};
      }
      return;
    }
    const statuses = {};
    await Promise.all([...pairs.entries()].map(async ([key, { repo, base }]) => {
      const cached = this.baseChecks[key];
      if (cached && now - cached.at < BASE_CACHE_MS) {
        statuses[key] = cached.verdict;
        return;
      }
      const r = await exec("gh", ["api", `repos/${repo}/commits/${encodeURIComponent(base)}/check-runs?per_page=100`], { timeout: 15000 }).catch(() => null);
      if (r?.code === 0) {
        try {
          const verdict = baseCheckVerdict(JSON.parse(r.stdout));
          this.baseChecks[key] = { at: now, verdict };
          statuses[key] = verdict;
          return;
        } catch { /* fall through to bounded cache fallback */ }
      }
      if (cached && now - cached.at < BASE_CACHE_MS * 3) statuses[key] = cached.verdict;
    }));
    if (gen !== this.systemicGen) return;
    this.systemic = applySystemicHolds(mine, statuses, { now, priorHolds: this.systemicHolds });
    this.systemicHolds = this.systemic.holds;
  }

  // Checks stacked PRs (non-default, non-permanent base) at most once every 5 min per (repo, base)
  // to see if the parent PR merged and its branch was deleted on origin.
  async refreshStacked(now = Date.now()) {
    this.stackCache ??= {};
    const gen = (this.stackGen = (this.stackGen ?? 0) + 1);
    const mine = [...(this.mine ?? []), ...(this.ready ?? [])];
    const defaultOf = (pr) => pr.repository?.defaultBranchRef?.name ?? "main";
    const stacked = mine.filter((pr) => isStackedPR(pr, defaultOf(pr)) && this.clones[pr.repo] && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(pr.repo));
    if (!stacked.length) {
      if (gen === this.stackGen) this.stackedMerged = {};
      return;
    }
    const next = {};
    const pairs = new Map();
    for (const pr of stacked) pairs.set(baseKey(pr.repo, pr.baseRefName), { repo: pr.repo, base: pr.baseRefName, clone: this.clones[pr.repo] });
    const lookups = {};
    await Promise.all([...pairs.entries()].map(async ([key, { repo, base, clone }]) => {
      const cached = this.stackCache[key];
      if (cached && now - cached.at < STACK_CACHE_MS) {
        lookups[key] = cached.info;
        return;
      }
      if (!isValidRefName(base)) return;
      const [prRes, lsRes] = await Promise.all([
        exec("gh", ["pr", "list", "--repo", repo, "--head", base, "--state", "all", "--limit", "10",
          "--json", "number,state,isCrossRepository,baseRefName,headRefName,headRefOid"], { timeout: 15000 }).catch(() => null),
        exec("git", [...GIT_READ, "-c", "core.alternateRefsCommand=", ...PROTOCOLS, "-C", clone, "ls-remote", "--heads", "origin", `refs/heads/${base}`], { timeout: 10000 }).catch(() => null),
      ]);
      if (prRes?.code !== 0 || lsRes?.code !== 0) return;
      let basePRs = [];
      try { basePRs = JSON.parse(prRes.stdout || "[]"); } catch { return; }
      const info = { basePRs, remoteBaseExists: Boolean(lsRes.stdout.trim()) };
      this.stackCache[key] = { at: now, info };
      lookups[key] = info;
    }));
    if (gen !== this.stackGen) return;
    for (const pr of stacked) {
      const info = lookups[baseKey(pr.repo, pr.baseRefName)];
      if (!info) continue;
      const move = detectMergedBase({ pr, basePRs: info.basePRs, remoteBaseExists: info.remoteBaseExists, defaultBranch: defaultOf(pr) });
      if (move) next[pr.url] = move;
    }
    this.stackedMerged = next;
  }

  restackPR(pr, move, cx) {
    if (this.restacking) return;
    const clone = this.clones[pr.repo];
    if (!clone) return;
    this.restacking = pr.url;
    cx.notify();
    cx.spawn(async (cx) => {
      const name = prName(pr);
      try {
        const r = await runtimeCommand({
          action: "restack-pr",
          repoDir: clone,
          branch: pr.headRefName,
          fromBase: move.from,
          intoBase: move.into,
          tip: move.tip,
          expectedHeadOid: pr.headRefOid ?? null,
          basePrNumber: move.prNumber ?? null,
          prNumber: pr.number,
          prRepo: pr.repo,
          push: true,
        }, { timeout: 150000 });
        let out = null;
        try { out = JSON.parse(r.stdout || "{}"); } catch { out = null; }
        if (r.code !== 0 || out?.error) throw Error(out?.error || r.stderr?.trim() || "Restack failed");
        const res = out?.result ?? {};
        notify(restackNotice(name, move, res));
        if (res.ok && !taskBag(this).closed) this.scanPRs(cx);
      } catch (e) {
        notify({ title: `Restack failed · ${name}`, body: String(e?.message ?? e), level: "error" });
      } finally {
        this.restacking = null;
        if (!taskBag(this).closed) cx.notify();
      }
    });
  }

  prCard(t, pr, requested, addressed = false, ready = false) {
    const l = this.launchedMap()[pr.url], agent = this.prAgents[pr.url], seen = this.seen(pr), busy = this.prBusy(pr), other = this.otherAgent(pr);
    const working = agent?.status === "working" || this.backgroundOf(agent) !== null;
    const systemic = !requested ? this.systemic?.byUrl?.get(pr.url) ?? null : null;
    return this.item(t, `pr-${pr.url}`, {
      turn: prTurn(pr, { requested, seen, busy, ready, systemic }), done: addressed, kind: requested ? "review" : "pr",
      title: prName(pr), detail: pr.title, reason: prReason(pr, { requested, ready, systemic, other }), tip: pr.title, card: () => prHover(t, pr),
      age: ago(seconds(pr.updatedAt), true),
      lines: () => this.prLines(t, pr, l && (seen || busy)
        ? div().text_size(11).text_color(working ? t.working : t.dim).child(this.agentLine(pr, agent)) : null, { requested }),
      ...this.prActions(t, pr, requested, addressed),
    });
  }

  systemicCard(t, summary) {
    const repoName = summary.repo.split("/")[1] ?? summary.repo;
    const checks = summary.checks.slice(0, 3).join(", ");
    const held = summary.prs.map((n) => `#${n}`).join(", ");
    const open = { id: `open-${summary.id}`, key: "o", label: "Open checks", run: () => openUrl(summary.url), kind: "outline" };
    return this.item(t, summary.id, {
      turn: "me", kind: "pr", title: `${repoName} · ${summary.base} CI failing`,
      reason: `${checks || "checks"} · holding ${held}`,
      tip: `${summary.repo} (${summary.base}) failing checks: ${summary.checks.join(", ")}`,
      main: open, actions: [open],
    });
  }

  async reviewPR(pr) {
    await reviewPR(pr, this.clones[pr.repo], this.prAgents[pr.url]?.address ?? null);
  }
}
