// Marking a local card addressed or waiting for quota reset. Mixed into Inbox, so `this` is the Inbox.
import { exec, notify, terminals } from "herdr";
import { ADDRESSED_LABEL, addressedValue, staleAddressed } from "./lib/addressed.js";
import { WAIT_ARMED_LABEL, WAIT_RESET_LABEL, waitResetValue } from "./lib/quota-routing.js";
import { taskBag } from "./lib/tasks.js";

export class LocalAddressed {
  // A label takes a moment to come back from the core; until then `labelling` answers ("" = removed).
  addressedLabel(address) {
    return this.labelling[address] ?? this.terms.get(address)?.labels?.[ADDRESSED_LABEL] ?? "";
  }

  waitResetLabel(address) {
    const pending = this.waitLabelling?.[address];
    if (pending && "wait" in pending) return pending.wait;
    return this.terms?.get(address)?.labels?.[WAIT_RESET_LABEL] ?? "";
  }

  waitArmedLabel(address) {
    const pending = this.waitLabelling?.[address];
    if (pending && "armed" in pending) return pending.armed;
    return this.terms?.get(address)?.labels?.[WAIT_ARMED_LABEL] ?? "";
  }

  readLabels(all, cx) {
    this.terms = new Map(terminals().map((k) => [k.address, k]));
    for (const [address, value] of Object.entries(this.labelling)) {
      const k = this.terms.get(address);
      if (!k || (k.labels?.[ADDRESSED_LABEL] ?? "") === value) delete this.labelling[address];
    }
    for (const a of all) {
      if (staleAddressed(this.addressedLabel(a.address), a.status, this.terms.get(a.address)?.turn)) this.writeAddressed(a.address, "", cx);
    }
    this.readWaitLabels(all, cx);
  }

  readWaitLabels() {
    this.waitLabelling ??= {};
    const now = Date.now();
    for (const [address, pending] of Object.entries(this.waitLabelling)) {
      const k = this.terms.get(address);
      if (!k) { delete this.waitLabelling[address]; continue; }
      const curWait = k.labels?.[WAIT_RESET_LABEL] ?? "";
      const curArmed = k.labels?.[WAIT_ARMED_LABEL] ?? "";
      const waitMatches = !("wait" in pending) || curWait === pending.wait;
      const armedMatches = !("armed" in pending) || curArmed === pending.armed;
      const externalChange = pending.doneAt && (curWait !== pending.beforeWait || curArmed !== pending.beforeArmed);
      if ((waitMatches && armedMatches) || externalChange || (pending.doneAt && now - pending.doneAt >= 2000)) {
        delete this.waitLabelling[address];
      }
    }
  }

  setLocalAddressed(a, on, cx) {
    const turn = terminals().find((k) => k.address === a.address)?.turn;
    this.writeAddressed(a.address, on ? addressedValue(turn) : "", cx);
    this.publish();
    cx.notify();
    // Another agent in the same repo may take over the card.
    this.scanLocal(cx);
  }

  setWaitReset(item, on, cx) {
    const address = item.agent.address;
    if (on) {
      const turn = this.terms?.get(address)?.turn ?? terminals().find((k) => k.address === address)?.turn ?? 0;
      this.writeWaitReset(address, waitResetValue(item.resetsAt ?? 0, Date.now() / 1000, turn), cx);
    } else {
      this.clearWaitLabels(address, cx);
    }
    this.scanLocal(cx);
  }

  writeWaitReset(address, value, cx) {
    this.waitLabelling ??= {};
    const k = this.terms?.get(address) ?? terminals().find((t) => t.address === address);
    const entry = {
      wait: value, armed: "",
      beforeWait: k?.labels?.[WAIT_RESET_LABEL] ?? "",
      beforeArmed: k?.labels?.[WAIT_ARMED_LABEL] ?? "",
      doneAt: 0,
    };
    this.waitLabelling[address] = entry;
    cx.spawn(async (cx) => {
      const r = await exec("hc", ["label", address, `${WAIT_RESET_LABEL}=${value}`, `${WAIT_ARMED_LABEL}=`]).catch((e) => ({ code: 1, stderr: String(e) }));
      if (r.code === 0) { entry.doneAt = Date.now(); return; }
      if (this.waitLabelling[address] === entry) delete this.waitLabelling[address];
      notify({ title: "Could not mark agent as waiting", body: r.stderr.trim().split("\n")[0], level: "warning" });
      this.publish();
      if (!taskBag(this).closed) cx.notify();
    });
  }

  clearWaitLabels(address, cx) {
    this.waitLabelling ??= {};
    const k = this.terms?.get(address) ?? terminals().find((t) => t.address === address);
    const entry = {
      wait: "", armed: "",
      beforeWait: k?.labels?.[WAIT_RESET_LABEL] ?? "",
      beforeArmed: k?.labels?.[WAIT_ARMED_LABEL] ?? "",
      doneAt: 0,
    };
    this.waitLabelling[address] = entry;
    cx.spawn(async (cx) => {
      const r = await exec("hc", ["label", address, `${WAIT_RESET_LABEL}=`, `${WAIT_ARMED_LABEL}=`]).catch((e) => ({ code: 1, stderr: String(e) }));
      if (r.code === 0) { entry.doneAt = Date.now(); return; }
      if (this.waitLabelling[address] === entry) delete this.waitLabelling[address];
      notify({ title: "Could not update the card", body: r.stderr.trim().split("\n")[0], level: "warning" });
      this.publish();
      if (!taskBag(this).closed) cx.notify();
    });
  }

  writeAddressed(address, value, cx) {
    this.labelling[address] = value;
    cx.spawn(async (cx) => {
      const r = await exec("hc", ["label", address, `${ADDRESSED_LABEL}=${value}`]).catch((e) => ({ code: 1, stderr: String(e) }));
      if (r.code === 0) return;
      delete this.labelling[address];
      notify({ title: "Could not update the card", body: r.stderr.trim().split("\n")[0], level: "warning" });
      this.publish();
      if (!taskBag(this).closed) cx.notify();
    });
  }
}
