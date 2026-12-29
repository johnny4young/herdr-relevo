import { div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import { exec, appHome, props, openOverlay, closeOverlay, layout, run, readTextFile } from "herdr";
import { theme } from "./lib/readable.js";
import * as config from "./config.js";
import { WRITE_SCRIPT, QUOTA_POLLING_MODES, configuredQuotaPolling, configuredQuotaStrategy, aboutLine, renderConfig, validate, slug, parseList, isHex } from "./lib/settings.js";
import { agentAccounts, chip, codexOn, loadClaudeQuotas } from "./accounts.js";
import { readCodexHealth } from "./codex-health.js";
import { quotaPollingMode } from "./quota.js";
import { claudeInstructionRow, summarizeDiagnostics } from "./lib/diagnostics.js";
import { taskBag } from "./lib/tasks.js";
import { nodeBin, readRunState } from "./runtime-cli.js";
import { readClaudeInstructions, startDismissClaudeInstructions, startShareClaudeInstructions } from "./claude-instructions.js";
import { loadConfiguredReviewRules } from "./review-rules.js";
import { DEFAULT_DEEP_REVIEW, MAX_REVIEWERS, effortsFor, modelForAccountChange, speedsFor } from "./lib/deep-setup.js";
import { PROVIDERS, providerOf } from "./lib/providers.js";
import { replies } from "./replies.js";
import { button, dialogHeader, grabFocus, icon, overlayHeight, spinner, surface, titleText } from "./ui.js";
import { PANELS, PANELS_FILE, findNode, panelCommands, panelShown, panelsText } from "./lib/panels.js";

const COLORS = ["ansi2", "ansi4", "ansi5", "ansi6", "ansi3", "ansi1"];
const COLS = { label: 104, letter: 40, dir: 116, color: 76, ctxLabel: 140, model: 150 };

const RELEASES = "johnny4young/herdr-relevo";

// Each read is best effort: a missing manifest, Herdr or network only leaves its part out.
async function installedVersions() {
  const version = (out) => /\d+\.\d+\.\d+\S*/.exec(out ?? "")?.[0] ?? null;
  const [manifest, herdr, latest] = await Promise.all([
    readTextFile(`${appHome()}/relevo-install/installed.json`).then((raw) => JSON.parse(raw ?? "null")?.version ?? null).catch(() => null),
    exec("herdr-app", ["--version"]).then((r) => version(r.stdout)).catch(() => null),
    exec("gh", ["release", "view", "-R", RELEASES, "--json", "tagName", "-q", ".tagName"]).then((r) => r.code === 0 ? version(r.stdout) : null).catch(() => null),
  ]);
  return { relevo: manifest, herdr, latest };
}

export function openSettings() {
  openOverlay({ mod: "relevo", kind: "dialog", width: 800, height: overlayHeight(700, 0.85), props: { role: "settings" } });
}

const text = (state) => state.value().trim();

// Writes config.js: its values are read at import time, and saving any file reloads the mod.
export class Settings {
  init(p, cx) {
    const cfg = Array.isArray(p?.config?.ACCOUNTS) && p.config.CODEX ? p.config : config;
    this.cfg = cfg;
    this.seq = 0;
    this.states = new Set();
    this.errors = [];
    this.accounts = (cfg.ACCOUNTS ?? []).map((a) => this.accountRow(a));
    this.codex = this.input(cfg.CODEX.launcher, "codex");
    this.useCodex = cfg.USE_CODEX !== false;
    this.clis = (cfg.OTHER_CLIS ?? []).map((a) => ({ orig: a, on: a.on !== false, inputs: { launcher: this.input(a.launcher, PROVIDERS[a.provider]?.bin ?? "") } }));
    this.ignored = [...(cfg.IGNORED_CLIS ?? [])];
    this.contexts = (cfg.CONTEXTS ?? []).map((c) => this.contextRow(c));
    this.fallback = this.input((cfg.FALLBACK ?? []).join(", "), "personal, work");
    this.reposRoot = this.input(cfg.REPOS_ROOT, "code");
    this.backupsRoot = this.input(cfg.BACKUPS_ROOT ?? "relevo-backups", "relevo-backups");
    const skills = cfg.SKILLS ?? {};
    this.skills = Object.fromEntries(["review", "fix", "comments", "conflicts"].map((k) => [k, this.input(skills[k] ?? "", k === "conflicts" ? "built-in prompt" : k)]));
    this.replies = replies().map((r) => this.replyRow(r));
    this.reviewOwners = this.input((cfg.REVIEW_OWNERS ?? ["@me"]).join(", "), "@me, your-org");
    this.quotaPolling = configuredQuotaPolling(cfg);
    this.quotaStrategy = configuredQuotaStrategy(cfg);
    this.deep = (cfg.DEEP_REVIEW ?? DEFAULT_DEEP_REVIEW).map((r) => this.deepRow(r));
    // Only in a layout that has Relevo's blocks; elsewhere there is nothing to show or hide.
    const tree = layout();
    this.panels = PANELS.every((p) => p.nodes.every((id) => findNode(tree, id)))
      ? Object.fromEntries(PANELS.map((p) => [p.key, panelShown(tree, p)])) : null;
    this.closed = false;
    this.about = null;
    this.health = null;
    this.healthBusy = false;
    this.healthGen = 0;
    this.nodePath = "node";
    this.instructionPreview = null;
    this.instructionBusy = null;
    this.instructionError = null;
    this.instructionNotice = null;
    this.showDismissedInstructions = false;
    this.h = cx.focus_handle?.() ?? null;
    if (this.h) taskBag(this).track(grabFocus(this.h, cx, () => !this.closed));
    taskBag(this).track(cx.spawn(async (cx) => {
      this.about = aboutLine(await installedVersions());
      if (!this.closed && !taskBag(this).closed) cx.notify();
    }));
    this.loadHealth(cx);
  }

  loadHealth(cx, { force = false } = {}) {
    if ((!force && this.healthBusy) || this.closed || taskBag(this).closed) return;
    const gen = ++this.healthGen;
    this.healthBusy = true;
    cx.notify();
    taskBag(this).replace("health", cx.spawn(async (cx) => {
      try {
        const hookPath = `${appHome()}/mods/relevo/hooks/relevo-labels.sh`;
        const rulesSource = this.cfg.REVIEW_RULES_SOURCE ?? null;
        const [git, ghAuth, hc, hook, rawState, quotas, rules, codex, claudeInstructions] = await Promise.all([
          exec("git", ["--version"], { timeout: 4000 }).catch(() => ({ code: 1 })),
          exec("gh", ["auth", "status"], { timeout: 5000 }).catch(() => ({ code: 1 })),
          exec("hc", ["--version"], { timeout: 4000 }).catch(() => ({ code: 1 })),
          exec("bash", [hookPath, "--check"], { timeout: 5000 }).catch(() => null),
          readRunState().catch(() => null),
          loadClaudeQuotas().catch(() => ({})),
          rulesSource ? loadConfiguredReviewRules({ source: rulesSource }) : null,
          codexOn() ? readCodexHealth().catch(() => null) : null,
          readClaudeInstructions(this.cfg.ACCOUNTS).catch(() => null),
          nodeBin().then((p) => { this.nodePath = p; }).catch(() => null),
        ]);
        if (this.closed || taskBag(this).closed || gen !== this.healthGen) return;
        let state = null;
        try { state = rawState ? JSON.parse(rawState) : null; } catch { state = null; }
        this.health = summarizeDiagnostics({
          git, ghAuth, hc, hook, state, quotas, accounts: agentAccounts(),
          quotaMode: quotaPollingMode(this.cfg), repoRuns: this.cfg.REPO_RUNS, rules, codex, claudeInstructions,
        });
        if (this.instructionPreview) {
          const previewItem = this.health.find((row) => row.claudeInstruction?.key === this.instructionPreview)?.claudeInstruction;
          if (!previewItem || previewItem.ok || !previewItem.canApply) this.instructionPreview = null;
        }
        if (!this.health.some((row) => row.claudeInstruction?.dismissed)) this.showDismissedInstructions = false;
      } finally {
        if (gen === this.healthGen) {
          this.healthBusy = false;
          if (!this.closed && !taskBag(this).closed) cx.notify();
        }
      }
    }));
  }

  cancelPendingHealth() {
    this.healthGen += 1;
    this.healthBusy = false;
    taskBag(this).replace("health", null);
  }

  patchInstructionRow(status) {
    if (!status || !Array.isArray(this.health)) return;
    const next = claudeInstructionRow(status);
    const idx = this.health.findIndex((row) => row.id === next.id);
    if (idx >= 0) this.health[idx] = next;
    if (!this.health.some((row) => row.claudeInstruction?.dismissed)) this.showDismissedInstructions = false;
  }

  toggleInstructionPreview(key, cx) {
    this.instructionError = null;
    this.instructionPreview = this.instructionPreview === key ? null : key;
    cx.notify();
  }

  applyClaudeInstructions(item, cx) {
    if (this.instructionBusy || this.closed || taskBag(this).closed) return;
    this.cancelPendingHealth();
    const req = startShareClaudeInstructions(this.nodePath, item, (item.changes ?? []).map((c) => c.kind));
    this.instructionBusy = item.key;
    this.instructionError = null;
    cx.notify();
    taskBag(this).track(cx.spawn(async (cx) => {
      try {
        const res = await req;
        if (this.closed || taskBag(this).closed) return;
        if (res?.status) this.patchInstructionRow(res.status);
        if (res?.changed) {
          this.instructionError = { key: item.key, message: "Files changed on disk — review updated changes before applying" };
        } else if (!res?.ok) {
          const msg = res?.error || "Could not update Claude instructions";
          this.instructionError = { key: item.key, message: res?.backup ? `${msg} (backup saved: ${res.backup})` : msg };
        } else {
          this.instructionPreview = null;
          this.instructionNotice = res.backup
            ? { key: item.key, message: `Updated · backup saved at ${res.backup}` }
            : { key: item.key, message: "Updated" };
        }
      } catch (err) {
        if (!this.closed && !taskBag(this).closed) {
          this.instructionError = { key: item.key, message: String(err?.message ?? err) };
        }
      } finally {
        this.instructionBusy = null;
        if (!this.closed && !taskBag(this).closed) this.loadHealth(cx, { force: true });
      }
    }));
  }

  setInstructionDismissed(item, dismissed, cx) {
    if (this.instructionBusy || this.closed || taskBag(this).closed) return;
    this.cancelPendingHealth();
    const prev = item.dismissed;
    const prevShow = this.showDismissedInstructions;
    const req = startDismissClaudeInstructions(this.nodePath, item.claudeDir, dismissed);
    this.instructionBusy = item.key;
    this.instructionError = null;
    item.dismissed = dismissed;
    if (dismissed && this.instructionPreview === item.key) this.instructionPreview = null;
    if (!dismissed && !(this.health ?? []).some((row) => row.claudeInstruction?.dismissed)) this.showDismissedInstructions = false;
    cx.notify();
    taskBag(this).track(cx.spawn(async (cx) => {
      try {
        const res = await req;
        if (this.closed || taskBag(this).closed) return;
        if (!res?.ok) {
          item.dismissed = prev;
          this.showDismissedInstructions = prevShow;
          this.instructionError = { key: item.key, message: res?.error || "Could not save dismissal" };
        }
      } catch (err) {
        if (!this.closed && !taskBag(this).closed) {
          item.dismissed = prev;
          this.showDismissedInstructions = prevShow;
          this.instructionError = { key: item.key, message: String(err?.message ?? err) };
        }
      } finally {
        this.instructionBusy = null;
        if (!this.closed && !taskBag(this).closed) this.loadHealth(cx, { force: true });
      }
    }));
  }

  healthRowView(t, item) {
    const top = h_flex().gap(8).items_center().text_size(13)
      .child(div().size(8).flex_none().rounded(4).bg(item.status === "ok" ? t.done : item.status === "warn" ? t.ansi3 : t.blocked))
      .child(div().w(128).flex_none().min_w(0).truncate().tooltip(item.label).text_color(t.foreground).child(item.label))
      .child(div().flex_1().min_w(0).truncate().tooltip(item.detail).text_size(11).text_color(item.status === "bad" ? t.blocked : t.muted).child(item.detail));
    const ci = item.claudeInstruction;
    if (!ci) return top.id(`settings-health-${item.id}`);
    const busy = Boolean(this.instructionBusy);
    const previewOpen = this.instructionPreview === ci.key && !ci.ok && ci.canApply;
    const err = this.instructionError?.key === ci.key ? this.instructionError.message : null;
    const notice = this.instructionNotice?.key === ci.key ? this.instructionNotice.message : null;
    return v_flex().id(`settings-health-${item.id}`).gap(6)
      .child(top)
      .when(!ci.ok, (el) => el.child(h_flex().pl(152).gap(6).items_center()
        .when(ci.canApply, (row) => row.child(button(t, `settings-health-${item.id}-share`, "Share my instructions",
          (cx) => this.toggleInstructionPreview(ci.key, cx), { size: "sm", disabled: busy })))
        .when(!ci.dismissed, (row) => row.child(button(t, `settings-health-${item.id}-dismiss`, "Dismiss",
          (cx) => this.setInstructionDismissed(ci, true, cx), { size: "sm", kind: "ghost", disabled: busy })))
        .when(ci.dismissed, (row) => row.child(button(t, `settings-health-${item.id}-restore`, "Restore",
          (cx) => this.setInstructionDismissed(ci, false, cx), { size: "sm", kind: "ghost", disabled: busy })))))
      .when(previewOpen, (el) => el.child(v_flex().id(`settings-health-${item.id}-preview`).ml(152).p(10).gap(6)
        .rounded(6).border_1().border_color(t.border).bg(t.raised)
        .children((ci.changes ?? []).map((c, i) => div().id(`settings-health-${item.id}-change-${i}`).text_size(11).text_color(t.foreground).child(c.summary)))
        .children((ci.kept ?? []).map((k, i) => div().id(`settings-health-${item.id}-kept-${i}`).text_size(11).text_color(t.dim).child(k)))
        .when(Boolean(err), (box) => box.child(div().id(`settings-health-${item.id}-error`).text_size(11).text_color(t.blocked).child(err)))
        .child(h_flex().gap(6).items_center()
          .child(button(t, `settings-health-${item.id}-apply`, busy ? "Applying…" : "Apply",
            (cx) => this.applyClaudeInstructions(ci, cx), { kind: "solid", size: "sm", disabled: busy }))
          .child(button(t, `settings-health-${item.id}-cancel`, "Cancel",
            (cx) => this.toggleInstructionPreview(ci.key, cx), { size: "sm", kind: "ghost", disabled: busy })))))
      .when(Boolean(err) && !previewOpen, (el) => el.child(div().id(`settings-health-${item.id}-error`).pl(152).text_size(11).text_color(t.blocked).child(err)))
      .when(Boolean(notice) && !previewOpen, (el) => el.child(div().id(`settings-health-${item.id}-notice`).pl(152).text_size(11).text_color(t.dim).child(notice)));
  }

  deepRow(r = { account: "repo", model: "", effort: "high" }) {
    return { id: ++this.seq, account: r.account, effort: r.effort ?? "", ...(r.speed && r.speed !== "standard" ? { speed: r.speed } : {}), models: {}, inputs: { model: this.input(r.model ?? "", "default model") } };
  }

  // The accounts as the form has them now, for the provider each deep reviewer runs on.
  deepAccounts() {
    return [...this.accounts.map((r) => ({ key: this.keyOf(r), provider: r.orig?.provider })), { key: this.cfg.CODEX.key, provider: "codex" },
      ...this.clis.map((r) => ({ key: r.orig.key, provider: r.orig.provider }))];
  }

  changeDeep(row, change, cx) {
    const prevAccount = row.account;
    Object.assign(row, change);
    const accts = this.deepAccounts();
    if (change.account && change.account !== prevAccount) {
      // What the row had on each provider comes back with it.
      const [from, to] = [prevAccount, row.account].map((key) => providerOf(accts.find((a) => a.key === key)).key);
      row.models[from] = text(row.inputs.model);
      const next = row.models[to] ?? modelForAccountChange(prevAccount, row.account, row.models[from], accts);
      if (next !== row.inputs.model.value()) row.inputs.model.set_value(next);
    }
    if (!effortsFor(row.account, accts).includes(row.effort)) row.effort = "high";
    if (row.speed && !speedsFor(row.account, accts).includes(row.speed)) delete row.speed;
    if (this.tried) this.errors = validate(this.collect());
    cx.notify();
  }

  addDeep(cx) {
    if (this.deep.length >= MAX_REVIEWERS) return;
    this.deep.push(this.deepRow());
    cx.notify();
  }

  removeDeep(row, cx) {
    this.deep = this.deep.filter((r) => r !== row);
    this.drop(row);
    if (this.tried) this.errors = validate(this.collect());
    cx.notify();
  }

  // One segmented choice: who reviews, or how hard it thinks.
  choice(t, id, options, current, pick, bad = false) {
    return h_flex().id(id).h(26).p(2).gap(2).flex_none().rounded(6).bg(t.raised).text_size(11)
      .when(bad, (el) => el.border_1().border_color(t.blocked))
      .children(options.map(([value, label]) => div().id(`${id}-${value}`).h_full().px(7).flex().items_center().rounded(4).cursor_pointer()
        .text_color(current === value ? t.foreground : t.dim).when(current === value, (el) => el.bg(t.selected))
        .hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => pick(value, cx)).child(label)));
  }

  deepRowView(t, row, i) {
    const accounts = [["repo", "Repo's"], ...this.accounts.map((a) => [this.keyOf(a), text(a.inputs.label) || "?"]), ...(this.useCodex || row.account === this.cfg.CODEX.key ? [[this.cfg.CODEX.key, "Codex"]] : []),
      ...this.clis.filter((r) => PROVIDERS[r.orig.provider]?.caps.runs && (r.on || row.account === r.orig.key)).map((r) => [r.orig.key, PROVIDERS[r.orig.provider].short])];
    return h_flex().id(`settings-deep-${row.id}`).flex_wrap().gap(6).items_center()
      .child(this.choice(t, `sd-account-${row.id}`, accounts, row.account, (account, cx) => this.changeDeep(row, { account }, cx), this.bad(`deepReview.${i}.account`)))
      .child(this.field(t, `sd-model-${row.id}`, row.inputs.model, `deepReview.${i}.model`, COLS.model))
      .child(this.choice(t, `sd-effort-${row.id}`, effortsFor(row.account, this.deepAccounts()).map((e) => [e, e]), row.effort, (effort, cx) => this.changeDeep(row, { effort }, cx),
        this.bad(`deepReview.${i}.effort`)))
      .child(div().flex_1())
      .child(button(t, `sd-remove-${row.id}`, "×", (cx) => this.removeDeep(row, cx), { size: "sm", tip: "Remove reviewer", disabled: this.deep.length < 2 }));
  }

  replyRow(value = "") {
    return { id: ++this.seq, inputs: { text: this.input(value, "What to send the agent") } };
  }

  addReply(cx) {
    const row = this.replyRow();
    this.replies.push(row);
    row.inputs.text.focus();
    cx.notify();
  }

  removeReply(row, cx) {
    this.replies = this.replies.filter((r) => r !== row);
    this.drop(row);
    if (this.tried) this.errors = validate(this.collect());
    cx.notify();
  }

  input(value, placeholder) {
    const state = InputState.new({ value: value ?? "", placeholder });
    // Chips and keys preview as you type; after a failed save the errors follow the fixes.
    state.on("change", (_e, cx) => {
      if (this.tried) this.errors = validate(this.collect());
      cx.notify();
    });
    state.on("submit", (_e, cx) => this.save(cx));
    this.states.add(state);
    return state;
  }

  drop(row) {
    for (const s of Object.values(row.inputs)) {
      s.release();
      this.states.delete(s);
    }
  }

  accountRow(a = null) {
    const f = (k, p) => this.input(a?.[k], p);
    return {
      id: ++this.seq, orig: a,
      inputs: {
        label: f("label", "Label"), letter: f("letter", "L"), launcher: f("launcher", "claude"),
        claudeDir: f("claudeDir", ".claude"), bg: f("bg", "#82aaff"), fg: f("fg", "#1e2030"),
      },
    };
  }

  contextRow(c = null) {
    const used = new Set(this.contexts?.map((r) => r.color) ?? (this.cfg.CONTEXTS ?? []).map((x) => x.color));
    return {
      id: ++this.seq, orig: c,
      color: c?.color ?? COLORS.find((x) => !used.has(x)) ?? COLORS[0],
      account: c ? this.accounts.find((r) => r.orig?.key === c.account) ?? null : this.accounts[0] ?? null,
      inputs: {
        label: this.input(c?.label, "Label"),
        orgs: this.input(c?.orgs?.join(", "), c === this.cfg.CONTEXTS?.[0] ? "default" : "GitHub orgs"),
      },
    };
  }

  // Existing keys stay stable: other files, folders and quota snapshots are named after them.
  keyOf(row) {
    return row.orig?.key ?? slug(text(row.inputs.label));
  }

  collect() {
    const contexts = this.contexts.map((r) => {
      const ctx = { ...r.orig, key: this.keyOf(r), label: text(r.inputs.label), account: r.account ? this.keyOf(r.account) : "" };
      ctx.color = r.color;
      delete ctx.orgs;
      const orgs = parseList(r.inputs.orgs.value());
      if (orgs.length) ctx.orgs = orgs;
      return ctx;
    });
    return {
      ACCOUNTS: this.accounts.map((r) => ({
        ...r.orig, key: this.keyOf(r),
        ...Object.fromEntries(Object.entries(r.inputs).map(([k, s]) => [k, text(s)])),
      })),
      CODEX: { ...this.cfg.CODEX, launcher: text(this.codex) },
      USE_CODEX: this.useCodex,
      OTHER_CLIS: this.clis.map((r) => {
        const { on: _on, ...rest } = r.orig;
        return { ...rest, launcher: text(r.inputs.launcher), ...(r.on ? {} : { on: false }) };
      }),
      IGNORED_CLIS: this.ignored,
      CONTEXTS: contexts,
      FALLBACK: parseList(this.fallback.value()),
      REPOS_ROOT: text(this.reposRoot),
      BACKUPS_ROOT: text(this.backupsRoot),
      SKILLS: Object.fromEntries(Object.entries(this.skills).map(([k, s]) => [k, text(s)]).filter(([k, v]) => k !== "conflicts" || v)),
      REPLIES: this.replies.map((r) => text(r.inputs.text)).filter(Boolean),
      REVIEW_OWNERS: parseList(this.reviewOwners.value()),
      FIX_AGENT_LABELS: this.cfg.FIX_AGENT_LABELS,
      QUOTA_POLLING: this.quotaPolling,
      QUOTA_STRATEGY: this.quotaStrategy,
      DEEP_REVIEW: this.deep.map((r) => ({ account: r.account, model: text(r.inputs.model), effort: r.effort, ...(r.speed && r.speed !== "standard" ? { speed: r.speed } : {}) })),
    };
  }

  addAccount(cx) {
    const row = this.accountRow();
    this.accounts.push(row);
    row.inputs.label.focus();
    cx.notify();
  }

  removeAccount(row, cx) {
    this.accounts = this.accounts.filter((r) => r !== row);
    for (const c of this.contexts) if (c.account === row) c.account = null;
    this.drop(row);
    if (this.tried) this.errors = validate(this.collect());
    cx.notify();
  }

  addContext(cx) {
    const row = this.contextRow();
    this.contexts.push(row);
    row.inputs.label.focus();
    cx.notify();
  }

  removeContext(row, cx) {
    this.contexts = this.contexts.filter((r) => r !== row);
    this.drop(row);
    if (this.tried) this.errors = validate(this.collect());
    cx.notify();
  }

  pickAccount(ctx, acct, cx) {
    ctx.account = acct;
    if (this.tried) this.errors = validate(this.collect());
    cx.notify();
  }

  save(cx) {
    if (this.saving) return;
    this.tried = true;
    this.errors = validate(this.collect());
    if (this.errors.length) return cx.notify();
    this.saving = true;
    cx.notify();
    const path = `${appHome()}/mods/relevo/config.js`;
    // One program, started at once: closing the dialog stops this view's tasks, but not that.
    const on = this.panels && PANELS.filter((p) => this.panels[p.key]).map((p) => p.key);
    const writing = exec("sh", ["-c", WRITE_SCRIPT, "sh", path, renderConfig({ ...this.cfg, ...this.collect() }), ...(on ? [`${appHome()}/${PANELS_FILE}`, panelsText(on)] : [])])
      .catch((e) => ({ code: 1, stderr: String(e) }));
    // The window changes now; the file is what the next install writes into the layout.
    if (on) for (const [name, args] of panelCommands(layout(), on)) run(name, args);
    cx.spawn(async (cx) => {
      const r = await writing;
      if (r.code === 0) return closeOverlay(props()?.overlay);
      this.saving = false;
      this.errors = [{ at: "write", message: r.stderr.trim() || "Could not write config.js" }];
      cx.notify();
    });
  }

  close() {
    taskBag(this).cancelAll();
    this.closed = true;
    this.h?.release();
    for (const s of this.states) s.release();
    this.states.clear();
  }

  key(e, cx) {
    // Herdr closes the dialog on Esc; not while it saves, which would hide a write that failed.
    if (e.key === "escape" && this.saving) return cx.stop_propagation();
    if (e.key === "s" && e.modifiers?.platform && !e.modifiers?.alt && !e.modifiers?.control && !e.modifiers?.shift) {
      this.save(cx);
      cx.stop_propagation();
    }
  }

  bad(at) {
    return this.errors.some((e) => e.at === at);
  }

  field(t, id, state, at, width = 0) {
    return div().id(id).h(26).px(7).flex().items_center().rounded(6).border_1()
      .border_color(this.bad(at) ? t.blocked : t.input).bg(t.background).text_size(13)
      .when(width > 0, (el) => el.w(width).flex_none())
      .when(!width, (el) => el.flex_1().min_w(0))
      .child(Input.new(state).w_full());
  }

  labeled(t, label, el) {
    return v_flex().flex_1().min_w(0).gap(4)
      .child(div().text_size(11).text_color(t.dim).child(label))
      .child(h_flex().child(el));
  }

  section(t, id, title, prefixes, body) {
    const errors = this.errors.filter((e) => prefixes.some((p) => e.at === p || e.at.startsWith(`${p}.`)));
    return v_flex().id(id).flex_none().gap(6)
      .child(div().text_size(11).font_semibold().text_color(t.muted).child(title))
      .children(body)
      .children(errors.map((e, i) => div().id(`${id}-error-${i}`).text_size(11).text_color(t.blocked).child(e.message)));
  }

  accountRowView(t, row, i) {
    const v = (k) => text(row.inputs[k]);
    const preview = {
      letter: v("letter") || "?", bg: isHex(v("bg")) ? v("bg") : t.raised, fg: isHex(v("fg")) ? v("fg") : t.foreground,
    };
    const at = (k) => `accounts.${i}.${k}`;
    return h_flex().id(`settings-account-${row.id}`).gap(6).items_center()
      .child(div().id(`settings-chip-${row.id}`).tooltip(this.keyOf(row) || "key from the label").child(chip(div, preview, 20)))
      .child(this.field(t, `sa-label-${row.id}`, row.inputs.label, this.bad(at("key")) ? at("key") : at("label"), COLS.label))
      .child(this.field(t, `sa-letter-${row.id}`, row.inputs.letter, at("letter"), COLS.letter))
      .child(this.field(t, `sa-launcher-${row.id}`, row.inputs.launcher, at("launcher")))
      .child(this.field(t, `sa-dir-${row.id}`, row.inputs.claudeDir, at("claudeDir"), COLS.dir))
      .child(this.field(t, `sa-bg-${row.id}`, row.inputs.bg, at("bg"), COLS.color))
      .child(this.field(t, `sa-fg-${row.id}`, row.inputs.fg, at("fg"), COLS.color))
      .child(button(t, `sa-remove-${row.id}`, "×", (cx) => this.removeAccount(row, cx),
        { size: "sm", tip: "Remove account", disabled: this.accounts.length < 2 }));
  }

  accountPicker(t, ctx, i) {
    return h_flex().id(`sc-account-${ctx.id}`).h(26).p(2).gap(2).flex_none().rounded(6).bg(t.raised).text_size(11)
      .when(this.bad(`contexts.${i}.account`), (el) => el.border_1().border_color(t.blocked))
      .children(this.accounts.map((acct) => div().id(`sc-account-${ctx.id}-${acct.id}`).h_full().px(7).flex().items_center()
        .rounded(4).cursor_pointer()
        .text_color(ctx.account === acct ? t.foreground : t.dim)
        .when(ctx.account === acct, (el) => el.bg(t.selected))
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => this.pickAccount(ctx, acct, cx))
        .child(text(acct.inputs.label) || "?")));
  }

  contextRowView(t, row, i) {
    const at = (k) => `contexts.${i}.${k}`;
    return h_flex().id(`settings-context-${row.id}`).gap(6).items_center()
      .child(div().size(8).flex_none().rounded(4).bg(t[row.color] ?? t.dim))
      .child(this.field(t, `sc-label-${row.id}`, row.inputs.label, at("label"), COLS.ctxLabel))
      .child(this.accountPicker(t, row, i))
      .child(this.field(t, `sc-orgs-${row.id}`, row.inputs.orgs, at("orgs")))
      .child(button(t, `sc-remove-${row.id}`, "×", (cx) => this.removeContext(row, cx),
        { size: "sm", tip: "Remove context", disabled: this.contexts.length < 2 }));
  }

  render() {
    const t = theme();
    const head = (cells) => h_flex().gap(6).text_size(11).text_color(t.dim)
      .children(cells.map(([label, w]) => div()
        .when(w > 0, (el) => el.w(w).flex_none())
        .when(!w, (el) => el.flex_1())
        .child(label)));
    const keys = this.accounts.map((r) => this.keyOf(r)).filter(Boolean).join(", ");
    const body = v_flex().id("settings-body").flex_1().min_h(0).overflow_y_scrollbar().px(16).py(14).gap(18)
      .when(Boolean(this.panels), (el) => el.child(this.section(t, "settings-panels", "PANELS", ["panels"], [
        h_flex().gap(12).flex_wrap().children(PANELS.map((p) => this.labeled(t, p.label,
          this.choice(t, `settings-panel-${p.key}`, [["on", "On"], ["off", "Off"]], this.panels[p.key] ? "on" : "off",
            (v, cx) => { this.panels[p.key] = v === "on"; cx.notify(); })))),
      ])))
      .child(this.section(t, "settings-accounts", "ACCOUNTS", ["accounts", "quotaPolling", "quotaStrategy"], [
        head([["", 20], ["Label", COLS.label], ["Letter", COLS.letter], ["Launcher", 0], ["Claude dir", COLS.dir],
          ["Background", COLS.color], ["Text", COLS.color], ["", 20]]),
        ...this.accounts.map((r, i) => this.accountRowView(t, r, i)),
        h_flex().gap(12).items_center()
          .child(button(t, "settings-add-account", "+ Account", (cx) => this.addAccount(cx), { size: "sm" }))
          .child(div().flex_1())
          .child(h_flex().gap(6).items_center()
            .child(div().text_size(11).text_color(t.dim).child("Quota routing"))
            .child(this.choice(t, "settings-quota-strategy", [["least-used", "Least used"], ["expiring-first", "Expiring first"]], this.quotaStrategy ?? "least-used",
              (v, cx) => { this.quotaStrategy = v; if (this.tried) this.errors = validate(this.collect()); cx.notify(); }, this.bad("quotaStrategy"))))
          .child(h_flex().gap(6).items_center()
            .child(div().text_size(11).text_color(t.dim).child("Quota source"))
            .child(this.choice(t, "settings-quota-polling", [["passive", "Passive (local)"], ["direct", "Direct (opt-in)"]], this.quotaPolling,
              (v, cx) => { this.quotaPolling = v; if (this.tried) this.errors = validate(this.collect()); cx.notify(); }, this.bad("quotaPolling"))
              .when(!this.bad("quotaPolling") && !QUOTA_POLLING_MODES.includes(this.quotaPolling), (el) => el.border_1().border_color(t.border).bg(t.background)))),
        ...(!QUOTA_POLLING_MODES.includes(this.quotaPolling) ? [
          h_flex().id("settings-quota-polling-notice").px(10).py(6).gap(8).items_center().rounded(6)
            .border_1().border_color(`${t.ansi3}55`).bg(`${t.ansi3}14`).text_size(11).text_color(t.foreground)
            .child(icon("warn", t.ansi3, 12))
            .child(div().flex_1().min_w(0).child("Relevo currently reads local credentials to get the quota. Choose Passive or Direct.")),
        ] : []),
      ]))
      .child(this.section(t, "settings-codex", "CODEX", ["codex"], [
        h_flex().gap(12).items_end()
          .child(this.labeled(t, "Launcher", this.field(t, "settings-codex-launcher", this.codex, "codex.launcher")))
          .child(this.choice(t, "settings-use-codex", [["on", "Use Codex"], ["off", "Off"]], this.useCodex ? "on" : "off",
            (v, cx) => { this.useCodex = v === "on"; cx.notify(); })),
      ]))
      .when(this.clis.length > 0 || this.ignored.length > 0, (el) => el.child(this.section(t, "settings-clis", "OTHER CLIS", ["otherClis"], [
        ...this.clis.map((r, i) => h_flex().id(`settings-cli-${r.orig.key}`).gap(12).items_end()
          .child(h_flex().h(26).gap(6).items_center().flex_none().child(chip(div, r.orig, 16)).child(div().text_size(13).child(PROVIDERS[r.orig.provider]?.name ?? r.orig.label)))
          .child(this.labeled(t, "Launcher", this.field(t, `settings-cli-${r.orig.key}-launcher`, r.inputs.launcher, `otherClis.${i}.launcher`)))
          .child(this.choice(t, `settings-cli-${r.orig.key}-on`, [["on", "On"], ["off", "Off"]], r.on ? "on" : "off", (v, cx) => { r.on = v === "on"; cx.notify(); }))
          .child(button(t, `settings-cli-${r.orig.key}-remove`, "×", (cx) => { this.clis = this.clis.filter((x) => x !== r); this.drop(r); cx.notify(); },
            { size: "sm", tip: "Remove: Reviews offers it again" }))),
        ...this.ignored.map((key) => h_flex().id(`settings-ignored-${key}`).gap(8).items_center().text_size(13).text_color(t.dim)
          .child(div().child(`${PROVIDERS[key]?.name ?? key} · ignored`))
          .child(button(t, `settings-ignored-${key}-again`, "Offer again", (cx) => { this.ignored = this.ignored.filter((k) => k !== key); cx.notify(); }, { size: "sm", kind: "ghost" }))),
      ])))
      .child(this.section(t, "settings-contexts", "CONTEXTS", ["contexts"], [
        ...this.contexts.map((r, i) => this.contextRowView(t, r, i)),
        h_flex().child(button(t, "settings-add-context", "+ Context", (cx) => this.addContext(cx), { size: "sm" })),
      ]))
      .child(this.section(t, "settings-folders", "FALLBACK AND FOLDERS", ["fallback", "reposRoot", "backupsRoot"], [
        h_flex().gap(12)
          .child(this.labeled(t, `Fallback order · ${keys}`, this.field(t, "settings-fallback", this.fallback, "fallback")))
          .child(this.labeled(t, "Repos root under home", this.field(t, "settings-repos-root", this.reposRoot, "reposRoot")))
          .child(this.labeled(t, "Backups under home", this.field(t, "settings-backups-root", this.backupsRoot, "backupsRoot"))),
      ]))
      .child(this.section(t, "settings-skills", "SKILLS", ["skills"], [
        h_flex().gap(12).children([["review", "Review"], ["fix", "CI fix"], ["comments", "Review comments"], ["conflicts", "Merge conflicts"]].map(([k, label]) =>
          this.labeled(t, label, this.field(t, `settings-skill-${k}`, this.skills[k], `skills.${k}`)))),
      ]))
      .child(this.section(t, "settings-reviews", "REVIEWS", ["reviewOwners", "fixAgentLabels"], [
        this.labeled(t, "Others' PRs on these owners' repos · @me is you", this.field(t, "settings-review-owners", this.reviewOwners, "reviewOwners")),
      ]))
      .child(this.section(t, "settings-deep", "DEEP REVIEW", ["deepReview"], [
        ...this.deep.map((r, i) => this.deepRowView(t, r, i)),
        h_flex().child(button(t, "settings-add-deep", "+ Reviewer", (cx) => this.addDeep(cx), { size: "sm", disabled: this.deep.length >= MAX_REVIEWERS })),
      ]))
      .child(this.section(t, "settings-replies", "QUICK REPLIES", ["replies"], [
        ...this.replies.map((r) => h_flex().id(`settings-reply-${r.id}`).gap(6).items_center()
          .child(this.field(t, `sr-text-${r.id}`, r.inputs.text, "replies"))
          .child(button(t, `sr-remove-${r.id}`, "×", (cx) => this.removeReply(r, cx), { size: "sm", tip: "Remove reply" }))),
        h_flex().child(button(t, "settings-add-reply", "+ Reply", (cx) => this.addReply(cx), { size: "sm" })),
      ]))
      .child(this.section(t, "settings-health", "HEALTH", [], (() => {
        const allHealth = this.health ?? [];
        const dismissedCount = allHealth.filter((item) => item.claudeInstruction?.dismissed).length;
        const visibleHealth = allHealth.filter((item) => !item.claudeInstruction?.dismissed || this.showDismissedInstructions);
        return [
          h_flex().gap(8).items_center()
            .child(div().flex_1().text_size(11).text_color(t.dim).child(this.health ? "" : "Checking…"))
            .when(dismissedCount > 0, (el) => el.child(button(t, "settings-health-show-dismissed",
              this.showDismissedInstructions ? "Hide dismissed" : `Show ${dismissedCount} dismissed`,
              (cx) => { this.showDismissedInstructions = !this.showDismissedInstructions; cx.notify(); },
              { size: "sm", kind: "ghost" })))
            .child(button(t, "settings-health-refresh", this.healthBusy ? "Checking…" : "Refresh", (cx) => this.loadHealth(cx, { force: true }),
              { size: "sm", disabled: Boolean(this.healthBusy || this.instructionBusy) })),
          ...visibleHealth.map((item) => this.healthRowView(t, item)),
        ];
      })()))
      .child(this.section(t, "settings-about", "ABOUT", [], [
        div().id("settings-about-line").text_size(13).text_color(this.about ? t.foreground : t.dim).child(this.about?.text ?? "Reading versions…"),
        this.about?.update ? div().id("settings-about-update").text_size(11).text_color(t.dim).child(this.about.update) : null,
      ].filter(Boolean)));
    const failed = this.errors.find((e) => e.at === "write");
    const footer = h_flex().h(48).flex_none().px(16).gap(8).items_center().border_t(1).border_color(t.border)
      .child(div().flex_1().min_w(0).truncate().text_size(11)
        .when(Boolean(failed), (el) => el.text_color(t.blocked).child(failed?.message ?? ""))
        .when(!failed && this.errors.length > 0, (el) => el.text_color(t.blocked)
          .child(`${this.errors.length} to fix before saving`)))
      .when(Boolean(this.saving), (el) => el.child(spinner(t.dim)))
      .child(button(t, "settings-cancel", "Cancel", () => closeOverlay(props()?.overlay), { size: "lg", disabled: Boolean(this.saving) }))
      .child(button(t, "settings-save", "Save", (cx) => this.save(cx),
        { kind: "solid", size: "lg", disabled: Boolean(this.saving) }));
    return surface(t, "settings", "page").size_full()
      .when(Boolean(this.h), (el) => el.track_focus(this.h))
      .on_key_down((e, cx) => this.key(e, cx))
      .child(dialogHeader(t).child(titleText("Relevo settings")))
      .child(body)
      .child(footer);
  }
}
