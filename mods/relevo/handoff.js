import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { appHome, exec, run, home, agents, panes, terminals, notify, props, readTextFile, shared, openOverlay, closeOverlay } from "herdr";
import { theme } from "./lib/readable.js";
import * as config from "./config.js";
import { resetClock, resumesLabel } from "./lib/time.js";
import { accountOf, agentAccounts, allAccounts, blockDoubt, claudeAccounts, loadClaudeQuotas, chip, full, providerFor, routing, terminalAccountOf } from "./accounts.js";
import { band, button, digit, grabFocus, held, keycap, menuTitle, spinner, surface } from "./ui.js";
import { marginOf } from "./lib/margin.js";
import { FABLE_LIMITS, bestAlternate, expiringReason, fableLimit, movedRoute, rankAlternates } from "./lib/quota-routing.js";
import { limitQuota, limitResetAt, limitWait, WAIT_RESET_LABEL, waitResetValue } from "./lib/limit-wait.js";
import { caoWaitingCount } from "./lib/cao.js";
import { agentModel, clearFableLimit } from "./fable-limit.js";
import { AGENT_CONTEXT } from "./usage-scan.js";
import { staleQuotaAge, tightestWindow } from "./lib/account-status.js";
import { HANDOFF_ACCOUNT_DIALOG_MODES, configuredAccountDialog, handoffNotice, handoffPlan, launchesFolder, newOutcomeId, outcomeId, outcomesFolder, pullNotice, sendNotice } from "./lib/handoff.js";
import { copyRan, endCopy } from "./desktop-copy.js";
import { dropFolder } from "./lib/secrets.js";
import { isReviewer } from "./lib/agent-wait.js";
import { PROMPTS } from "./lib/launch.js";
import { startRuntimeCommand, takeOutcomes } from "./runtime-cli.js";
import { taskBag } from "./lib/tasks.js";
import { safeHistory } from "./terminal-io.js";

// Past the process's own limit and what telling the panel can add to it.
const HANDOFF_MS = 240000;
const POPUP_FIRST_MS = 2000;
// The second click of a double click on an account must not answer the step it opened.
const ANSWER_AFTER_MS = 1000;

export function openHandoff(address = null, reason = null) {
  const a = agents().find((x) => (address ? x.address === address : x.focused));
  if (!a) return notify({ title: "Focus the agent to hand off first", level: "info" });
  const cwd = panes().find((p) => p.pane === a.pane)?.cwd;
  const k = terminals().find((x) => x.address === a.address), from = terminalAccountOf(k);
  if (isReviewer(k)) return notify({ title: "A reviewer can't continue elsewhere", body: "Its limits on tools and folders would be lost. Go on in its tab.", level: "info" });
  const rows = agentAccounts().length;
  openOverlay({
    mod: "relevo", kind: "popup", width: 380, height: Math.max(188, 44 + rows * 48),
    props: {
      role: "handoff", terminal: a.address, space: a.space, tab: a.tab_name, cwd,
      from, app: k?.agent ?? null, model: modelOf(a.address), transcript: k?.labels?.["agent.transcript"] || null, reason,
    },
  });
}

// Another Claude account goes on from a copy of a Desktop session; nothing stops in Desktop.
export function openDesktopHandoff({ id, title, project, cwd, account, model, transcript }) {
  openOverlay({
    mod: "relevo", kind: "popup", width: 380, height: Math.max(188, 44 + claudeAccounts().length * 48),
    props: { role: "handoff", source: "desktop", terminal: `desktop:${id}`, tab: title || project, cwd, from: account, model, transcript },
  });
}

// From a full account: its focused agent, else one stopped by limit, else waiting on you, else working.
export function handoffAgent(account) {
  const byAddr = new Map(terminals().filter((k) => terminalAccountOf(k) === account && !isReviewer(k)).map((k) => [k.address, k]));
  const list = agents().filter((a) => byAddr.has(a.address));
  return list.find((x) => x.focused)
    ?? list.find((x) => byAddr.get(x.address)?.labels?.["agent.stop"] === "rate_limit")
    ?? list.find((x) => x.status === "blocked")
    ?? list.find((x) => x.status === "working")
    ?? null;
}

// The agents an account's limit stopped that don't wait for its reset yet. One without the hook never says that it stopped.
export function waitTargets(account) {
  const status = new Map(agents().map((a) => [a.address, a.status]));
  return terminals().map((k) => ({ ...k, status: status.get(k.address) }))
    .filter((k) => k.labels?.["agent.account"] === account && k.labels["agent.stop"] === "rate_limit"
      && k.status && !["working", "blocked"].includes(k.status) && limitWait(k.labels, k).kind !== "waiting");
}

const modelOf = (address) => agentModel(terminals().find((k) => k.address === address)?.labels, shared(AGENT_CONTEXT)?.[address]);
export const handoffModel = (account) => modelOf(handoffAgent(account)?.address);

export function stoppedFableAgent(account) {
  const stopped = new Set(terminals().filter((k) => terminalAccountOf(k) === account && !isReviewer(k) && k.labels?.["agent.stop"] && k.labels["agent.fable"]).map((k) => k.address));
  return agents().find((a) => stopped.has(a.address)) ?? null;
}

export function handoffFrom(account, a = handoffAgent(account)) {
  if (!a) return notify({ title: `No ${accountOf(account).label} agent to hand off`, level: "info" });
  run("agent.focus", { terminal: a.address });
  openHandoff(a.address, "quota");
}

// Marks an account's agents to wait for its reset, by label only: Claude may go on at that same moment, so nothing is typed.
export async function waitFrom(account, quotas = null) {
  const targets = waitTargets(account), { label } = accountOf(account);
  if (!targets.length) return notify({ title: `No ${label} agent to wait for reset`, level: "info" });
  const q = quotas?.[account] ?? (await loadClaudeQuotas().catch(() => ({})))?.[account] ?? null, now = Date.now() / 1000;
  const marked = targets.map((k) => ({ ...k, resetsAt: limitResetAt(limitQuota(k.labels, q, shared(FABLE_LIMITS)?.[account]), now) })).filter((k) => k.resetsAt);
  if (!marked.length) return notify({ title: `${label}: no reset to wait for`, level: "info" });
  const results = await Promise.all(marked.map((k) => exec("hc", ["label", k.address, `${WAIT_RESET_LABEL}=${waitResetValue(k.resetsAt, now, k.turn)}`])
    .catch((e) => ({ code: 1, stderr: String(e) }))));
  const failed = results.find((r) => r.code !== 0);
  if (failed) return notify({ title: "Could not mark agent as waiting", body: failed.stderr?.trim().split("\n")[0] || "hc label failed", level: "warning" });
  const [{ resetsAt, labels }] = marked;
  notify({
    title: `${label}: ${marked.length > 1 ? `${marked.length} agents wait` : "waiting"} for reset`,
    body: resumesLabel(resetsAt, now, !labels["agent.resume"]),
    level: "info", timeout: 3000,
  });
}

// Helpers and background work outlive an interrupt, and closing the tab would end them.
function hasHelpers(address) {
  const list = terminals();
  const own = list.find((k) => k.address === address)?.labels;
  return Boolean(own?.["agent.bg"])
    || caoWaitingCount(own) > 0
    || list.some((k) => k.parent === address && k.state === "live");
}

// Offered once the next agent runs. Only a resting agent goes, and only while the next one is still there.
export function closeHandedOff(old, next) {
  const status = agents().find((a) => a.address === old)?.status;
  if (status !== "idle" && status !== "done") {
    return notify({ title: "The previous agent is in use", body: "Nothing was closed.", level: "info" });
  }
  if (!agents().some((a) => a.address === next) || hasHelpers(old)) {
    return notify({ title: "The previous agent was kept", body: "Nothing was closed.", level: "info" });
  }
  const pane = panes().find((p) => p.terminal === old);
  if (!pane) return;
  const alone = !panes().some((p) => p.tab === pane.tab && p.terminal !== old);
  if (alone) run("tab.close", { id: pane.tab, confirmed: true });
  else run("terminal.kill", { terminal: old });
}

const noticeOf = (result) => result.kind === "send" ? sendNotice(result) : result.kind === "pull" ? pullNotice(result) : handoffNotice(result, accountOf(result.to).label, hasHelpers(result.terminal));

// For the copy that listens: tells a handoff, or a message, whose panel closed. The panel, if still open, takes its result first.
export async function tellHandoff(id, cx) {
  if (id && !outcomeId(id)) return;
  await cx.sleep(POPUP_FIRST_MS);
  for (const result of await takeOutcomes(id)) {
    notify(noticeOf(result));
    if (result.session) endCopy(result.session, copyRan(result));
    if (result.unsaved) notify({ title: "Could not save account prompt choice", body: result.unsaved, level: "warning" });
  }
}

// From the notice of a message that was not sent.
export async function copyMessage(id, cx) {
  const message = outcomeId(id) ? await readTextFile(`${home()}/${PROMPTS}/${id}.txt`).catch(() => null) : null;
  if (message == null) return notify({ title: "That message is no longer kept", level: "info" });
  cx.write_to_clipboard(message);
  notify({ title: "Message copied", level: "success", timeout: 2000 });
}

// The ones that ended while no copy listened. It also removes the launch files whose terminal ended, what a killed
// secret save left, and messages not sent a day ago.
export async function tellHandoffs(cx) {
  const r = await exec("ls", [outcomesFolder(appHome()), launchesFolder(appHome()), dropFolder(home()), `${home()}/${PROMPTS}`]).catch(() => null);
  if (/\.(json|sh|txt)$|^ask[-.]/m.test(r?.stdout ?? "")) await tellHandoff(null, cx);
}

export class Handoff {
  init(_props, cx) {
    this.quotas = null;
    this.h = cx.focus_handle();
    taskBag(this).track(grabFocus(this.h, cx, () => !this.gone));
    taskBag(this).track(cx.spawn(async (cx) => {
      this.quotas = await loadClaudeQuotas();
      if (!taskBag(this).closed) cx.notify();
    }));
  }

  // One process stops this agent and starts the next (runtime/handoff.mjs), so closing the popup doesn't cut it short.
  go(to, cx) {
    const p = props();
    if (this.busy || !p?.cwd) return;
    const plan = p.reason === "cache" ? { mode: "note" } : handoffPlan({ from: p.from, to, transcript: p.transcript, accounts: allAccounts(), home: home() });
    if (plan.mode === "resume" && providerFor(to).key === "claude" && !configuredAccountDialog(p.config ?? config)) {
      this.askDialog = { to, at: Date.now() };
      this.error = null;
      cx.notify();
      return;
    }
    this.launch(to, cx);
  }

  chooseAccountDialog(choice, cx) {
    if (this.busy || !this.askDialog || !HANDOFF_ACCOUNT_DIALOG_MODES.includes(choice)) return;
    const { to, at } = this.askDialog;
    if (Date.now() - at < ANSWER_AFTER_MS) return;
    this.askDialog = null;
    this.launch(to, cx, choice);
  }

  // `accountDialog`: a choice just made. The process saves it in config.js first, which reloads the mod, so the popup closes
  // and the copy that listens tells the result. Otherwise the process reads the saved one.
  launch(to, cx, accountDialog = null) {
    const p = props();
    if (this.busy || !p?.cwd) return;
    this.busy = to;
    this.error = null;
    cx.notify();
    const id = newOutcomeId(), { terminal, space, tab, cwd, from, app = null, transcript, reason, source = null } = p;
    const running = startRuntimeCommand({
      action: "handoff", id, terminal, to, space, tab, cwd, from, app, transcript, reason, source, accountDialog,
      history: source === "desktop" ? 0 : safeHistory(terminal, 400),
    }, { timeout: HANDOFF_MS });
    if (accountDialog) {
      running.catch(() => null);
      this.gone = true;
      return closeOverlay(p.overlay);
    }
    cx.spawn(async (cx) => {
      let result;
      try {
        const r = await running;
        if (taskBag(this).closed) return; // the copy that listens tells it
        const out = JSON.parse(r.stdout || "{}");
        if (r.code !== 0 || !out.result) throw Error(out.error || r.stderr || "The handoff did not answer");
        ({ result } = out);
      } catch (e) { result = { error: String(e?.message ?? e).slice(0, 80) }; }
      // What it saved wins over a command that failed: the next agent may run. None is left if another copy told it.
      const [kept] = await takeOutcomes(id), told = result.id && !kept;
      result = kept ?? result;
      if (result.error) {
        this.busy = null;
        this.error = result.error;
        return cx.notify();
      }
      this.gone = true;
      closeOverlay(p.overlay);
      if (!told) notify(noticeOf(result));
    });
  }

  // Accounts with room first, numbered; full ones after them, and the one being left last.
  rows() {
    const p = props(), plan = (to) => (p.reason === "cache" ? { mode: "note" } : handoffPlan({ from: p.from, to, transcript: p.transcript, accounts: allAccounts(), home: home() }));
    const { strategy, disabled, limits } = routing({ strategy: p.strategy });
    // A heavy context with no cache can start again on its own account too. A Desktop session only goes on as a copy.
    const offered = agentAccounts().filter((a) => p.source !== "desktop" || a.key === p.from || plan(a.key).mode === "resume");
    const list = offered.map((acct) => {
      const q = this.quotas?.[acct.key], leaving = acct.key === p.from && p.reason !== "cache", doubt = leaving ? null : blockDoubt(acct.key, q), isFull = !doubt && Boolean(full(q));
      const fable = isFull ? null : fableLimit(limits, acct.key, p.model), out = isFull || Boolean(fable);
      const paused = !leaving && !out && !doubt && disabled.has(acct.key);
      const how = leaving ? null : plan(acct.key).mode === "resume" ? "same conversation" : "from a note";
      const reason = !leaving && !out && !paused && !doubt && strategy === "expiring-first" ? expiringReason(q) : null;
      const age = !leaving && !out ? staleQuotaAge(q) : null;
      return { acct, q, leaving, isFull, doubt, fable, out, paused, how, reason, age };
    });
    const activeOpen = list.filter((r) => !r.leaving && !r.out && !r.paused && !r.doubt);
    const pausedOpen = list.filter((r) => !r.leaving && !r.out && r.paused);
    let orderedActive = activeOpen;
    if (strategy === "expiring-first" && this.quotas) {
      const ranked = rankAlternates(p.from, activeOpen.map((r) => r.acct.key), this.quotas, { strategy, disabled, limits, model: p.model });
      const byKey = new Map(activeOpen.map((r) => [r.acct.key, r]));
      const order = ranked.map((r) => byKey.get(r.key)).filter(Boolean);
      const seen = new Set(order.map((r) => r.acct.key));
      orderedActive = [...order, ...activeOpen.filter((r) => !seen.has(r.acct.key))];
    }
    // Until the readings arrive no row is known to have room, so none is numbered or pickable.
    const open = [...orderedActive, ...pausedOpen, ...list.filter((r) => r.doubt && !r.out)].map((r, i) => ({ ...r, n: this.quotas ? i + 1 : null }));
    return [...open, ...list.filter((r) => !r.leaving && r.out), ...list.filter((r) => r.leaving)];
  }

  close() {
    taskBag(this).cancelAll();
    this.gone = true;
    this.h?.release();
  }

  key(e, cx) {
    if (this.askDialog) {
      if (e.key === "escape" && !held(e)) {
        this.askDialog = null;
        cx.notify();
        cx.stop_propagation();
      }
      return;
    }
    if (e.key === "escape" && !held(e)) {
      this.gone = true;
      closeOverlay(props()?.overlay);
      cx.stop_propagation();
      return;
    }
    if (e.key === "enter" && !held(e)) {
      const open = this.rows().filter((r) => r.n);
      const own = props()?.reason === "cache" ? open.find((r) => r.acct.key === props().from)?.acct.key : null;
      const manualRoute = movedRoute(routing({ strategy: props()?.strategy, model: props()?.model }));
      const best = own ?? bestAlternate(props()?.from, open.map((r) => r.acct.key), this.quotas, manualRoute)?.key
        ?? open.find((r) => !r.paused && !r.doubt)?.acct.key ?? open[0]?.acct.key;
      if (!best) return;
      cx.stop_propagation();
      this.go(best, cx);
      return;
    }
    const n = held(e) ? null : digit(e), row = n && this.rows().find((r) => r.n === n);
    if (!row) return;
    cx.stop_propagation();
    this.go(row.acct.key, cx);
  }

  row(t, { acct, q, leaving, isFull, doubt, fable, out, paused, how, reason, age, n }) {
    const w = tightestWindow(q), room = marginOf(q), off = leaving || out;
    const blockReason = q?.blocked?.reason;
    // A full account is back only when the last of its full windows resets.
    const back = [q?.h5, q?.d7].filter((x) => x?.pct >= 100).sort((a, b) => (b.resets ?? 0) - (a.resets ?? 0))[0];
    const reset = resetClock(back);
    const right = blockReason ?? (isFull ? `full${reset ? ` · resets ${reset}` : ""}`
      : fable ? `Fable full · ~${resetClock(fable)}`
      : room == null ? "no data" : [`${room}% room`, reason, age].filter(Boolean).join(" · "));
    const sub = leaving ? "this is the one you leave" : doubt ? `last read failed · ${how}` : paused ? `paused · ${how}` : how;
    const then = leaving ? "This is the one you leave" : doubt ? `${doubt}. Continues ${how}` : blockReason ? `Blocked: ${blockReason}`
      : out ? "Can't be picked until it resets"
        : paused ? `Routing paused. Continues ${how}` : `Continues ${how}`;
    return h_flex().id(`handoff-row-${acct.key}`).h(46).px(8).gap(8).items_center().rounded(6)
      .accessibility_label(`${acct.label}. ${this.quotas ? right : "reading usage"}. ${then}`)
      .when(!off && Boolean(this.quotas), (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).active((s) => s.bg(t.selected)).on_click((_e, cx) => this.go(acct.key, cx)))
      .child(h_flex().w(17).flex_none().when(Number.isInteger(n) && n <= 9, (el) => el.child(keycap(t, String(n)))))
      .child(chip(div, acct))
      .child(v_flex().flex_1().min_w(0).gap(5)
        .child(div().truncate().text_size(13).text_color(off ? t.dim : paused ? t.muted : t.foreground).child(this.busy === acct.key ? "Starting…" : acct.label))
        .child(band(t, 120, w?.pct ?? 0, w?.pace ?? null, { thin: true, tone: off ? t.dim : null, id: `handoff-band-${acct.key}` })))
      .child(v_flex().flex_none().items_end().gap(2)
        .child(div().text_size(13).text_color(out ? t.blocked : doubt ? t.ansi3 : off ? t.dim : paused ? t.muted : t.foreground).child(this.quotas ? right : spinner(t.dim, 10)))
        .child(fable && !leaving
          ? div().id(`handoff-clear-fable-${acct.key}`).text_size(11).text_color(t.accent).cursor_pointer().hover((s) => s.text_color(t.foreground))
            .on_click((_e, cx) => { cx.stop_propagation(); clearFableLimit(acct.key); cx.notify(); }).child("Clear")
          : div().text_size(11).text_color(off ? t.dim : t.muted).child(sub)));
  }

  render() {
    const t = theme(), p = props();
    if (!p?.terminal) return div();
    if (this.askDialog) {
      return surface(t, "handoff", "menu").size_full().gap(8)
        .when(Boolean(this.h), (el) => el.track_focus(this.h))
        .on_key_down((e, cx) => this.key(e, cx))
        .child(menuTitle(t, "handoff-title", "Claude account prompt"))
        .child(v_flex().id("handoff-account-dialog").px(8).gap(10)
          .child(div().text_size(11).text_color(t.muted).child(
            `Claude Code asks to confirm resuming a session on ${accountOf(this.askDialog.to).label}. Skip that prompt on future handoffs, or let Claude Code ask in the new tab? You can change this in Settings.`,
          ))
          .child(h_flex().gap(6).justify_end()
            .child(button(t, "handoff-dialog-ask", "Let Claude ask", (cx) => this.chooseAccountDialog("ask", cx), { kind: "solid", size: "sm" }))
            .child(button(t, "handoff-dialog-skip", "Skip prompt", (cx) => this.chooseAccountDialog("skip", cx), { kind: "outline", size: "sm" }))));
    }
    const rows = this.rows();
    const noneOpen = Boolean(this.quotas) && !rows.some((r) => !r.leaving && !r.out);
    return surface(t, "handoff", "menu").size_full().gap(1)
      .when(Boolean(this.h), (el) => el.track_focus(this.h))
      .on_key_down((e, cx) => this.key(e, cx))
      .child(menuTitle(t, "handoff-title", this.error ?? (noneOpen ? `Every other account is ${rows.some((r) => !r.leaving && r.fable) ? "full or out of Fable" : "full"}` : `Continue ${p.tab || "this agent"} with…`))
        .when(Boolean(this.error) || noneOpen, (el) => el.text_color(t.blocked)))
      .children(rows.map((r) => this.row(t, r)));
  }
}
