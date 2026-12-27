// Tracks model-scoped weekly quota stops (such as Claude's Fable cap) from StopFailure hook labels and clears them on recovery.
import { setShared, shared } from "herdr";
import { terminalAccount } from "./lib/handoff.js";
import { FIVE_HOURS, WEEK } from "./lib/time.js";
import { MAX_STOP_AGE, MODEL_LIMIT_SEEN, NEAR_FULL, modelLimitFor, separateWeeklyModel, usedOf } from "./lib/quota-routing.js";
import { clearModelOnSuccess, markModelExhausted, modelLimits, pruneModelLimits, providerFor } from "./accounts.js";
import { PROVIDERS } from "./lib/providers.js";
import { AGENT_CONTEXT } from "./usage-scan.js";

export class ModelLimitWatch {
  constructor({ refresh = null } = {}) {
    this.refresh = refresh;
    this.lastModel = new Map();
    this.refreshed = new Set();
  }

  tick(snap, quotas, now = Date.now() / 1000) {
    pruneModelLimits(quotas, now);
    const terms = snap?.termsList ?? [];
    const contexts = shared(AGENT_CONTEXT) ?? {};
    const rawSeen = shared(MODEL_LIMIT_SEEN);
    const seen = rawSeen && typeof rawSeen === "object" ? { ...rawSeen } : {};
    let seenChanged = false;
    const liveAddrs = new Set();

    const dropSeenFor = (addr) => {
      const prefix = `${addr}:`;
      for (const sig of Object.keys(seen)) {
        if (sig.startsWith(prefix)) {
          delete seen[sig];
          seenChanged = true;
        }
      }
      for (const sig of this.refreshed) {
        if (sig.startsWith(prefix)) this.refreshed.delete(sig);
      }
    };

    for (const k of terms) {
      if (k.state && k.state !== "live") continue;
      liveAddrs.add(k.address);
      const account = terminalAccount(k);
      if (!account || providerFor(account) !== PROVIDERS.claude) continue;
      const labels = k.labels ?? {};
      const stop = labels["agent.stop"];

      if (stop !== "rate_limit") {
        dropSeenFor(k.address);
        const lm = labels["agent.model"];
        if (lm === "ambiguous") {
          this.lastModel.delete(k.address);
          continue;
        }
        const knownModel = lm || contexts[k.address]?.model || null;
        if (knownModel) this.lastModel.set(k.address, knownModel);

        const limits = modelLimits(now);
        if (limits[account]) {
          const turnAt = Number(labels["agent.turn-at"]);
          const turnModel = knownModel || this.lastModel.get(k.address) || null;
          if (Number.isFinite(turnAt) && turnModel && modelLimitFor(limits, account, turnModel, now)) {
            clearModelOnSuccess(account, turnModel, turnAt, now);
          }
          const ctx = contexts[k.address];
          if (ctx && Number.isFinite(ctx.at) && ctx.model && modelLimitFor(limits, account, ctx.model, now)) {
            clearModelOnSuccess(account, ctx.model, ctx.at, now);
          }
        }
        continue;
      }

      const stopAt = Number(labels["agent.stop-at"]);
      if (!Number.isFinite(stopAt) || stopAt <= 0 || now - stopAt > MAX_STOP_AGE) continue;
      const sig = `${k.address}:${stopAt}`;
      if (Object.hasOwn(seen, sig)) continue;

      const limitKind = labels["agent.limit"] || "unknown";
      if (limitKind === "session" || limitKind === "weekly" || limitKind === "throttle") {
        seen[sig] = now;
        seenChanged = true;
        continue;
      }

      const labelModel = labels["agent.model"];
      if (labelModel === "ambiguous") {
        seen[sig] = now;
        seenChanged = true;
        continue;
      }

      const model = labelModel || this.lastModel.get(k.address) || contexts[k.address]?.model || null;
      if (!separateWeeklyModel(model)) {
        seen[sig] = now;
        seenChanged = true;
        continue;
      }

      const q = quotas?.[account] ?? null;
      if (limitKind !== "model") {
        const hasWindow = Number.isFinite(q?.h5?.pct) || Number.isFinite(q?.d7?.pct);
        if (!hasWindow) continue;
        if ((q.h5?.pct ?? 0) >= 100 || (q.d7?.pct ?? 0) >= 100) {
          seen[sig] = now;
          seenChanged = true;
          continue;
        }
        const h5Rolled = (Number.isFinite(q.h5?.resets) && q.h5.resets - FIVE_HOURS > stopAt)
          || (q.h5?.pct === 0 && !q.h5?.resets && (!Number.isFinite(q.updated) || q.updated < stopAt));
        if (h5Rolled) {
          seen[sig] = now;
          seenChanged = true;
          continue;
        }
        // Near 100%, wait for a fresh post-stop reading before inferring a model cap from an unknown limit.
        if (usedOf(q) >= NEAR_FULL && !(Number.isFinite(q.updated) && q.updated >= stopAt)) {
          if (!this.refreshed.has(sig)) {
            this.refreshed.add(sig);
            this.refresh?.();
          }
          continue;
        }
      }

      seen[sig] = now;
      seenChanged = true;
      markModelExhausted(account, model, q, stopAt, { limitKind, now });
    }

    for (const addr of this.lastModel.keys()) {
      if (!liveAddrs.has(addr)) this.lastModel.delete(addr);
    }
    for (const sig of this.refreshed) {
      if (!liveAddrs.has(sig.slice(0, sig.lastIndexOf(":")))) this.refreshed.delete(sig);
    }
    for (const [sig, at] of Object.entries(seen)) {
      const addr = sig.slice(0, sig.lastIndexOf(":"));
      if (!liveAddrs.has(addr) || !Number.isFinite(at) || now - at > WEEK) {
        delete seen[sig];
        seenChanged = true;
      }
    }

    if (seenChanged) {
      const value = Object.keys(seen).length ? seen : null;
      const prev = rawSeen && Object.keys(rawSeen).length ? rawSeen : null;
      if (JSON.stringify(value) !== JSON.stringify(prev)) setShared(MODEL_LIMIT_SEEN, value);
    }
  }
}
