// Claude Desktop and CLI background sessions in the Inbox: what asks you something or waits for your review. Mixed into Inbox.
import { div } from "gpui-kit";
import { Input } from "gpui-base";
import { home, notify, shared, setShared } from "herdr";
import { DESKTOP, openDesktop } from "./desktop.js";
import { ELSEWHERE, openBackgroundSession } from "./elsewhere.js";
import { accountFor, contextOfPath, inFocus } from "./context.js";
import { accountOf, forkResumeArgv, openInFolder, writePrivatePrompt } from "./accounts.js";
import { openDesktopHandoff } from "./handoff.js";
import { runtimeCommand } from "./runtime-cli.js";
import { desktopKey, isSettled } from "./lib/desktop.js";
import { SESSION_UUID, elsewhereKey, isElsewhereSettled } from "./lib/elsewhere.js";
import { ago } from "./lib/time.js";
import { taskBag } from "./lib/tasks.js";

// Each holds { session id: when it was settled }, so a session shows again once it does something later.
const SETTLED = "relevo.desktop.settled";
const ELSEWHERE_SETTLED = "relevo.elsewhere.settled";
const RANK = { blocked: 0, review: 1 };

// Opens a safe --fork-session Herdr tab for a Claude Desktop session and marks it settled.
export function pullDesktopSession(sessionOrId) {
  const target = typeof sessionOrId === "string" ? sessionOrId : sessionOrId?.id;
  if (!target) return false;
  const s = (shared(DESKTOP) ?? []).find((x) => x.id === target) ?? (typeof sessionOrId === "object" ? sessionOrId : null);
  if (!s || !SESSION_UUID.test(s.cli ?? "")) return false;
  const folder = s.cwd || home();
  const acct = s.account || accountFor(folder);
  const name = s.project || folder.split("/").pop() || "Desktop";
  openInFolder({
    name, folder, tab: `${(s.title || name).slice(0, 24)} · ${accountOf(acct).letter}`,
    argv: forkResumeArgv(acct, s.cli),
  });
  setShared("relevo.settle.ask", { kind: "desktop", id: s.id, at: Date.now() });
  return true;
}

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

  startDesktopReply(s, cx) {
    this.sel = `dk-${s.id}`;
    this.dkReplying = s.id;
    this.dkReply?.set_value("");
    this.dkReply?.focus();
    cx.notify();
  }

  sendDesktopReply(cx) {
    const id = this.dkReplying;
    const text = String(this.dkReply?.value() ?? "").trim();
    if (!id || !text) return;
    const s = (shared(DESKTOP) ?? []).find((x) => x.id === id);
    this.dkReplying = null;
    this.dkReply?.set_value("");
    this.dkReply?.blur?.();
    this.h?.focus();
    cx.notify();
    if (!s || !SESSION_UUID.test(s.cli ?? "")) return;
    const folder = s.cwd || home();
    const acct = s.account || accountFor(folder);
    cx.spawn(async (c) => {
      try {
        const promptFile = await writePrivatePrompt(text);
        const r = await runtimeCommand({
          action: "fork-desktop", account: acct, sessionId: s.cli,
          cwd: folder, project: s.project, title: s.title, promptFile,
        }, { timeout: 30000 });
        const out = JSON.parse(r?.stdout || "{}");
        if (r?.code !== 0 || !out.result?.ok) throw Error(out.error || r?.stderr || "Could not fork Desktop session");
        if (!taskBag(this).closed) this.settleDesktop(s, true, c);
        notify({ title: `Replied in Herdr · ${s.project}`, body: text, level: "success", timeout: 2500 });
      } catch (err) {
        notify({ title: `Could not reply to ${s.project}`, body: String(err?.message ?? err).slice(0, 120), level: "warning" });
      }
    });
  }

  // What a Desktop row can do: when the CLI transcript UUID is known, Pull / Reply / Fork work safely via --fork-session.
  desktopActions(s, settled = false) {
    const canBridge = SESSION_UUID.test(s.cli ?? "");
    const open = { id: `dk-open-${s.id}`, key: "o", label: "Desktop", tip: "Open in Claude Desktop", run: () => openDesktop(s.id), kind: s.state === "blocked" ? "go" : "outline" };
    const actions = [];
    if (canBridge) {
      actions.push({
        id: `dk-pull-${s.id}`, key: "p", label: "Pull here", kind: "outline",
        tip: "Fork into a Herdr tab (--resume --fork-session) and settle this row",
        run: (cx) => { if (pullDesktopSession(s)) this.settleDesktop(s, true, cx); },
      });
      actions.push({
        id: `dk-reply-${s.id}`, key: "r", label: "Reply", kind: "outline",
        tip: "Reply inline and continue in a forked Herdr tab",
        run: (cx) => this.startDesktopReply(s, cx),
      });
      if (s.transcript && s.account) {
        actions.push({
          id: `dk-fork-${s.id}`, key: "h", label: "Fork…", kind: "outline",
          tip: "Fork this Desktop conversation onto another Claude account",
          run: () => openDesktopHandoff(s),
        });
      }
    }
    return {
      main: open,
      actions,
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
      tip: named, age: ago(s.at, true),
      lines: [
        named ? div().id(`dk-says-${s.id}`).truncate().text_size(11).text_color(t.muted).child(named) : null,
        s.said ? div().id(`dk-said-${s.id}`).text_size(11).text_color(t.foreground).child(s.said.length > 320 ? `${s.said.slice(0, 319)}…` : s.said) : null,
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
