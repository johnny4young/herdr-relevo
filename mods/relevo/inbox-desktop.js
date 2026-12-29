// Claude Desktop and CLI background sessions in the Inbox: what asks you something or waits for your review. Mixed into Inbox.
import { div } from "gpui-kit";
import { Input } from "gpui-base";
import { notify, shared, setShared } from "herdr";
import { DESKTOP, openDesktop } from "./desktop.js";
import { ELSEWHERE, openBackgroundSession } from "./elsewhere.js";
import { contextOfPath, inFocus } from "./context.js";
import { AGY_SESSIONS, AGY_SETTLED } from "./agy-watch.js";
import { accountOf, claudeAccounts, forkArgv, openInFolder } from "./accounts.js";
import { openDesktopHandoff } from "./handoff.js";
import { readyToSend, runtimeSend } from "./runtime-cli.js";
import { sendNotice } from "./lib/handoff.js";
import { desktopKey, isSettled } from "./lib/desktop.js";
import { elsewhereKey, isElsewhereSettled } from "./lib/elsewhere.js";
import { ago } from "./lib/time.js";

// Each holds { session id: when it was settled }, so a session shows again once it does something later.
const SETTLED = "relevo.desktop.settled";
const ELSEWHERE_SETTLED = "relevo.elsewhere.settled";
const RANK = { blocked: 0, review: 1 };

// Goes on with a Claude Desktop session in a tab here, from a copy; Desktop keeps its own.
export function pullDesktopSession(id) {
  const s = (shared(DESKTOP) ?? []).find((x) => x.id === id);
  if (!s?.account || !s.cwd) return false;
  openInFolder({ name: s.project, folder: s.cwd, tab: `${(s.title || s.project).slice(0, 24)} · ${accountOf(s.account).letter}`, argv: forkArgv(s.account, s.cli) });
  return true;
}

export class DesktopViews {
  desktopSessions() {
    // The one being answered stays where it was while you type, whatever it does meanwhile.
    return (shared(DESKTOP) ?? []).map((s) => (s.id === this.dkReplying && s.state === "working" ? { ...s, state: this.dkReplyState } : s))
      .filter((s) => s.id === this.dkReplying || (s.state !== "working" && inFocus(contextOfPath(s.cwd))))
      .sort((a, b) => RANK[a.state] - RANK[b.state] || b.at - a.at);
  }

  backgroundSessions() {
    return (shared(ELSEWHERE) ?? []).filter((s) => s.background === true && s.state !== "working" && inFocus(contextOfPath(s.cwd)))
      .sort((a, b) => RANK[a.state] - RANK[b.state] || b.at - a.at);
  }

  // The agents list settles a session in the shared marks, which work with Reviews off; here they join the saved ones.
  takeSettled() {
    if (!this.addressedRead) return false;
    const next = { ...this.addressed };
    for (const [key, keyOf] of [[SETTLED, desktopKey], [ELSEWHERE_SETTLED, elsewhereKey], [AGY_SETTLED, elsewhereKey]]) {
      for (const [id, at] of Object.entries(shared(key) ?? {})) if (at > (next[keyOf({ id })] ?? 0)) next[keyOf({ id })] = at;
    }
    if (Object.keys(next).every((k) => next[k] === this.addressed[k])) return false;
    this.saveAddressed(next);
    return true;
  }

  // The agents and spaces lists leave settled sessions out too.
  publishSettled() {
    if (!this.addressedRead) return;
    this.takeSettled();
    for (const [key, list, settled, keyOf] of [[SETTLED, DESKTOP, isSettled, desktopKey],
      [ELSEWHERE_SETTLED, ELSEWHERE, isElsewhereSettled, elsewhereKey], [AGY_SETTLED, AGY_SESSIONS, isElsewhereSettled, elsewhereKey]]) {
      const marks = Object.fromEntries((shared(list) ?? []).filter((s) => settled(s, this.addressed)).map((s) => [s.id, this.addressed[keyOf(s)]]));
      if (JSON.stringify(shared(key) ?? {}) !== JSON.stringify(marks)) setShared(key, marks);
    }
  }

  settleSession(shareKey, key, s, on, cx, at = Date.now()) {
    const next = { ...this.addressed };
    if (on) next[key] = Math.ceil(at / 1000);
    else {
      delete next[key];
      const { [s.id]: _gone, ...marks } = shared(shareKey) ?? {};
      setShared(shareKey, marks);
    }
    this.saveAddressed(next);
    this.publish();
    cx.notify();
  }

  settleDesktop(s, on, cx, at) { this.settleSession(SETTLED, desktopKey(s), s, on, cx, at); }

  settleBackground(s, on, cx) { this.settleSession(ELSEWHERE_SETTLED, elsewhereKey(s), s, on, cx); }

  startDesktopReply(s, cx, text = "") {
    this.sel = `dk-${s.id}`;
    this.dkReplying = s.id;
    this.dkReplyState = s.state;
    this.dkReply.set_value(text || (this.dkDraft?.id === s.id ? this.dkDraft.text : ""));
    this.dkDraft = null;
    this.dkReply.focus();
    readyToSend().catch(() => null);
    cx.notify();
  }

  replyListed(id) {
    return this.desktopSessions().some((s) => s.id === id);
  }

  // A session Desktop no longer lists takes its field along, and the reply would keep holding the keyboard. Its next Reply
  // starts from what was typed.
  dropGoneReply(cx) {
    if (!this.dkReplying || this.replyListed(this.dkReplying)) return false;
    this.dkDraft = { id: this.dkReplying, text: this.dkReply.value() };
    this.endDesktopReply(cx);
    return true;
  }

  endDesktopReply(cx) {
    this.dkReplying = null;
    this.dkReply.blur?.();
    this.h.focus();
    cx.notify();
  }

  // Answers from a copy in a tab here. The tab opens from a process of its own (runtime/fork-desktop.mjs).
  sendDesktopReply(cx) {
    const gone = this.dropGoneReply(cx), s = (shared(DESKTOP) ?? []).find((x) => x.id === this.dkReplying), text = this.dkReply.value().trim();
    if (s && !text) return;
    if (!gone) this.endDesktopReply(cx);
    if (!s?.account) return notify({ title: "That session is no longer listed", body: "Nothing was sent.", level: "warning" });
    // What the session asks after this is new, however long the copy takes to start.
    const at = Date.now();
    this.dkSending.add(s.id);
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await runtimeSend({ action: "fork-desktop", name: s.project, account: s.account, sessionId: s.cli, cwd: s.cwd, title: s.title }, text, { timeout: 120000 });
      this.dkSending.delete(s.id);
      cx.notify();
      if (!r.told) notify(sendNotice(r, text));
      if (!r.error) { if (!r.blocked && !r.unconfirmed) this.settleDesktop(s, true, cx, at); }
      else if (!this.dkReplying && !this.replying && this.replyListed(s.id)) this.startDesktopReply(s, cx, text);
      else this.dkDraft = { id: s.id, text };
    });
  }

  // What a Desktop row can do, for its buttons, its keys and its keycaps alike. A copy goes on here only when the session's
  // transcript was found in one of your accounts.
  desktopActions(s, settled = false) {
    return {
      main: { id: `dk-open-${s.id}`, key: "o", label: "Desktop", tip: "Open in Claude Desktop", run: () => openDesktop(s.id), kind: s.state === "blocked" ? "go" : "outline" },
      actions: !s.account || this.dkSending.has(s.id) ? [] : [
        { id: `dk-pull-${s.id}`, key: "p", label: "Pull here", tip: "Continue in a tab here, from a copy", kind: "outline",
          run: (cx) => { if (pullDesktopSession(s.id)) this.settleDesktop(s, true, cx); } },
        { id: `dk-reply-${s.id}`, key: "r", label: "Reply", tip: "Answer in a tab here, from a copy", kind: "outline", run: (cx) => this.startDesktopReply(s, cx) },
        ...(claudeAccounts().length > 1 ? [{ id: `dk-fork-${s.id}`, key: "h", label: "Fork…", tip: "Continue a copy with another account", kind: "outline", run: () => openDesktopHandoff(s) }] : []),
      ],
      mark: this.markAction(s.id, settled, (on, cx) => this.settleDesktop(s, on, cx), "Addressed: hide until the session does something new",
        { on: "dk-settle", off: "dk-undo" }),
    };
  }

  backgroundActions(s, settled = false) {
    return {
      main: { id: `bg-open-${s.id}`, key: "o", label: "Open here", run: () => openBackgroundSession(s), kind: s.state === "blocked" ? "go" : "outline" },
      mark: this.markAction(s.id, settled, (on, cx) => this.settleBackground(s, on, cx), "Addressed: hide until the session does something new",
        { on: "bg-settle", off: "bg-undo" }),
    };
  }

  desktopCard(t, s, settled = false) {
    const asks = s.state === "blocked", named = s.title && s.title !== s.project ? s.title : null;
    const replying = this.dkReplying === s.id;
    return this.item(t, `dk-${s.id}`, {
      turn: asks ? "me" : "ready", done: settled, kind: "desktop", title: s.project, reason: s.needs || s.detail || (asks ? "asks you" : "ready for review"),
      tip: named, age: ago(s.at, true), status: this.dkSending.has(s.id) ? "Sending…" : null,
      lines: [
        named ? div().id(`dk-says-${s.id}`).truncate().text_size(11).text_color(t.muted).child(named) : null,
        s.said ? div().id(`dk-said-${s.id}`).text_size(11).text_color(t.foreground).child(s.said.length > 320 ? `${s.said.slice(0, 319)}…` : s.said) : null,
        // A click in the field must not reach the row, which would toggle it and take the focus.
        replying ? div().id(`dk-reply-field-${s.id}`).mt(2).h(28).px(8).flex().items_center().rounded(6).border_1()
          .border_color(t.accent).bg(t.background).on_click((_e, cx) => cx.stop_propagation()).child(Input.new(this.dkReply).h_full()) : null,
      ],
      ...this.desktopActions(s, settled),
    });
  }

  backgroundCard(t, s, settled = false) {
    const asks = s.state === "blocked", named = s.title && s.title !== s.project ? s.title : null;
    return this.item(t, `bg-${s.id}`, {
      turn: asks ? "me" : "ready", done: settled, kind: "agent", title: s.project, reason: s.needs || s.detail || (asks ? "asks you" : "ready for review"),
      tip: named, age: ago(s.at, true),
      lines: [named ? div().id(`bg-says-${s.id}`).truncate().text_size(11).text_color(t.muted).child(named) : null,
        s.said ? div().id(`bg-said-${s.id}`).text_size(11).text_color(t.foreground).child(s.said.length > 320 ? `${s.said.slice(0, 319)}…` : s.said) : null],
      ...this.backgroundActions(s, settled),
    });
  }
}
