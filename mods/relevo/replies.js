import { div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import { exec, notify, props, agents, panes, home, readTextFile, writeTextFile, openOverlay, closeOverlay, shared } from "herdr";
import { theme } from "./lib/readable.js";
import * as config from "./config.js";
import { claudeAccounts, writePrivatePrompt } from "./accounts.js";
import { contextOfPath } from "./context.js";
import { button, grabFocus } from "./ui.js";
import { historySuggestions, rankReplies, recordUse, normal } from "./lib/replies.js";
import { cacheState, kTokens } from "./lib/pulse.js";
import { AGENT_CONTEXT } from "./usage-scan.js";
import { openHandoff } from "./handoff.js";
import { runtimeCommand } from "./runtime-cli.js";
import { taskBag } from "./lib/tasks.js";

// Older config.js files have no REPLIES; a missing named import would stop the whole mod.
export const DEFAULT_REPLIES = ["Continue", "Tested and it works: commit and push", "Fix all of it"];
export const replies = () => (Array.isArray(config.REPLIES) ? config.REPLIES : DEFAULT_REPLIES);

const nameOf = (a) => a.tab_name || a.space_name || a.address;
const USAGE = ".local/state/relevo/replies.json";
const HOUR = 3600e3;

// Only short single-line prompts from the recent 2 MiB tail reach the parser; history files run to megabytes.
const SHORT = 'for f; do [ -f "$f" ] && tail -c 2097152 "$f" | LC_ALL=C grep -E \'^\\{"display":"[^"\\\\/!\\[][^"\\\\]{1,160}",\'; done';
const suggested = new Map();
let openingRequest = 0;

// Per context, so a work prompt never shows on a personal agent; read at most once an hour.
async function suggestionsFor(cwd) {
  const context = contextOfPath(cwd), hit = suggested.get(context);
  if (hit && Date.now() - hit.at < HOUR) return hit.list;
  const files = [...new Set(claudeAccounts().map((a) => `${home()}/${a.claudeDir}/history.jsonl`))];
  const r = await exec("sh", ["-c", SHORT, "sh", ...files]);
  const list = historySuggestions(r.stdout ?? "", Date.now(), (project) => contextOfPath(project) === context);
  suggested.set(context, { at: Date.now(), list });
  return list;
}

async function readUsage() {
  const raw = await readTextFile(`${home()}/${USAGE}`).catch(() => null);
  try {
    return { raw, usage: JSON.parse(raw ?? "{}") ?? {} };
  } catch {
    return { raw, usage: {} };
  }
}

// Saved replies only: what you type stays out of the file. A lost race only loses one count.
async function countUse(text) {
  if (!replies().some((r) => normal(r) === normal(text))) return;
  const { raw, usage } = await readUsage();
  await writeTextFile(`${home()}/${USAGE}`, JSON.stringify(recordUse(usage, text, Date.now())), raw).catch(() => null);
}

export async function openReplies(address = agents().find((a) => a.focused)?.address) {
  const request = ++openingRequest;
  const a = agents().find((x) => x.address === address);
  if (!a) return notify({ title: "No agent in focus", level: "info", timeout: 2000 });
  const cwd = panes().find((p) => p.pane === a.pane)?.cwd ?? a.cwd;
  const context = contextOfPath(cwd);
  const [{ usage }, history] = await Promise.all([readUsage(), suggestionsFor(cwd).catch(() => [])]);
  // Optional history must not reopen an older recipient over a newer request.
  if (request !== openingRequest) return;
  const current = agents().find((x) => x.address === address);
  if (!current) return notify({ title: "Agent no longer available", body: "Open replies for a connected agent.", level: "info" });
  const currentCwd = panes().find((p) => p.pane === current.pane)?.cwd ?? current.cwd;
  if (contextOfPath(currentCwd) !== context) return notify({ title: "Agent context changed", body: "Open replies again to refresh the suggestions.", level: "info" });
  const list = rankReplies(replies(), usage, history, Date.now());
  const ctx = shared(AGENT_CONTEXT)?.[address] ?? null;
  const cold = cacheState(ctx, current.status).cold;
  openOverlay({
    mod: "relevo", kind: "dialog", width: 480, height: (cold ? 186 : 148) + 30 * Math.max(list.length, 5),
    props: { role: "quick-replies", address, name: nameOf(current), replies: list, coldContext: cold ? ctx.context : 0 },
  });
}

// Sends /clear then the message in one detached runtime process so closing the overlay never drops the message.
export async function clearAndSendTo(address, name, text) {
  const promptFile = await writePrivatePrompt(text);
  const r = await runtimeCommand({ action: "clear-and-send", address, promptFile }, { timeout: 35000 }).catch(() => null);
  let out = {};
  try { out = JSON.parse(r?.stdout || "{}"); } catch { /* handled below */ }
  if (r?.code !== 0 || !out.result?.ok) {
    notify({ title: `Could not clear & send to ${name}`, body: out.error || r?.stderr?.trim().split("\n")[0] || "Check the agent", level: "warning" });
    return false;
  }
  notify({ title: `Cleared & sent to ${name}`, body: text, level: "success", timeout: 2000 });
  await countUse(text);
  return true;
}

// Without --force, hc won't type into a question the agent is asking; a working agent queues the message.
export async function sendTo(address, name, text) {
  const r = await exec("hc", ["send", address, text]);
  if (r.code !== 0) {
    notify({ title: `Could not send to ${name}`, body: r.stderr.trim().split("\n")[0], level: "warning" });
    return false;
  }
  notify({ title: `Sent to ${name}`, body: text, level: "success", timeout: 2000 });
  await countUse(text);
  return true;
}

// The list holds the keyboard: ↑/↓ and Enter, or a reply's number. Typing moves to the field, which keeps the
// arrows for itself, so its Enter sends what was typed.
export class QuickReplies {
  init(_props, cx) {
    this.closed = false;
    this.sending = false;
    this.clearFirst = false;
    this.error = null;
    this.at = 0;
    this.h = cx.focus_handle();
    this.input = InputState.new({ value: "", placeholder: "Type to write a message" });
    this.input.on("change", (_e, cx) => cx.notify());
    this.input.on("submit", (_e, cx) => this.send(this.input.value().trim() || this.list()[this.at]?.text, cx));
    taskBag(this).track(grabFocus(this.h, cx, () => !this.closed && !this.sending && !this.input.value()));
  }

  close() {
    taskBag(this).cancelAll();
    if (this.closed) return;
    this.closed = true;
    this.h.release();
    this.input.release();
  }

  list() {
    return props()?.replies ?? replies().map((text) => ({ text }));
  }

  send(text, cx) {
    if (this.closed || !text || this.sending) return;
    const { address, name, overlay } = props();
    this.sending = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const sent = this.clearFirst ? await clearAndSendTo(address, name, text) : await sendTo(address, name, text);
        if (this.closed) return;
        if (sent) closeOverlay(overlay);
        else this.error = "Delivery not confirmed. Check the agent before sending again.";
      } catch {
        if (this.closed) return;
        this.error = "Delivery not confirmed. Check the agent before sending again.";
      }
      if (this.closed) return;
      this.sending = false;
      cx.notify();
    });
  }

  key(e, cx) {
    if (this.closed) return;
    const list = this.list().map((r) => r.text), n = list.length, held = e.modifiers?.platform || e.modifiers?.control || e.modifiers?.alt;
    if (e.key === "escape") return closeOverlay(props().overlay);
    if (this.sending || held) return;
    if ((e.key === "down" || e.key === "up") && n) this.at = (this.at + (e.key === "down" ? 1 : n - 1)) % n;
    else if (e.key === "enter") this.send(list[this.at], cx);
    else if (/^[1-9]$/.test(e.key) && !held && Number(e.key) <= n) this.send(list[Number(e.key) - 1], cx);
    else if (e.key === "tab") this.input.focus();
    else if (e.key_char && !held && e.key_char.trim()) {
      this.input.set_value(e.key_char);
      this.input.focus();
    } else return;
    cx.stop_propagation();
    cx.notify();
  }

  render() {
    const t = theme(), p = props(), typed = Boolean(this.input.value().trim()), cold = Number(p?.coldContext) > 0;
    return v_flex().id("quick-replies").size_full().p(12).gap(8)
      .bg(t.popover ?? t.surface).text_color(t.foreground).text_size(13)
      .child(div().text_size(11).text_color(t.dim).truncate().child(`To ${p?.name ?? ""}`))
      .when(cold, (el) => el.child(h_flex().id("reply-cache-guard").px(8).py(5).gap(6).items_center().rounded(6).bg(t.raised)
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.ansi3)
          .child(`Cache cold · ${kTokens(p.coldContext)} ctx`))
        .child(button(t, "reply-clear-first", this.clearFirst ? "✓ /clear first" : "↺ /clear first", (cx) => {
          this.clearFirst = !this.clearFirst;
          cx.notify();
        }, { size: "sm", kind: this.clearFirst ? "solid" : "outline", tip: "Run /clear and wait for idle before sending your reply" }))
        .child(button(t, "reply-compact-handoff", "Compact → new", () => {
          closeOverlay(p.overlay);
          openHandoff(p.address, "cache");
        }, { size: "sm", kind: "outline", tip: "Start a fresh agent from a concise handoff note" }))))
      .child(Input.new(this.input).id("reply-input").disabled(this.sending).h(32).px(10).items_center().rounded(6).border(1).border_color(t.accent).bg(t.background))
      .when(this.sending, (el) => el.child(div().id("reply-send-status").role("status").text_size(11).text_color(t.muted)
        .child(this.clearFirst ? "Clearing & sending…" : "Sending…")))
      .when(Boolean(this.error), (el) => el.child(div().id("reply-send-error").role("alert").text_size(11).text_color(t.blocked).child(this.error)))
      // Not around the field: its keys would reach this handler too.
      .child(v_flex().id("quick-replies-list").flex_none().track_focus(this.h).on_key_down((e, cx) => this.key(e, cx))
        .children(this.list().map(({ text, uses }, i) => h_flex().id(`reply-${i}`).h(30).px(8).gap(8).flex_none().items_center().rounded(6)
          .when(!this.sending, (el) => el.cursor_pointer())
          .when(i === this.at && !typed, (el) => el.bg(t.selected))
          .hover((s) => s.bg(t.hover))
          .when(Boolean(uses), (el) => el.tooltip(`From your history · ${uses} times`))
          .when(!this.sending, (el) => el.on_click((_e, cx) => this.send(text, cx)))
          .child(div().w(10).flex_none().text_size(11).text_color(t.dim).child(i < 9 ? String(i + 1) : ""))
          .child(div().flex_1().min_w(0).truncate().child(text)))));
  }
}
