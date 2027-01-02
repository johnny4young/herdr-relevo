// Waiting-agent prompt cards, numbered answers, notes and free-text replies. Mixed into Inbox.
import { div } from "gpui-kit";
import { h_flex, v_flex, Input } from "gpui-base";
import { agents, appHome, exec, home, notify, settings, shared, terminals, writeTextFile } from "herdr";
import { ago } from "./lib/time.js";
import { ASKS_DIR, ASK_REQ_DIR, ASK_ANS_DIR, ASK_SEEN_DIR, ASK_UI_ACTIVE, READ_ASKS_SCRIPT, WRITE_ASK_ANSWER_SCRIPT, TOUCH_ASK_FILE_SCRIPT,
  parseNotes, isAskFresh, singlePendingAsk, askMatchesPrompt, decisionForOption, buildHookDecision } from "./lib/asks.js";
import { SECRET_ASK_PREFIX, dropFolder, extractSecretAsks, isValidSecretName } from "./lib/secrets.js";
import {
  CLAIM_SCREEN_ANSWER_SCRIPT,
  GLANCE_SCREEN_ANS_DIR,
  GLANCE_SCREEN_ANSWER_MAX_AGE_MS,
  GLANCE_SCREEN_EVENT_TTL_MS,
  READ_SCREEN_ANSWERS_SCRIPT,
  REMOVE_SCREEN_ANSWER_SCRIPT,
  codexApprovalOptions,
  matchScreenAnswer,
  parseScreenAnswers,
} from "./lib/glance.js";
import { nodeBin } from "./runtime-cli.js";
import { readPrompt, samePrompt, sameChoicesBut, submitKeys, freeOption, moveKeys, reasonOf } from "./lib/prompt.js";
import { MCP_WAIT_REASON } from "./lib/elsewhere.js";
import { actionButton, button, checkbox, icon, keycap, litInRow } from "./ui.js";
import { readTerminalRows } from "./terminal-io.js";
import { taskBag } from "./lib/tasks.js";

const SETTLE_TRIES = 8;
const SEND_STALE = 20000;
const SCREEN_CONSUME_STALE = 15000;
const NEXT_FOR = 8000;
const ASK_LINES = 8;
const REASONS = "relevo.reasons";
const hc = (args) => exec("hc", args);

export class PromptViews {
  // Long lines wrap: a cut command could hide the part that matters.
  askBlock(t, ask, address) {
    const head = [ask.title, ask.about].filter(Boolean).join(" · "), key = `ask-${address}`;
    const more = this.expanded[key] ? 0 : ask.body.length - ASK_LINES;
    const mono = (el) => el.font_family(settings().font_family ?? "JetBrains Mono").text_size(11);
    return v_flex().gap(3)
      .when(Boolean(head), (el) => el.child(div().text_size(11).text_color(t.muted).child(head)))
      .when(ask.body.length > 0, (el) => el.child(mono(v_flex().min_w(0).px(8).py(5).rounded(6).bg(t.raised).text_color(t.foreground))
        .when(Boolean(ask.cut), (b) => b.child(div().text_color(t.dim).child("… starts above the screen")))
        .children((more > 0 ? ask.body.slice(0, ASK_LINES) : ask.body).map((l) => div().min_w(0).child(l)))
        .when(more > 0, (b) => b.child(div().id(`${key}-more`).cursor_pointer().text_color(t.accent)
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.expanded[key] = true;
            cx.notify();
          })
          .child(`+${more} more ${more === 1 ? "line" : "lines"}`)))));
  }

  // A waiting agent: its question, the command or plan it asks about, and its numbered answers stay in
  // sight, since answering without them is unsafe. A click answers (or checks, in a multiple choice).
  waitingCard(t, item) {
    const a = item.agent, p = item.prompt ?? { question: "", options: [] }, replying = this.replying === a.address;
    const free = this.prompts.get(a.address)?.free;
    const choice = (o) => h_flex().id(`answer-${a.address}-${o.n}`).h(24).px(6).gap(7).items_center().rounded(5)
      .cursor_pointer()
      .when(p.cursor === o.n, (el) => el.bg(t.selected)).map(litInRow(t))
      .tooltip(o.detail ? `${o.label} · ${o.detail}` : o.label)
      .accessibility_label(`${o.n}. ${o.label}${"checked" in o ? (o.checked ? ", checked" : ", not checked") : ""}`)
      .on_click((_e, cx) => {
        cx.stop_propagation();
        this.answer(a, o, cx, p);
      })
      .child(keycap(t, String(o.n)))
      .when("checked" in o, (el) => el.child(checkbox(t, o.checked)))
      .child(div().flex_none().max_w(200).truncate().text_size(13).text_color(t.foreground)
        .child(o.n === free && /^type something/i.test(o.label) ? "Type something…" : o.label))
      .when(Boolean(o.detail), (el) => el.child(
        div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(o.detail)));
    // The question shows whole below, so the row names only what kind of ask it is.
    const term = this.snap?.terms ? this.snap.terms.get(a.address) : terminals().find((k) => k.address === a.address);
    const short = shared(REASONS)?.[a.address] ?? (reasonOf(p, term?.report) || (item.mcpWait ? MCP_WAIT_REASON : ""));
    const kindOfAsk = p.question && short && p.question.startsWith(short.replace(/…$/, "")) ? (p.options.length ? "asks you to choose" : "waits for your reply") : short;
    return this.item(t, `in-${a.address}`, {
      turn: "me", kind: "agent", title: item.repo, reason: kindOfAsk, tip: a.tab_name || item.branch || null, open: true, machine: item.machine,
      age: ago(item.at, true), status: this.sending(a.address) ? "Answering…" : Date.now() - (this.nextAt.get(a.address) ?? 0) < NEXT_FOR ? "Next question" : null,
      ...this.localActions(item),
      lines: [
        p.ask ? this.askBlock(t, p.ask, a.address) : null,
        v_flex().children((p.question || "Waiting for you").split("\n").map((l) => div().min_w(0).text_size(13).text_color(t.foreground).child(l))),
        p.summary?.length ? v_flex().gap(3).py(4).px(8).rounded(6).bg(t.raised)
          .children(p.summary.map((s) => v_flex()
            .child(div().truncate().text_size(11).text_color(t.muted).child(s.question))
            .child(div().truncate().text_size(13).text_color(t.foreground).child(`→ ${s.answer || "(no answer)"}`)))) : null,
        p.options.length ? v_flex().gap(1).children(p.options.map(choice)) : null,
        p.preview ? div().px(8).py(5).rounded(6).border_1().border_color(t.border)
          .font_family(settings().font_family ?? "JetBrains Mono").text_size(11).text_color(t.muted)
          .children(p.preview.split("\n").slice(0, 8).map((l) => div().truncate().child(l || " "))) : null,
        this.notes.has(a.address) ? h_flex().gap(6).items_center().text_size(11).text_color(t.muted)
          .child(div().flex_1().min_w(0).truncate().child(`Note: ${this.notes.get(a.address)}`))
          .child(button(t, `note-clear-${a.address}`, [icon("x")], (cx) => {
            this.notes.delete(a.address);
            cx.notify();
          }, { size: "sm", inRow: true, tip: "Drop the note" })) : null,
        // A click in the field must not reach the row, which would toggle it and take the focus.
        replying ? div().id(`reply-field-${a.address}`).mt(2).h(28).px(8).flex().items_center().rounded(6).border_1()
          .border_color(t.accent).bg(t.background).on_click((_e, cx) => cx.stop_propagation()).child(Input.new(this.reply).h_full()) : null,
      ],
    });
  }

  secretAsks() {
    return extractSecretAsks(this.snap?.termsList ?? terminals());
  }

  async secretCli(...args) {
    // Herdr can carry the id of the terminal it was started from, which isn't this one's.
    return ["/usr/bin/env", ["-u", "HC_TERMINAL_ID", await nodeBin(), `${appHome()}/mods/relevo/runtime/secret-cli.mjs`, ...args]];
  }

  // Where the value would go, shown before it is typed: `scope`, or the one that is `taken`; `held` has one already.
  placeSecret(ask, cx) {
    const key = `${ask.address}:${ask.name}`, refuse = () => { this.activeSecretAsk = null; this.secretField?.blur?.(); };
    // Another machine's agent reads that machine's secrets, and its folder can be another repository's here.
    const error = ask.machine ? `Asked on ${ask.machine}, so save it there` : ask.cwd ? null : "Could not tell which folder it is for";
    this.secretPlace = { key, ...(error ? { error } : {}) };
    if (error) return refuse();
    cx?.spawn(async (cx) => {
      let place;
      try {
        const res = await exec(...await this.secretCli("where", ask.name, "--from-cwd", ask.cwd));
        place = res.code === 0 ? JSON.parse(res.stdout) : { error: res.stderr.trim().split("\n")[0] };
      } catch { /* told below */ }
      if (taskBag(this).closed || this.secretPlace?.key !== key) return;
      this.secretPlace = { key, ...(place ?? { error: "Could not tell which repository it is for" }) };
      if (!this.secretPlace.scope) refuse();
      cx.notify();
    });
  }

  saveSecretAsk(ask, cx) {
    const key = `${ask.address}:${ask.name}`;
    const value = String(this.secretField?.value() ?? "").trim();
    if (!value || this.savingSecret === key || !isValidSecretName(ask.name)) return;
    this.savingSecret = key;
    this.secretField.set_value("");
    this.secretField?.blur?.();
    this.h?.focus();
    cx?.notify();
    cx?.spawn(async (cx) => {
      let drop = null;
      try {
        // The scope the card showed goes along: the save stops if it isn't that one any more.
        const shown = this.secretPlace?.key === key ? this.secretPlace.scope : null;
        const command = await this.secretCli("set", ask.name, "--from-cwd", ask.cwd ?? "", ...(shown ? ["--scope", shown] : []));
        const mk = await exec("sh", ["-c", 'mkdir -p -m 700 "$1" && chmod 700 "$1" && mktemp -d "$1/ask.XXXXXX"', "sh", dropFolder(home())]);
        if (mk.code !== 0 || !mk.stdout.trim()) throw Error("Could not prepare secrets drop directory");
        drop = mk.stdout.trim();
        // The process that takes the value and removes its folder starts first, with no await before the write: a view
        // that closes can't come between them. The value never goes in argv or hc send.
        const saving = exec(command[0], [...command[1], "--value-folder", drop, "--clear-ask", ask.address]);
        saving.catch(() => null);
        await writeTextFile(`${drop}/value`, JSON.stringify(value), null);
        const res = await saving;
        if (res.code !== 0) throw Error((res.stderr || "Could not save secret").trim().split("\n")[0]);
        const scope = /\((.+)\)\s*$/.exec(res.stdout ?? "")?.[1];
        notify({ title: `Saved ${ask.name}`, body: `Stored in Keychain${scope ? ` (${scope})` : ""}; never sent to chat`, level: "success" });
        if (this.activeSecretAsk?.address === ask.address && this.activeSecretAsk?.name === ask.name) this.activeSecretAsk = null;
      } catch (e) {
        notify({ title: `Could not save ${ask.name}`, body: String(e?.message ?? e), level: "error" });
        // Where it goes may be what changed.
        if (!taskBag(this).closed && this.activeSecretAsk?.address === ask.address && this.activeSecretAsk?.name === ask.name) this.placeSecret(ask, cx);
      } finally {
        if (drop) await exec("rm", ["-rf", drop]).catch(() => null);
        this.savingSecret = null;
        if (!taskBag(this).closed) cx.notify();
      }
    });
  }

  dismissSecretAsk(ask, cx) {
    cx.spawn(async (cx) => {
      await hc(["label", ask.address, `${SECRET_ASK_PREFIX}${ask.name}=`]).catch(() => null);
      if (taskBag(this).closed) return;
      if (this.activeSecretAsk?.address === ask.address && this.activeSecretAsk?.name === ask.name) {
        this.secretField?.set_value("");
        this.secretField?.blur?.();
        this.activeSecretAsk = null;
      }
      cx.notify();
    });
  }

  secretCard(t, ask) {
    const key = `${ask.address}:${ask.name}`, saving = this.savingSecret === key;
    const editing = this.activeSecretAsk?.address === ask.address && this.activeSecretAsk?.name === ask.name;
    const enter = {
      id: `secret-enter-${key}`, label: "Enter secret", kind: "solid", disabled: Boolean(this.savingSecret),
      run: (cx) => {
        this.activeSecretAsk = ask;
        this.secretField?.set_value("");
        this.placeSecret(ask, cx);
        cx.notify();
        taskBag(this).replace("secret-focus", cx.timer?.after?.(30, () => {
          if (!taskBag(this).closed && this.activeSecretAsk === ask) this.secretField?.focus();
        }));
      },
    };
    const place = this.secretPlace?.key === key ? this.secretPlace : {}, named = (scope) => scope.replace(/^repo:/, "");
    const save = { id: `secret-save-${key}`, label: saving ? "Saving…" : "Save to Keychain", kind: "solid", disabled: saving || !place.scope, run: (cx) => this.saveSecretAsk(ask, cx) };
    const dismiss = { id: `secret-dismiss-${key}`, label: "Dismiss", kind: "ghost", disabled: saving, run: (cx) => this.dismissSecretAsk(ask, cx) };
    const link = place.link ? { id: `secret-link-${key}`, label: "Copy link command", kind: "ghost", run: (cx) => {
      cx.write_to_clipboard(place.link);
      notify({ title: "Copied link command", body: "Run it in a terminal outside your agents", level: "info", timeout: 3000 });
    } } : null;
    const main = editing ? save : enter;
    const words = place.error ?? (place.taken ? `${named(place.taken)} is already in use${place.by.length ? ` by ${place.by.join(", ")}` : ""}`
      : place.held ? `${named(place.held)} already has it, but isn't linked to this repository` : null);
    return this.item(t, `secret-${ask.address}-${ask.name}`, {
      turn: "me", kind: "agent", title: ask.name, reason: "secret requested", tip: ask.why, open: true,
      main, actions: [main, dismiss],
      lines: [
        div().min_w(0).text_size(13).text_color(t.foreground).child(ask.why),
        words ? h_flex().gap(8).items_center().min_w(0).child(div().flex_1().min_w(0).text_size(13).text_color(t.blocked).child(words))
          .when(Boolean(link), (e) => e.child(actionButton(t, link))) : null,
        editing && this.secretField ? div().id(`secret-field-${key}`).mt(2).h(28).px(8).flex().items_center().rounded(6).border_1()
          .border_color(t.accent).bg(t.background).on_click((_e, c) => c.stop_propagation()).child(Input.new(this.secretField).h_full()) : null,
        editing && place.scope ? div().min_w(0).text_size(11).text_color(t.muted).child(`For ${named(place.scope)}`) : null,
      ],
    });
  }

  answer(a, option, cx, seen) {
    if (option.n === this.prompts.get(a.address)?.free) return this.startReply(a, option.n, cx, "reply", seen);
    this.sendOnce(a.address, seen, cx, async ({ prompt: p, free }) => {
      const hookAsk = this.hookAsks?.get(a.address);
      const note = this.notes.get(a.address) ?? "";
      const decision = !p.multi && isAskFresh(hookAsk) && askMatchesPrompt(hookAsk, p) ? decisionForOption(hookAsk, option.label, note) : null;
      if (decision && await this.answerViaHook(a, hookAsk, decision, option.label, cx)) return;
      if (!p.multi) return this.press(a, [...moveKeys(p, option.n), "enter"], option.label, cx);
      const leave = p.cursor != null && p.cursor === free ? ["up"] : [];
      return this.press(a, [...leave, String(option.n)], option.label, cx);
    }, seen?.multi);
  }

  async answerViaHook(a, hookAsk, decision, label, cx) {
    const before = this.prompts.get(a.address)?.prompt;
    const payload = JSON.stringify(buildHookDecision({ provider: hookAsk.provider, ...decision }));
    const reqPath = `${home()}/${ASK_REQ_DIR}/${hookAsk.id}.json`;
    const ansDir = `${home()}/${ASK_ANS_DIR}`, ansPath = `${ansDir}/${hookAsk.id}.json`;
    const r = await exec("sh", ["-c", WRITE_ASK_ANSWER_SCRIPT, "sh", ansDir, ansPath, payload, reqPath, String(hookAsk.pid)])
      .catch(() => ({ code: 1 }));
    this.hookAsks?.delete(a.address);
    if (r.code !== 0) return false;
    if (decision.message) this.notes.delete(a.address);
    await this.settle(a.address, before, cx);
    const after = this.prompts.get(a.address)?.prompt;
    // Once ans/<id>.json was written to a live responder, never fall back to keypresses (Enter could hit the next prompt).
    if (before && after && samePrompt(before, after)) {
      notify({ title: "Hook answer pending", body: "Check the agent's terminal before answering again.", level: "warning" });
      cx.notify();
      return true;
    }
    cx.notify();
    await this.sendNote(a);
    notify({ title: `Answered ${a.tab_name || a.address}`, body: label, level: "success", timeout: 2000 });
    this.scanLocal(cx);
    return true;
  }

  submit(a, seen, cx) {
    this.sendOnce(a.address, seen, cx, async ({ prompt, free }) => {
      const leave = prompt.cursor != null && prompt.cursor === free ? ["up"] : [];
      const from = leave.length ? { ...prompt, cursor: prompt.cursor - 1 } : prompt;
      return this.press(a, [...leave, ...submitKeys(from)], "Submitted", cx);
    });
  }

  sending(address) {
    const held = this.answering.get(address);
    return held && Date.now() - held.at <= SEND_STALE ? held : null;
  }

  sendOnce(address, seen, cx, send, queue = false) {
    const busy = this.sending(address)?.turn;
    if (busy && !queue) return;
    let done;
    const turn = new Promise((resolve) => { done = resolve; });
    const mine = { turn, at: Date.now() };
    this.answering.set(address, mine);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await busy;
        if (await this.stillAsking(address, seen, cx)) await send(this.prompts.get(address), cx);
      } finally {
        if (this.answering.get(address) === mine) this.answering.delete(address);
        done();
        if (!taskBag(this).closed) cx.notify();
      }
    });
  }

  async stillAsking(address, seen, cx) {
    if (!await this.rereadPrompt(address)) {
      notify({ title: "Could not read the agent's screen", body: "Nothing was sent.", level: "warning" });
      return false;
    }
    const now = this.prompts.get(address).prompt;
    const live = agents().find((a) => a.address === address)?.status === "blocked";
    if (live && (seen ? samePrompt(seen, now) : !now.options.length && !now.unparsed)) return true;
    notify({ title: "The question changed", body: "Nothing was sent. Read the card and answer again.", level: "warning" });
    cx.notify();
    return false;
  }

  async settle(address, before, cx) {
    for (let i = 0; i < SETTLE_TRIES; i++) {
      await cx.sleep(250);
      await this.rereadPrompt(address);
      const now = this.prompts.get(address)?.prompt;
      if (!before?.options.length || before.multi || !now || !samePrompt(before, now)) return;
    }
  }

  async press(a, keys, label, cx, { withNote = true } = {}) {
    const before = this.prompts.get(a.address)?.prompt;
    const r = await hc(["keys", a.address, ...keys]);
    if (r.code !== 0) {
      notify({ title: "Could not answer", body: r.stderr.trim().split("\n")[0], level: "warning" });
      return false;
    }
    await this.settle(a.address, before, cx);
    const after = this.prompts.get(a.address)?.prompt;
    if (after?.options.length && before && !samePrompt(before, after)) this.nextAt.set(a.address, Date.now());
    cx.notify();
    if (withNote) await this.sendNote(a);
    if (!this.prompts.get(a.address)?.prompt.multi) {
      notify({ title: `Answered ${a.tab_name || a.address}`, body: label, level: "success", timeout: 2000 });
    }
    this.scanLocal(cx);
    return true;
  }

  recordGlanceScreenEvent(event) {
    const now = Date.now();
    const list = (this.glanceScreenEvents ?? []).filter(
      (e) => e && Number.isFinite(e.at) && now - e.at < GLANCE_SCREEN_EVENT_TTL_MS && e.key !== event.key,
    );
    list.unshift({ ...event, at: event.at ?? now });
    this.glanceScreenEvents = list.slice(0, 6);
  }

  async removeScreenAnswerFile(file) {
    const r = await exec("sh", ["-c", REMOVE_SCREEN_ANSWER_SCRIPT, "sh", `${home()}/${GLANCE_SCREEN_ANS_DIR}`, file]).catch(() => ({ code: 1 }));
    return r?.code === 0;
  }

  // Atomically claims <askId>.json -> <askId>.claimed before sending keys so retries hit 409 and failed moves never press.
  async claimScreenAnswerFile(ans) {
    if (!ans?.file || !ans?.askId) return false;
    const r = await exec(
      "sh",
      ["-c", CLAIM_SCREEN_ANSWER_SCRIPT, "sh", `${home()}/${GLANCE_SCREEN_ANS_DIR}`, ans.file, `${ans.askId}.claimed`],
    ).catch(() => ({ code: 1 }));
    return r?.code === 0;
  }

  discardStaleScreenAnswer(ans, reason, cx) {
    const body = reason === "hash-mismatch"
      ? `Prompt changed on ${ans.terminal}; nothing was sent`
      : reason === "expired"
        ? `Remote answer expired for ${ans.terminal}; nothing was sent`
        : reason === "unreadable"
          ? `Could not read screen for ${ans.terminal}; nothing was sent`
          : `Prompt cleared on ${ans.terminal}; nothing was sent`;
    this.recordGlanceScreenEvent({
      key: `screen-answer:ignored:${ans.askId}`,
      title: "Ignored stale remote answer",
      body,
      alert: true,
    });
    notify({ title: "Ignored stale remote answer", body, level: "warning" });
    this.publish?.();
    cx?.notify?.();
  }

  // Re-reads the live terminal screen and verifies the prompt hash before pressing any single-turn Codex option.
  async applyScreenAnswer(ans, cx) {
    if (!ans?.valid) {
      if (ans?.file) await this.removeScreenAnswerFile(ans.file);
      return false;
    }
    const now = Date.now();
    if (!Number.isFinite(ans.at) || ans.at > now + 60_000 || now - ans.at > GLANCE_SCREEN_ANSWER_MAX_AGE_MS) {
      if (await this.claimScreenAnswerFile(ans)) this.discardStaleScreenAnswer(ans, "expired", cx);
      return false;
    }
    if (this.sending(ans.terminal)) return false;

    const agent = agents().find((a) => a.address === ans.terminal);
    if (!agent || agent.status !== "blocked") {
      if (await this.claimScreenAnswerFile(ans)) this.discardStaleScreenAnswer(ans, "prompt-gone", cx);
      return false;
    }

    let done;
    const turn = new Promise((resolve) => { done = resolve; });
    const mine = { turn, at: Date.now() };
    this.answering.set(ans.terminal, mine);
    cx?.notify?.();
    try {
      // Claimed before the read so nothing runs between the hash check and the key.
      if (!await this.claimScreenAnswerFile(ans)) return false;
      const readOk = await this.rereadPrompt(ans.terminal);
      const livePrompt = readOk ? this.prompts.get(ans.terminal)?.prompt : null;
      const liveAgent = agents().find((a) => a.address === ans.terminal);
      if (!readOk) {
        await this.removeScreenAnswerFile(`${ans.askId}.claimed`);
        this.discardStaleScreenAnswer(ans, "unreadable", cx);
        return false;
      }
      const matched = livePrompt && liveAgent?.status === "blocked" ? matchScreenAnswer(ans, livePrompt) : { ok: false, reason: "prompt-gone" };
      if (!matched.ok) {
        this.discardStaleScreenAnswer(ans, matched.reason, cx);
        return false;
      }

      const ok = await this.press(liveAgent, matched.keys, matched.option.label, cx, { withNote: false });
      if (!ok) {
        await this.removeScreenAnswerFile(`${ans.askId}.claimed`);
        this.recordGlanceScreenEvent({
          key: `screen-answer:failed:${ans.askId}`,
          title: "Could not send remote answer",
          body: `Failed to send keystrokes to ${ans.terminal}`,
          alert: true,
        });
        this.publish?.();
        return false;
      }
      return true;
    } finally {
      if (this.answering.get(ans.terminal) === mine) this.answering.delete(ans.terminal);
      done();
      cx?.notify?.();
    }
  }

  consumeScreenAnswers(cx) {
    // With Codex approvals off, an answer file someone planted is never read, so no key is pressed.
    if (!this.glance?.codexApprovals?.()) return;
    const now = Date.now();
    if (this.consumingScreenAns && now - (this.consumingScreenAnsAt ?? 0) < SCREEN_CONSUME_STALE) return;
    this.consumingScreenAns = true;
    this.consumingScreenAnsAt = now;
    try {
      cx.spawn(async (cx) => {
        try {
          const r = await exec("sh", ["-c", READ_SCREEN_ANSWERS_SCRIPT, "sh", `${home()}/${GLANCE_SCREEN_ANS_DIR}`]).catch(() => null);
          const pending = parseScreenAnswers(r?.stdout ?? "");
          for (const ans of pending) {
            await this.applyScreenAnswer(ans, cx);
          }
        } finally {
          this.consumingScreenAns = false;
        }
      });
    } catch {
      this.consumingScreenAns = false;
    }
  }

  async sendNote(a) {
    const note = this.notes.get(a.address);
    const now = this.prompts.get(a.address)?.prompt;
    if (!note || now?.options.length || now?.unparsed) return;
    this.notes.delete(a.address);
    const r = await hc(["send", a.address, `Note on my last answer: ${note}`]);
    if (r.code !== 0) notify({ title: "Could not send the note", body: r.stderr.trim().split("\n")[0], level: "warning" });
  }

  touchAskActive() {
    const now = Date.now();
    if (now - (this.askActiveAt ?? 0) < 10000) return;
    this.askActiveAt = now;
    exec("sh", ["-c", TOUCH_ASK_FILE_SCRIPT, "sh", `${home()}/${ASK_UI_ACTIVE}`]).catch(() => {});
  }

  async readHookAsk(address, prompt) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(address)) return null;
    const r = await exec("sh", ["-c", READ_ASKS_SCRIPT, "sh", `${home()}/${ASK_REQ_DIR}`, address]).catch(() => null);
    const candidate = singlePendingAsk(r?.stdout ?? "", address);
    const ask = candidate && prompt?.options?.length && askMatchesPrompt(candidate, prompt) ? candidate : null;
    this.hookAsks ??= new Map();
    if (ask) {
      this.hookAsks.set(address, ask);
      exec("sh", ["-c", TOUCH_ASK_FILE_SCRIPT, "sh", `${home()}/${ASK_SEEN_DIR}/${ask.id}`]).catch(() => {});
    } else {
      this.hookAsks.delete(address);
    }
    return ask;
  }

  async promptOf(address, screen) {
    this.touchAskActive();
    let prompt = readPrompt(screen);
    if (!/^[A-Za-z0-9_-]+$/.test(address)) return prompt;
    if (prompt.ask?.cut) {
      const [state, notes] = await Promise.all([hc(["get", address, "--json"]),
        exec("sh", ["-c", 'cat "$1"/*.json 2>/dev/null', "sh", `${home()}/${ASKS_DIR}/${address}`])]);
      let since = null;
      try { since = JSON.parse(state.stdout).status_ms / 1000; } catch { /* unknown: nothing is filled */ }
      prompt = readPrompt(screen, parseNotes(notes.stdout, address), since);
    }
    // Herdr's time the agent became blocked tells a repeat of the same command from the one a remote answer was for.
    if (this.glance && codexApprovalOptions(prompt)) {
      try { prompt.blockedAt = JSON.parse((await hc(["get", address, "--json"])).stdout).status_ms; } catch { /* unbound: not answerable remotely */ }
    }
    await this.readHookAsk(address, prompt);
    return prompt;
  }

  async rereadPrompt(address) {
    let screen = readTerminalRows(address, 0);
    if (screen === null) {
      const r = await hc(["read", address, "--lines", "0"]);
      if (r.code !== 0 || !r.stdout.trim()) return false;
      screen = r.stdout;
    }
    const was = this.prompts.get(address);
    const prompt = await this.promptOf(address, screen);
    this.prompts.set(address, { since: was?.since, prompt, free: freeOption(prompt, was?.free) });
    for (const i of this.local) if (i.agent.address === address) i.prompt = this.prompts.get(address).prompt;
    return true;
  }

  startReply(a, key, cx, mode = "reply", seen = null) {
    this.replying = a.address;
    this.replyKey = key;
    this.replyMode = mode;
    this.replySeen = seen;
    this.reply.set_value("");
    this.reply.focus();
    cx.notify();
  }

  sendReply(cx) {
    const text = this.reply.value().trim(), address = this.replying, key = this.replyKey, mode = this.replyMode;
    const seen = this.replySeen;
    if (mode !== "note" && text && this.sending(address)) {
      notify({ title: "Still answering this agent", body: "Nothing was sent. Try again in a moment.", level: "warning" });
      return;
    }
    this.replying = null;
    this.replyKey = null;
    this.replyMode = null;
    this.reply?.blur?.();
    this.h?.focus();
    if (mode === "note" && address) {
      if (text) this.notes.set(address, text);
      return cx.notify();
    }
    cx.notify();
    if (!text || !address) return;
    this.sendOnce(address, seen, cx, async ({ prompt: p }, cx) => {
      const failed = (r) => {
        if (!r || r.code === 0) return false;
        notify({ title: "Could not reply", body: r.stderr.trim().split("\n")[0], level: "warning" });
        return true;
      };
      const keys = (list) => (list.length ? hc(["keys", address, ...list]) : null);
      const moved = key && p?.multi ? await keys(moveKeys(p, key)) : key && p?.cursor !== key ? await keys([String(key)]) : null;
      if (failed(moved)) return;
      if (failed(await hc(["send", "--force", "--", address, text]))) return;
      if (key && p?.multi) {
        await cx.sleep(250);
        await this.rereadPrompt(address);
        const now = this.prompts.get(address)?.prompt;
        if (now && sameChoicesBut(key, p, now)) await keys(now.options.find((o) => o.n === key)?.checked ? ["up"] : ["up", String(key)]);
      }
      await this.settle(address, p, cx);
      cx.notify();
      this.scanLocal(cx);
    });
  }
}
