// Claude Desktop and CLI background sessions in the Inbox: what asks you something or waits for your review. Mixed into Inbox.
import { div } from "gpui-kit";
import { shared, setShared } from "herdr";
import { DESKTOP, openDesktop } from "./desktop.js";
import { ELSEWHERE, openBackgroundSession } from "./elsewhere.js";
import { contextOfPath, inFocus } from "./context.js";
import { desktopKey, isSettled } from "./lib/desktop.js";
import { elsewhereKey, isElsewhereSettled } from "./lib/elsewhere.js";
import { ago } from "./lib/time.js";

const SETTLED = "relevo.desktop.settled";
const ELSEWHERE_SETTLED = "relevo.elsewhere.settled";
const SETTLE_ASK = "relevo.settle.ask";
const RANK = { blocked: 0, review: 1 };

export class DesktopViews {
  desktopSessions() {
    return (shared(DESKTOP) ?? []).filter((s) => s.state !== "working" && inFocus(contextOfPath(s.cwd)))
      .sort((a, b) => RANK[a.state] - RANK[b.state] || b.at - a.at);
  }

  backgroundSessions() {
    return (shared(ELSEWHERE) ?? []).filter((s) => s.background === true && s.state !== "working" && inFocus(contextOfPath(s.cwd)))
      .sort((a, b) => RANK[a.state] - RANK[b.state] || b.at - a.at);
  }

  // The agents list can't save, so it asks here. Taken once: an old ask would hide what the session did since.
  takeSettleAsk(cx) {
    const ask = shared(SETTLE_ASK);
    if (!ask) return;
    setShared(SETTLE_ASK, null);
    if (Date.now() - ask.at > 60000) return;
    if (ask.kind === "desktop") this.settleDesktop({ id: ask.id }, true, cx);
    else this.settleBackground({ id: ask.id }, true, cx);
  }

  // The agents and spaces lists leave settled sessions out too.
  publishSettled() {
    const ids = (shared(DESKTOP) ?? []).filter((s) => isSettled(s, this.addressed)).map((s) => s.id);
    if (JSON.stringify(shared(SETTLED) ?? []) !== JSON.stringify(ids)) setShared(SETTLED, ids);
    const bgIds = (shared(ELSEWHERE) ?? []).filter((s) => isElsewhereSettled(s, this.addressed)).map((s) => s.id);
    if (JSON.stringify(shared(ELSEWHERE_SETTLED) ?? []) !== JSON.stringify(bgIds)) setShared(ELSEWHERE_SETTLED, bgIds);
  }

  settleDesktop(s, on, cx) {
    const next = { ...this.addressed };
    if (on) next[desktopKey(s)] = Math.ceil(Date.now() / 1000);
    else delete next[desktopKey(s)];
    this.saveAddressed(next);
    this.publish();
    cx.notify();
  }

  settleBackground(s, on, cx) {
    const next = { ...this.addressed };
    if (on) next[elsewhereKey(s)] = Math.ceil(Date.now() / 1000);
    else delete next[elsewhereKey(s)];
    this.saveAddressed(next);
    this.publish();
    cx.notify();
  }

  // What a Desktop row can do, for its buttons, its keys and its keycaps alike.
  desktopActions(s, settled = false) {
    return {
      main: { id: `dk-open-${s.id}`, key: "o", label: "Desktop", tip: "Open in Claude Desktop", run: () => openDesktop(s.id), kind: s.state === "blocked" ? "go" : "outline" },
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
    return this.item(t, `dk-${s.id}`, {
      turn: asks ? "me" : "ready", done: settled, kind: "desktop", title: s.project, reason: s.needs || s.detail || (asks ? "asks you" : "ready for review"),
      tip: named, age: ago(s.at, true),
      lines: [named ? div().id(`dk-says-${s.id}`).truncate().text_size(11).text_color(t.muted).child(named) : null,
        s.said ? div().id(`dk-said-${s.id}`).text_size(11).text_color(t.foreground).child(s.said.length > 320 ? `${s.said.slice(0, 319)}…` : s.said) : null],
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
