import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, machines, notify, panes, run, settings, shared, setShared, spaces, terminals } from "herdr";
import { theme } from "./lib/readable.js";
import { openReview } from "./review.js";
import { REVIEW_VIEW } from "./toolbar.js";
import { openDesktop } from "./desktop.js";
import { openBackgroundSession } from "./elsewhere.js";
import { endTerminal, openTerminal, restartTerminal } from "./terminals.js";
import { terminalRow, tidyRows } from "./lib/terminals.js";
import { machineLook } from "./lib/machines.js";
import { ago } from "./lib/time.js";
import { openGoal } from "./goals-editor.js";
import { ciOf, recent, seconds } from "./lib/github.js";
import { prTurn } from "./lib/lanes.js";
import { REBOOT_DROP, formatResumeCommand, normalizeAccount, stripResumeFlags } from "./lib/revive.js";
import { dismissDroppedAgents, missingRebootAccount, restartDroppedAgent } from "./revive-watch.js";
import { button, foldRow, icon, joined, keycap, keysOf, LANE, laneGlyph, legend, legHeader, openUrl, saveFolds, TURN_LABEL } from "./ui.js";
import { taskBag } from "./lib/tasks.js";

// Reviews has two views: Now, by whose turn it is, and Maintenance, for what can wait.
export { REVIEW_VIEW };
export const NOW_SECTIONS = ["errors", "clis", "away", "me", "flight", "ready", "open"];
export const MAINTENANCE_SECTIONS = ["safe", "look", "old", "terms", "quiet", "done", "today"];
const GROUPS = ["me", "flight", "ready"];
const LANDED_SHOWN = 60;
const SHORT = { me: "Me", flight: "Flight", ready: "Ready" };
const WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
const said = (n) => (n < WORDS.length ? WORDS[n] : String(n));
const capital = (s) => s[0].toUpperCase() + s.slice(1);

// How old the last good read is, for a source that could not be read again.
export function staleFor(at, now = Date.now() / 1000) {
  const m = Math.max(1, Math.round((now - at) / 60));
  return m < 60 ? `${m} min` : m < 2880 ? `${Math.floor(m / 60)} h` : `${Math.floor(m / 1440)} d`;
}

export function inFlightLine(n) {
  if (!n) return null;
  return `${capital(said(n))} ${n === 1 ? "thing is" : "things are"} still in flight.`;
}

// Mixed into Inbox, so `this` is the Inbox.
export class NowViews {
  reviewView() {
    return shared(REVIEW_VIEW) === "maintenance" ? "maintenance" : "now";
  }

  // Maintenance reads the loose worktrees the first time it opens; a selection does not outlive the view.
  setReviewView(view, cx) {
    if (this.reviewView() !== view) setShared(REVIEW_VIEW, view);
    this.sel = null;
    this.clearMarks();
    if (view === "maintenance" && !this.expanded.loose) {
      this.expanded.loose = true;
      saveFolds(this.expanded);
      this.loadTreeStates(cx);
    }
    if (view === "maintenance" && !this.today?.length && this.loadToday) this.loadToday(cx);
    cx.notify();
  }

  // Selects a row wherever it lives: the view it is in, with its fold opened.
  reveal(id) {
    const v = this.shown(), t = theme(), entry = this.nowEntries(t, v).find((e) => e.id === id);
    // Selected first: a folded merged worktree is in sight only once selected.
    this.sel = id;
    this.clicked = false;
    if (entry) {
      if (!this.filterNow([entry]).length) this.filterField.set_value("");
      if (this.reviewView() !== "now") setShared(REVIEW_VIEW, "now");
      if (entry.turn === "open") this.expanded["now-open"] = true;
    } else {
      if (this.reviewView() !== "maintenance") setShared(REVIEW_VIEW, "maintenance");
      // As setReviewView does: the next scan reads the loose worktrees, or they stay "checking".
      this.expanded.loose = true;
      const m = this.maintenanceModel(v);
      if (m.lanes.quiet.some((w) => `wt-${w.path}` === id)) this.expanded["loose-recent"] = true;
      this.expanded["maintenance-done"] = this.expanded["maintenance-done"] || !this.maintenanceNav(v, m).some((n) => n.id === id);
    }
    saveFolds(this.expanded);
  }

  // ✓ hides a row until something new happens, and u takes the last one back; Undo brings it back. `key` names both.
  markAction(key, addressed, set, tip, { on = "addressed", off = "undo" } = {}) {
    if (addressed) return { id: `${off}-${key}`, label: "Undo", run: (cx) => set(false, cx), tip: "Back to the list" };
    return { id: `${on}-${key}`, key: "a", label: [icon("check")], tip, run: (cx) => {
      this.advanceFrom = this.sel;
      set(true, cx);
      this.lastMark = (c) => set(false, c);
    } };
  }

  // Everything in Now, in the order to work through it: each entry has its turn, how it draws, and what Enter,
  // the number keys and the row's keys do; `keys` reads the row's action table only when a key asks.
  nowEntries(t, v) {
    const out = [], add = (entry) => out.push(entry);
    const ready = new Set((v.ready ?? []).map((p) => p.url));
    const systemicOf = (pr, requested) => (!requested ? this.systemic?.byUrl?.get(pr.url) ?? null : null);
    const prTurnOf = (pr, requested) => prTurn(pr, { requested, seen: this.seen(pr), busy: this.prBusy(pr), ready: ready.has(pr.url), systemic: systemicOf(pr, requested) });
    const dropped = shared(REBOOT_DROP) ?? [];
    if (dropped.length) {
      const folderOf = (d) => (d.cwd || "").replace(/\/+$/, "").split("/").pop() || d.address;
      const missing = dropped.map((d) => ({ entry: d, account: missingRebootAccount(d) })).filter((x) => x.account);
      const runRestart = (bare) => (cx) => {
        if (this.revivingReboot) return;
        this.revivingReboot = true;
        cx.notify();
        cx.spawn(async (c) => {
          try {
            for (const entry of [...dropped]) {
              try {
                const res = await restartDroppedAgent(entry, { bare, cx: c });
                if (res?.status === "skipped") {
                  notify({ title: `Skipped ${entry.kind}`, body: res.warning, level: "warning" });
                }
              }
              catch (err) { notify({ title: `Could not restart ${entry.kind}`, body: String(err?.message ?? err), level: "error" }); }
            }
          } finally {
            this.revivingReboot = false;
            if (!taskBag(this).closed) c.notify();
          }
        });
      };
      const restartAll = runRestart(false);
      const restartBare = runRestart(true);
      const dismissAll = (cx) => {
        cx.spawn(async (c) => { await dismissDroppedAgents(dropped); if (!taskBag(this).closed) c.notify(); });
      };
      const main = { id: "reboot-restart-all", label: this.revivingReboot ? "Restarting…" : "Restart all", kind: "solid", disabled: Boolean(this.revivingReboot), run: restartAll };
      const hasOptions = dropped.some((d) => {
        const parsed = stripResumeFlags(d.argv);
        return parsed.kind === d.kind && parsed.argv.length > 1;
      });
      const withoutOptions = hasOptions
        ? { id: "reboot-restart-bare", label: "Resume without options", kind: "outline", tip: "Resume with session ID only", disabled: Boolean(this.revivingReboot), run: restartBare }
        : null;
      const dismiss = { id: "reboot-dismiss-all", label: "Dismiss", kind: "ghost", disabled: Boolean(this.revivingReboot), run: dismissAll };
      const actions = [main, withoutOptions, dismiss].filter(Boolean);
      const count = dropped.length;
      const where = dropped.map((d) => {
        const acct = normalizeAccount(d.account) ?? missingRebootAccount(d);
        return `${d.kind}${acct ? ` · ${acct}` : ""} (${folderOf(d)})`;
      }).slice(0, 3).join(", ");
      const missingLines = missing.slice(0, 3).map(({ entry, account }, idx) => {
        const msg = `Account "${account}" not configured — ${entry.kind} (${folderOf(entry)}) skipped`;
        return h_flex()
          .id(`reboot-missing-${entry.address || idx}`).gap(6).items_center().min_w(0)
          .child(icon("warn", t.blocked, 11))
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.blocked).tooltip(msg).child(msg));
      });
      if (missing.length > 3) {
        missingLines.push(div().id("reboot-missing-more").text_size(11).text_color(t.blocked)
          .child(`+${missing.length - 3} more with missing account`));
      }
      const mono = settings()?.font_family ?? "JetBrains Mono";
      const cmds = dropped.filter((d) => !missingRebootAccount(d)).map(formatResumeCommand).filter(Boolean);
      const lines = [
        ...missingLines,
        ...cmds.slice(0, 3).map((cmd, idx) => div().id(`reboot-cmd-${idx}`).min_w(0).truncate().font_family(mono).text_size(11).text_color(t.muted).tooltip(cmd).child(cmd)),
        ...(cmds.length > 3 ? [div().id("reboot-cmd-more").text_size(11).text_color(t.muted).child(`+${cmds.length - 3} more`)] : []),
      ];
      add({
        id: "reboot-dropped", turn: "me", text: `reboot stopped ${where}${missing.length ? " missing account" : ""}`,
        draw: () => this.item(t, "reboot-dropped", {
          turn: "me", kind: "agent", title: `${count} ${count === 1 ? "agent" : "agents"} stopped by reboot`,
          reason: where, open: Boolean(lines.length), lines, main, actions,
        }),
        go: restartAll, keys: () => keysOf({ main, actions }),
      });
    }
    for (const ask of this.secretAsks?.() ?? []) {
      add({
        id: `secret-${ask.address}-${ask.name}`, turn: "me", text: `${ask.name} ${ask.why}`,
        draw: () => this.secretCard(t, ask), go: () => run("agent.focus", { terminal: ask.address }),
        keys: () => ({}),
      });
    }
    for (const i of v.local.filter((x) => x.kind === "blocked")) {
      const drawn = i.prompt;
      add({ id: `in-${i.agent.address}`, turn: "me", text: `${i.repo} ${i.branch ?? ""} ${drawn?.question ?? ""}`, draw: () => this.localCard(t, i), go: () => run("agent.focus", { terminal: i.agent.address }),
        keys: () => keysOf(this.localActions(i)),
        choose: (n, cx) => {
          const option = drawn?.options.find((o) => o.n === n);
          if (option) this.answer(i.agent, option, cx, drawn);
        } });
    }
    for (const i of v.local.filter((x) => ["stopped", "mcp", "untrusted", "asked"].includes(x.kind))) {
      add({
        id: `in-${i.agent.address}`, turn: "me", text: `${i.repo} ${i.branch ?? ""} ${i.reason ?? ""}`,
        draw: () => this.localCard(t, i),
        go: (cx) => {
          const m = this.localActions(i).main;
          return m?.run ? m.run(cx) : run("agent.focus", { terminal: i.agent.address });
        },
        keys: () => keysOf(this.localActions(i)),
      });
    }
    for (const s of v.desktop) add({ id: `dk-${s.id}`, turn: s.state === "blocked" ? "me" : "ready", text: `${s.project} ${s.title ?? ""} ${s.needs ?? ""}`,
      draw: () => this.desktopCard(t, s), go: () => openDesktop(s.id), keys: () => keysOf(this.desktopActions(s)) });
    for (const s of v.background ?? []) add({ id: `bg-${s.id}`, turn: s.state === "blocked" ? "me" : "ready", text: `${s.project} ${s.title ?? ""} ${s.needs ?? ""}`,
      draw: () => this.backgroundCard(t, s), go: () => openBackgroundSession(s), keys: () => keysOf(this.backgroundActions(s)) });
    // A landed PR stays in Now for a minute, so the click that landed it is seen to finish.
    const fresh = (e) => e.phase !== "landed" || Date.now() / 1000 - (e.done ?? 0) < LANDED_SHOWN;
    for (const [url, e] of Object.entries(this.landing()).filter(([, e]) => fresh(e))) {
      add({ id: `land-${url}`, turn: e.phase === "failed" ? "me" : "flight", text: `${e.repo} ${e.number} ${e.title}`,
        draw: () => this.landCard(t, url, e), go: () => openUrl(e.failed?.url ?? url), keys: () => keysOf(this.landActions(url, e)) });
    }
    const trainUrls = new Set();
    for (const train of Object.values(this.trains?.() ?? {})) {
      if (train.status === "cancelled") continue;
      if (train.status === "running") for (const c of train.cars ?? []) trainUrls.add(c.url);
      add({
        id: `train-${train.id}`, repo: train.repo,
        turn: train.status === "paused" ? "me" : train.status === "landed" ? "ready" : "flight",
        text: `land train ${train.repo} ${(train.cars ?? []).map((c) => `#${c.number} ${c.title}`).join(" ")}`,
        draw: () => this.trainCard(t, train),
        go: () => { const c = (train.cars ?? []).find((x) => x.status === "paused") ?? train.cars?.[0]; if (c?.url) openUrl(c.url); },
        keys: () => keysOf(this.trainActions(train)),
      });
    }
    for (const entry of this.openReviews()) add({ id: entry.id, turn: "me", text: `${entry.title} ${entry.detail ?? ""}`, draw: () => this.reviewRow(t, entry), go: entry.go,
      keys: () => keysOf(this.reviewActions(entry)) });
    // A PR being landed (or queued in an active Land Train) shows as its landing/train, not twice.
    const prs = [...v.requested.filter(recent).map((pr) => [pr, true]), ...[...v.mine, ...(v.ready ?? [])].filter(recent).map((pr) => [pr, false])]
      .filter(([pr]) => !this.landing()[pr.url] && !trainUrls.has(pr.url));
    const prEntry = (pr, requested, isReady = false) => {
      const id = `pr-${pr.url}`, label = pr.repo ? `${pr.repo.split("/")[1]} #${pr.number}` : pr.url;
      const runMain = (cx) => {
        const m = this.prActions(t, pr, requested).main;
        return m?.run ? m.run(cx) : this.runPR(pr);
      };
      return {
        id, repo: pr.repo, title: label, copyUrl: pr.url,
        turn: prTurnOf(pr, requested), text: `${pr.repo ?? ""} ${pr.number ?? ""} ${pr.title ?? ""} ${pr.author?.login ?? ""}`,
        snooze: { id, ci: pr.ci ?? ciOf(pr), updatedAt: seconds(pr.updatedAt), label },
        draw: () => this.prCard(t, pr, requested, false, isReady),
        go: runMain,
        keys: () => keysOf(this.prActions(t, pr, requested)),
        allActions: () => {
          const table = this.prActions(t, pr, requested);
          return [...(table.allActions ?? table.actions), table.mark].filter(Boolean);
        },
      };
    };
    // Only surface a base-CI summary when at least one of its held PRs is currently visible in this view.
    const visibleHeld = new Map();
    for (const [pr, requested] of prs) {
      if (requested || this.seen(pr)) continue;
      const hold = systemicOf(pr, false);
      if (!hold) continue;
      const list = visibleHeld.get(hold.key) ?? [];
      list.push(pr.number);
      visibleHeld.set(hold.key, list);
    }
    for (const summary of this.systemic?.summaries ?? []) {
      const nums = visibleHeld.get(summary.key);
      if (!nums?.length) continue;
      const shownSummary = { ...summary, prs: [...new Set(nums)].sort((a, b) => a - b) };
      add({
        id: shownSummary.id, title: `${shownSummary.repo.split("/")[1] ?? shownSummary.repo} · ${shownSummary.base}`,
        copyUrl: shownSummary.url, turn: "me", text: `${shownSummary.repo} ${shownSummary.base} ${shownSummary.checks.join(" ")}`,
        draw: () => this.systemicCard(t, shownSummary), go: () => openUrl(shownSummary.url),
        keys: () => ({ o: () => openUrl(shownSummary.url) }),
      });
    }
    for (const [pr, requested] of prs) {
      add(prEntry(pr, requested, ready.has(pr.url)));
    }
    for (const i of v.local.filter((x) => x.kind === "diff")) {
      const id = `in-${i.agent.address}`;
      add({
        id, title: i.repo, turn: "me", text: `${i.repo} ${i.branch ?? ""}`,
        snooze: { id, updatedAt: i.at ?? 0, label: i.repo },
        draw: () => this.localCard(t, i), go: () => openReview(i.top, i.agent.address),
        keys: () => keysOf(this.localActions(i)),
        allActions: () => {
          const table = this.localActions(i);
          return [...(table.allActions ?? table.actions), table.mark].filter(Boolean);
        },
      });
    }
    for (const source of this.linkedReviews(v).filter((s) => !s.addressed)) {
      const pr = source.pr;
      add({ id: `pr-${pr.url}`, repo: pr.repo, title: `${pr.repo.split("/")[1]} #${pr.number}`, copyUrl: pr.url,
        turn: source.draft ? "open" : prTurnOf(pr, false), text: `${pr.repo} ${pr.number} ${pr.title}`,
        snooze: { id: `pr-${pr.url}`, ci: pr.ci ?? ciOf(pr), updatedAt: seconds(pr.updatedAt), label: `${pr.repo.split("/")[1]} #${pr.number}` },
        keys: () => keysOf(source.draft ? this.draftActions(pr) : this.prActions(t, pr, false)),
        allActions: () => {
          const table = source.draft ? this.draftActions(pr) : this.prActions(t, pr, false);
          return [...(table.allActions ?? table.actions), table.mark].filter(Boolean);
        },
        draw: () => (source.draft ? this.draftCard(t, pr) : this.prCard(t, pr, false)),
        go: (cx) => (source.draft ? openUrl(pr.url) : prEntry(pr, false).go(cx)) });
    }
    // A person's PR you answered waits on its author, in sight under Waiting on others.
    for (const pr of v.answered ?? []) {
      add({ ...prEntry(pr, true), turn: "open" });
    }
    for (const pr of this.drafts ?? []) add({ id: `pr-${pr.url}`, repo: pr.repo, title: `${pr.repo.split("/")[1]} #${pr.number}`, copyUrl: pr.url,
      turn: "open", text: `${pr.repo} ${pr.number} ${pr.title}`, draw: () => this.draftCard(t, pr), go: () => openUrl(pr.url),
      keys: () => keysOf(this.draftActions(pr)),
      allActions: () => { const table = this.draftActions(pr); return [...(table.actions ?? []), table.mark].filter(Boolean); } });
    const seen = new Set(), woken = new Set();
    // A snooze ended by CI or new activity leaves Maintenance's snoozed list too.
    const kept = out.filter((e) => !seen.has(e.id) && seen.add(e.id)).filter((e) => {
      if (!e.snooze || !this.snoozed?.[e.id]) return true;
      if (this.isRowSnoozed?.(e.id, e.snooze)) return false;
      woken.add(e.id);
      return true;
    });
    this.wokenSnoozes = woken;
    return kept.map((e) => ({ ...e, turn: GROUPS.includes(e.turn) ? e.turn : "open", section: GROUPS.includes(e.turn) ? e.turn : "open" }));
  }

  // A filter typed after / keeps the rows whose words contain it; only the list and its keys see it, never the badge.
  filterNow(entries) {
    const query = (this.filterField?.value() ?? "").trim().toLowerCase();
    return query ? entries.filter((e) => (e.text ?? "").toLowerCase().includes(query)) : entries;
  }

  // The selectable rows in screen order: what could not be read, agent CLIs to set up, what you were away for, then each group; "open" only once unfolded.
  nowNav(entries) {
    const errors = this.readErrors().map((e) => ({ id: e.id, section: "errors", go: e.retry, keys: () => keysOf({ main: this.retryAction(e) }) }));
    const away = this.awayItems().map((r) => ({ id: r.id, section: "away", go: r.go, keys: () => keysOf({ main: this.awayAction(r) }) }));
    const order = [...GROUPS, ...(this.expanded["now-open"] ? ["open"] : [])];
    return [...errors, ...this.cliNav(), ...away, ...order.flatMap((turn) => entries.filter((e) => e.turn === turn))];
  }

  nowCounts(entries) {
    return Object.fromEntries([...GROUPS, "open"].map((turn) => [turn, entries.filter((e) => e.turn === turn).length]));
  }

  nowLegend(t, counts) {
    const tight = Boolean(this.tightInbox);
    return legend(t, "now-legend", GROUPS.map((turn) => ({ turn, n: counts[turn], label: tight ? SHORT[turn] : undefined })), { dots: tight });
  }

  // Each source whose last read failed, with how old what is on screen is and how to read it again.
  readErrors() {
    const asOf = (noun, at) => (at ? `${noun} are ${staleFor(at)} old` : "never read");
    return [
      this.error && { id: "error-prs", kind: "pr", title: `GitHub PRs${this.prLogin ? ` · ${this.prLogin}` : ""}`, reason: asOf("PRs", this.prsAt),
        error: this.error, retry: (cx) => this.scanPRs(cx) },
      this.localError && { id: "error-local", kind: "agent", title: "Local agents", reason: asOf("Agents", this.localOkAt),
        error: this.localError, retry: (cx) => this.scanLocal(cx) },
      this.workflowError && { id: "error-workflow", kind: "run", title: "Runs", reason: asOf("Runs", this.workflowAt),
        error: this.workflowError, retry: (cx) => this.loadGoals(cx) },
    ].filter(Boolean);
  }

  retryAction(e) {
    return { id: `retry-${e.id}`, key: "r", label: "Retry", run: (cx) => { e.retry(cx); cx.notify(); }, tip: `Read ${e.title} again` };
  }

  errorGroup(t, errors) {
    if (!errors.length) return [];
    return [legHeader(t, "leg-errors", "Could not read", errors.length, { me: true }),
      ...joined(t, errors.map((e) => this.item(t, e.id, {
        turn: "stuck", kind: e.kind, title: e.title, reason: e.reason, tip: e.error, main: this.retryAction(e),
        lines: [div().text_size(11).text_color(t.muted).child(e.error)],
      })))];
  }

  // Shown in place of Needs me when nothing needs you; what is in flight still lists below it.
  calmBlock(t, { flight, upkeep }) {
    const line = inFlightLine(flight);
    return h_flex().id("now-empty").pt(10).pb(8).pr(8).items_start()
      .child(h_flex().w(LANE).h(18).flex_none().justify_center().child(laneGlyph(t, "ready")))
      .child(v_flex().flex_1().min_w(0).gap(6)
        .child(div().text_size(13).font_semibold().child("Nothing needs you"))
        .when(Boolean(line), (el) => el.child(div().text_size(13).text_color(t.muted).child(line)))
        .child(h_flex().flex_wrap().gap(6).pt(2)
          .child(button(t, "now-empty-maintenance", [keycap(t, "m"), div().child(`Maintenance · ${upkeep}`)], (cx) => this.setReviewView("maintenance", cx), { size: "sm" }))
          .child(button(t, "now-empty-run", [keycap(t, "n"), div().child("New run")], () => openGoal(), { size: "sm" }))));
  }

  // Before the first PR read: where pull requests will be, as grey bars.
  prSkeleton(t) {
    const bars = [[120, 72], [96, 110], [140, 60]];
    return [legHeader(t, "leg-prs-loading", "Pull requests", "…"), ...joined(t, bars.map(([a, b], i) => h_flex().id(`pr-skeleton-${i}`).min_h(38).py(4).pr(8).items_center()
      .child(div().w(LANE).flex_none())
      .child(v_flex().pl(8).gap(6)
        .child(div().w(a).h(8).rounded(4).bg(t.border))
        .child(div().w(b).h(8).rounded(4).bg(t.hover)))))];
  }

  nowGroups(t, entries, part) {
    const counts = this.nowCounts(entries), els = [];
    const query = (this.filterField?.value() ?? "").trim();
    if (query && !entries.length) {
      return [h_flex().id("now-no-matches").px(16).py(14).gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(t.muted).child(`No matches for “${query}”`))
        .child(button(t, "now-clear-filter", "Clear", (cx) => this.leaveFilter(cx, { clear: true }), { size: "sm" }))];
    }
    if (this.calm) els.push(...part("me", [this.calmBlock(t, this.calm)]));
    const trainBtns = this.trainGroups?.(this.shown()) ?? [];
    for (const turn of GROUPS) {
      const list = entries.filter((e) => e.turn === turn);
      if (!list.length) continue;
      const trainBar = turn === "ready" && trainBtns.length && !this.trainConfirm
        ? h_flex().id("land-train-bar").pl(LANE).pr(8).pb(4).gap(6).flex_wrap().items_center()
          .children(trainBtns.map((g) => button(t, `land-train-open-${g.repo}`, `Land ${g.prs.length} in order · ${g.repo.split("/")[1]}`, (cx) => this.openTrainConfirm(g, cx), {
            size: "sm", kind: "outline", tip: `Queue ${g.prs.length} ready PRs in ${g.repo.split("/")[1]} as a Land Train`,
          })))
        : null;
      const confirmSheet = turn === "ready" ? this.trainConfirmSheet?.(t) : null;
      els.push(...part(turn, [legHeader(t, `leg-${turn}`, TURN_LABEL[turn], list.length, { me: turn === "me" }), ...(trainBar ? [trainBar] : []), ...(confirmSheet ? [confirmSheet] : []), ...joined(t, list.map((e) => e.draw()))]));
    }
    if (counts.open) {
      els.push(foldRow(this, t, "now-open", "now-open", `${counts.open} waiting on others`, { gap: true }));
      if (this.expanded["now-open"]) els.push(...joined(t, entries.filter((e) => e.turn === "open").map((e) => e.draw())));
    }
    return els;
  }

  // What can wait: PRs past 45 days, worktrees, what you marked addressed, landed PRs and agent time.
  // [pr, requested] for every PR past 45 days, yours ready to merge included.
  oldPRs(v) {
    return [...v.requested.filter((p) => !recent(p)).map((p) => [p, true]),
      ...[...v.mine, ...(v.ready ?? [])].filter((p) => !recent(p)).map((p) => [p, false])];
  }

  // What Maintenance shows, read once per draw: the worktree lanes, the old PRs, stale branches (when unfolded)
  // and terminals to tidy. The legend, the tab's count, the groups and the keyboard all take it from here.
  maintenanceModel(v) {
    const lanes = this.treeLanes(v.worktrees), old = this.oldPRs(v);
    const oldCount = old.length + (this.expanded.stale ? this.staleShown().length : 0);
    const tidy = this.tidyTerminals();
    return { lanes, old, oldCount, tidy, count: lanes.safe.length + lanes.look.length + oldCount + tidy.count };
  }

  tidyTerminals() {
    const mine = new Set(agents().map((a) => a.address)), list = panes(), now = Date.now();
    const paneByTerminal = new Map(list.filter((p) => p.terminal).map((p) => [p.terminal, p]));
    const activeSpaceId = spaces?.().find((s) => s.active)?.id ?? null;
    const known = machines(), away = new Set(known.filter((m) => m.layout === "unavailable").map((m) => m.name));
    const rows = terminals().map((k) => terminalRow(k, { agents: mine, panes: list, paneByTerminal, activeSpaceId, now })).filter(Boolean)
      .map((r) => (r.machine ? { ...r, look: machineLook(r.machine, known) } : r));
    return tidyRows(rows, now, away);
  }

  // A terminal to tidy: its one action, and d twice to close it, as d removes a worktree here.
  tidyActions(r) {
    const armed = this.termArmed === r.address;
    const close = { id: `term-close-${r.address}`, key: "d", label: armed ? "Close it" : "Close", kind: armed ? "go" : "outline",
      tip: r.live ? "End it and what runs in it" : "Remove it", run: (cx) => this.closeTidy(r, cx) };
    const main = r.state === "failed" && r.canRestart ? { id: `term-restart-${r.address}`, key: "r", label: "Restart", run: () => restartTerminal(r), tip: "Run its command again" }
      : r.state === "old" ? close
        : { id: `term-open-${r.address}`, key: "o", label: r.background ? "Show" : "Open", run: () => openTerminal(r), tip: r.background ? "Give it a pane" : "Go to it" };
    return { main, actions: main === close ? [] : [close] };
  }

  closeTidy(r, cx) {
    if (this.termArmed !== r.address) this.termArmed = r.address;
    else {
      this.termArmed = null;
      endTerminal(r);
    }
    cx.notify();
  }

  closeFinishedTerminals(rows) {
    for (const r of rows) endTerminal(r);
  }

  tidyGroup(t, tidy) {
    if (!tidy.count) return [];
    const where = (r) => (r.space && r.space !== r.title ? `${r.title} · ${r.space}` : r.title);
    const one = (r, turn, reason) => this.item(t, `term-${r.address}`, { turn, title: where(r), reason, age: ago(r.at / 1000, true), tip: r.cwd, machine: r.look, ...this.tidyActions(r) });
    const doneAll = { id: "term-close-finished", key: "d", label: `Close ${tidy.done.length}`, run: () => this.closeFinishedTerminals(tidy.done), tip: "Remove every finished terminal" };
    return [legHeader(t, "leg-terms", "Terminals to tidy", tidy.count), ...joined(t, [
      ...tidy.failed.map((r) => one(r, "stuck", `exited ${r.exit}`)),
      tidy.done.length ? this.item(t, "term-finished", { turn: "ready", title: `${tidy.done.length} finished`,
        reason: [...new Set(tidy.done.map((r) => r.title))].slice(0, 3).join(", "), main: doneAll }) : null,
      ...tidy.background.map((r) => one(r, "flight", "no pane")),
      ...tidy.old.map((r) => one(r, "old", "idle over a day")),
    ])];
  }

  tidyNav(tidy) {
    const nav = (r) => ({ id: `term-${r.address}`, section: "terms", go: (cx) => this.tidyActions(r).main.run(cx), keys: () => keysOf(this.tidyActions(r)) });
    const done = tidy.done.length ? [{ id: "term-finished", section: "terms", go: () => this.closeFinishedTerminals(tidy.done),
      keys: () => ({ d: () => this.closeFinishedTerminals(tidy.done) }) }] : [];
    return [...tidy.failed.map(nav), ...done, ...tidy.background.map(nav), ...tidy.old.map(nav)];
  }

  maintenanceLegend(t, m) {
    return legend(t, "maintenance-legend", [
      { turn: "ready", label: "Safe to remove", n: m.lanes.safe.length }, { turn: "open", label: "Needs a look", n: m.lanes.look.length },
      { turn: "old", n: m.oldCount },
      ...(m.tidy.count > 0 ? [{ turn: m.tidy.failed.length ? "stuck" : "flight", label: "Terminals", n: m.tidy.count }] : []),
    ], { narrow: Boolean(this.tightInbox) });
  }

  maintenanceGroups(t, v, part, m) {
    const { old, oldCount } = m, trees = this.treeSections(t, m.lanes);
    const landed = Object.entries(this.landing()).filter(([, e]) => e.phase === "landed");
    const doneCount = v.localDone.length + v.mineDone.length + v.requestedDone.length + v.desktopDone.length + (v.backgroundDone ?? []).length + this.doneReviews().length + landed.length;
    const snoozed = this.snoozedGroup ? this.snoozedGroup(t) : [];
    const empty = !m.count && !doneCount && !snoozed.length && !m.lanes.quiet.length && !this.backupsKb;
    return [
      ...(empty ? [h_flex().id("maintenance-empty").px(16).py(12).gap(8).items_center()
        .child(laneGlyph(t, "ready"))
        .child(div().text_size(13).text_color(t.muted).child("All clean"))] : []),
      ...part("safe", trees.safe),
      ...part("look", trees.look),
      ...part("old", [oldCount ? legHeader(t, "leg-old", TURN_LABEL.old, oldCount) : null,
        ...joined(t, old.map(([p, requested]) => this.prCard(t, p, requested))), ...this.staleGroup(t, oldCount > 0)]),
      ...part("terms", this.tidyGroup(t, m.tidy)),
      ...part("quiet", trees.quiet),
      ...part("done", snoozed),
      ...part("done", doneCount ? [
        foldRow(this, t, "maintenance-done", "maintenance-done", `${doneCount} marked addressed or landed`, { gap: true }),
        ...(this.expanded["maintenance-done"] ? [
          ...v.localDone.map((i) => this.localCard(t, i, true)),
          ...v.requestedDone.map((p) => this.prCard(t, p, true, true)),
          ...v.mineDone.map((p) => this.prCard(t, p, false, true)),
          ...v.desktopDone.map((s) => this.desktopCard(t, s, true)),
          ...(v.backgroundDone ?? []).map((s) => this.backgroundCard(t, s, true)),
          ...this.doneReviews().map((entry) => this.reviewRow(t, entry, true)),
          ...landed.map(([url, e]) => this.landCard(t, url, e)),
        ] : []),
      ] : []),
      ...part("today", this.todayGroup(t, v.today)),
    ].filter(Boolean);
  }

  // Rows drawn by item() answer their table's keys here too, so a keycap never shows a key that does nothing.
  maintenanceNav(v, m = this.maintenanceModel(v)) {
    const t = theme(), prKeys = (pr, requested, done = false) => () => keysOf(this.prActions(t, pr, requested, done));
    const old = m.old.map(([pr, requested]) => ({ id: `pr-${pr.url}`, section: "old", go: () => this.runPR(pr), keys: prKeys(pr, requested) })), lanes = m.lanes;
    const trees = (key) => (key === "quiet" && !this.expanded["loose-recent"] ? [] : lanes[key])
      .map((w) => ({ id: `wt-${w.path}`, section: key, go: (cx) => (w.gone ? this.removeTree(w, cx) : this.openTree(w)) }));
    // Unfolded, what you marked addressed is selectable too, so its Undo can be reached.
    const done = !this.expanded["maintenance-done"] ? [] : [
      ...v.localDone.map((i) => ({ id: `in-${i.agent.address}`, go: () => (i.kind === "asked" ? run("agent.focus", { terminal: i.agent.address }) : openReview(i.top, i.agent.address)), keys: () => keysOf(this.localActions(i, true)) })),
      ...v.requestedDone.map((pr) => ({ id: `pr-${pr.url}`, go: () => this.runPR(pr), keys: prKeys(pr, true, true) })),
      ...v.mineDone.map((pr) => ({ id: `pr-${pr.url}`, go: () => this.runPR(pr), keys: prKeys(pr, false, true) })),
      ...v.desktopDone.map((d) => ({ id: `dk-${d.id}`, go: () => openDesktop(d.id), keys: () => keysOf(this.desktopActions(d, true)) })),
      ...(v.backgroundDone ?? []).map((s) => ({ id: `bg-${s.id}`, go: () => openBackgroundSession(s), keys: () => keysOf(this.backgroundActions(s, true)) })),
      ...this.doneReviews().map((entry) => ({ id: entry.id, go: entry.go, keys: () => keysOf(this.reviewActions(entry, true)) })),
      ...Object.entries(this.landing()).filter(([, e]) => e.phase === "landed").map(([url, e]) => ({ id: `land-${url}`, go: () => openUrl(url), keys: () => keysOf(this.landActions(url, e)) })),
    ].map((item) => ({ ...item, section: "done" }));
    const snoozed = this.snoozedNav?.() ?? [];
    return [...trees("safe"), ...trees("look"), ...old, ...this.staleNav(), ...this.tidyNav(m.tidy), ...trees("quiet"), ...snoozed, ...done];
  }
}
