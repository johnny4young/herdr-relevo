// Opt-in Glance snapshot exporter for Inbox. Zero I/O unless GLANCE_ENABLED === true in config.js.
import { exec, home, shared, writeTextFile } from "herdr";
import * as config from "./config.js";
import { isAskFresh } from "./lib/asks.js";
import { MACHINE_HEALTH } from "./lib/machine-health.js";
import { REBOOT_DROP } from "./lib/revive.js";
import { taskAt, taskReason, taskTurn } from "./lib/run-panel.js";
import {
  CODEX_APPROVALS_SETTING,
  FINALIZE_GLANCE_SNAPSHOT_SCRIPT,
  GLANCE_ASK_HEARTBEAT_MS,
  GLANCE_DIR,
  GLANCE_FILE,
  GLANCE_SCREEN_EVENT_TTL_MS,
  PREPARE_GLANCE_DIR_SCRIPT,
  buildGlanceSnapshot,
  codexScreenAsk,
} from "./lib/glance.js";
import { unseen } from "./ui.js";

const VISIBILITY_HEARTBEAT_MS = 10_000;

export function glanceEnabled() {
  return config.GLANCE_ENABLED === true;
}

// Off by default: the waiting command can hold paths or tokens, and every Glance client would see it.
export function glanceCodexApprovals() {
  return config[CODEX_APPROVALS_SETTING] === true;
}

function enrichEntries(inbox, entries) {
  const localById = new Map((inbox?.local ?? []).map((i) => [`in-${i.agent.address}`, i]));
  const secretById = new Map((inbox?.secretAsks?.() ?? []).map((s) => [`secret-${s.address}-${s.name}`, s]));
  return (entries ?? []).map((e) => {
    if (!e || e.title) return e;
    const local = localById.get(e.id);
    if (local) {
      return {
        ...e,
        title: local.repo || local.agent?.tab_name || e.id,
        reason: local.kind === "blocked" ? (local.prompt?.question || "Waiting for you") : local.reason || `${local.files ?? 0} files`,
        at: local.at ?? e.at,
      };
    }
    const secret = secretById.get(e.id);
    if (secret) return { ...e, title: `Secret: ${secret.name}`, reason: secret.why || "Secret requested" };
    return e;
  });
}

export class GlanceExporter {
  constructor({
    execFn = exec,
    writeFileFn = writeTextFile,
    homeFn = home,
    sharedFn = shared,
    unseenFn = unseen,
    enabledFn = glanceEnabled,
    codexApprovalsFn = glanceCodexApprovals,
    nowFn = Date.now,
  } = {}) {
    this.execFn = execFn;
    this.writeFileFn = writeFileFn;
    this.homeFn = homeFn;
    this.sharedFn = sharedFn;
    this.unseenFn = unseenFn;
    this.enabledFn = enabledFn;
    this.codexApprovalsFn = codexApprovalsFn;
    this.nowFn = nowFn;
    this.lastVisibleAt = null;
    this.lastSig = null;
    this.lastWriteAt = 0;
    this.screenAskActiveUntil = 0;
    this.writeQueue = Promise.resolve();
  }

  codexApprovals() {
    return this.enabledFn() && this.codexApprovalsFn() === true;
  }

  shouldPollScreenAnswers(now = this.nowFn()) {
    return this.codexApprovals() && now < this.screenAskActiveUntil;
  }

  publish(inbox, entries = []) {
    if (!this.enabledFn()) return false;
    const now = this.nowFn();
    const visible = !this.unseenFn();
    if (visible) this.lastVisibleAt = now;

    // Export only fresh asks belonging to agents that are still blocked right now.
    const blocked = new Set((inbox?.local ?? []).filter((i) => i.kind === "blocked").map((i) => i.agent.address));
    const asks = inbox?.hookAsks
      ? [...inbox.hookAsks.entries()]
        .filter(([addr, ask]) => blocked.has(addr) && isAskFresh(ask, now / 1000))
        .map(([, ask]) => ask)
      : [];

    const codexApprovals = this.codexApprovals();
    const hookTerminals = new Set(asks.map((a) => a.terminal));
    const screenAsks = [];
    for (const item of codexApprovals ? inbox?.local ?? [] : []) {
      if (item?.kind !== "blocked") continue;
      const addr = item.agent?.address;
      if (!addr || hookTerminals.has(addr)) continue;
      const prompt = inbox?.prompts?.get?.(addr)?.prompt ?? item.prompt;
      const sa = codexScreenAsk(addr, prompt, { repo: item.repo, at: item.at });
      if (sa) screenAsks.push(sa);
    }
    if (screenAsks.length > 0) this.screenAskActiveUntil = now + 60_000;

    const screenEvents = codexApprovals && Array.isArray(inbox?.glanceScreenEvents)
      ? inbox.glanceScreenEvents.filter((ev) => ev && Number.isFinite(ev.at) && now - ev.at < GLANCE_SCREEN_EVENT_TTL_MS)
      : [];
    if (codexApprovals && Array.isArray(inbox?.glanceScreenEvents) && screenEvents.length !== inbox.glanceScreenEvents.length) {
      inbox.glanceScreenEvents = screenEvents;
    }

    const runs = (inbox?.workflowTasks ?? []).map((t) => ({
      id: t.id,
      title: t.title ?? t.prompt?.split("\n")[0] ?? t.id,
      state: t.state,
      turn: taskTurn(t),
      updatedAt: taskAt(t) ?? t.updatedAt ?? t.createdAt ?? null,
      archived: Boolean(t.archived),
      statusLine: taskReason(t) || t.waitsFor || "",
      stoppedWhy: t.stoppedWhy || "",
    }));

    const doc = buildGlanceSnapshot({
      now,
      windowVisible: visible,
      lastVisibleAt: this.lastVisibleAt,
      asks,
      codexApprovals,
      screenAsks,
      screenEvents,
      entries: enrichEntries(inbox, entries),
      runs,
      quotas: inbox?.quotas ?? null,
      health: this.sharedFn(MACHINE_HEALTH) ?? null,
      rebootDropped: this.sharedFn(REBOOT_DROP) ?? [],
    });

    const sig = `${doc.v}|${doc.urgent}|${doc.windowVisible}|${doc.suppressAlerts}`;
    const due = (doc.windowVisible && now - this.lastWriteAt >= VISIBILITY_HEARTBEAT_MS)
      || (asks.length + screenAsks.length > 0 && now - this.lastWriteAt >= GLANCE_ASK_HEARTBEAT_MS);
    if (sig === this.lastSig && !due) return false;

    const base = this.homeFn();
    const dir = `${base}/${GLANCE_DIR}`;
    const file = `${base}/${GLANCE_FILE}`;
    const payload = `${JSON.stringify(doc)}\n`;

    // Write via writeTextFile + atomic rename so snapshot contents never appear in process argv.
    const write = async () => {
      const tmp = `${dir}/.snapshot-${now}-${Math.random().toString(36).slice(2, 8)}.tmp`;
      try {
        const mk = await this.execFn("sh", ["-c", PREPARE_GLANCE_DIR_SCRIPT, "sh", dir]);
        if (mk?.code !== 0) throw Error("prepare dir failed");
        await this.writeFileFn(tmp, payload, null);
        const mv = await this.execFn("sh", ["-c", FINALIZE_GLANCE_SNAPSHOT_SCRIPT, "sh", tmp, file]);
        if (mv?.code !== 0) throw Error("finalize snapshot failed");
        this.lastSig = sig;
        this.lastWriteAt = now;
      } catch {
        this.lastSig = null;
        await this.execFn("rm", ["-f", tmp]).catch(() => {});
      }
    };
    this.writeQueue = this.writeQueue.then(write, write);
    return true;
  }
}
