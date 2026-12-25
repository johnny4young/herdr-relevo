// Claude Desktop and CLI background sessions in the Inbox: what asks you something or waits for your review. Mixed into Inbox.
import { div } from "gpui-kit";
import { shared, setShared } from "herdr";
import { DESKTOP, openDesktop } from "./desktop.js";
import { ELSEWHERE, openBackgroundSession } from "./elsewhere.js";
import { contextOfPath, inFocus } from "./context.js";
import { desktopKey, isSettled } from "./lib/desktop.js";
import { elsewhereKey, isElsewhereSettled } from "./lib/elsewhere.js";
import { ago } from "./lib/time.js";

// Each holds { session id: when it was settled }, so a session shows again once it does something later.
const SETTLED = "relevo.desktop.settled";
const ELSEWHERE_SETTLED = "relevo.elsewhere.settled";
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

  // The agents list settles a session in the shared marks, which work with Reviews off; here they join the saved ones.
  takeSettled() {
    if (!this.addressedRead) return false;
    const next = { ...this.addressed };
    for (const [key, keyOf] of [[SETTLED, desktopKey], [ELSEWHERE_SETTLED, elsewhereKey]]) {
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
    for (const [key, list, settled, keyOf] of [[SETTLED, DESKTOP, isSettled, desktopKey], [ELSEWHERE_SETTLED, ELSEWHERE, isElsewhereSettled, elsewhereKey]]) {
      const marks = Object.fromEntries((shared(list) ?? []).filter((s) => settled(s, this.addressed)).map((s) => [s.id, this.addressed[keyOf(s)]]));
      if (JSON.stringify(shared(key) ?? {}) !== JSON.stringify(marks)) setShared(key, marks);
    }
  }

  settleSession(shareKey, key, s, on, cx) {
    const next = { ...this.addressed };
    if (on) next[key] = Math.ceil(Date.now() / 1000);
    else {
      delete next[key];
      const { [s.id]: _gone, ...marks } = shared(shareKey) ?? {};
      setShared(shareKey, marks);
    }
    this.saveAddressed(next);
    this.publish();
    cx.notify();
  }

  settleDesktop(s, on, cx) { this.settleSession(SETTLED, desktopKey(s), s, on, cx); }

  settleBackground(s, on, cx) { this.settleSession(ELSEWHERE_SETTLED, elsewhereKey(s), s, on, cx); }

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
