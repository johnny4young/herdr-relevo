// Why another machine is away, for Spaces and Agents, and the login Herdr waits for once an SSH key would do it.
import { exec, machines, setShared, shared } from "herdr";
import * as config from "./config.js";
import { MACHINE_HEALTH, alertBadge } from "./lib/machine-health.js";
import { runtimeCommand } from "./runtime-cli.js";

export const MACHINES = "relevo.machines";
export { MACHINE_HEALTH };
const RETRY_MS = 120000;
const HEALTH_MS = 45000;

export class MachineWatch {
  constructor() {
    this.tried = {};
    this.healthAt = 0;
    this.healthOkAt = 0;
    this.healthBusy = false;
  }

  async tickHealth(now = Date.now()) {
    if (this.healthBusy || (this.healthAt && now - this.healthAt < HEALTH_MS - 2000)) return;
    this.healthBusy = true;
    this.healthAt = now;
    try {
      const r = await runtimeCommand({ action: "machine-health" }).catch(() => null);
      let sample = null;
      try { sample = JSON.parse(r?.stdout ?? "{}")?.result ?? null; } catch { sample = null; }
      if (!sample) {
        if (this.healthOkAt && now - this.healthOkAt > HEALTH_MS * 2 && Object.keys(shared(MACHINE_HEALTH) ?? {}).length) {
          setShared(MACHINE_HEALTH, {});
        }
        return;
      }
      this.healthOkAt = now;
      const badge = alertBadge(sample, config.MACHINE_LIMITS ?? null);
      const next = badge ? { local: { ...badge, at: sample.at ?? now } } : {};
      if (JSON.stringify(shared(MACHINE_HEALTH) ?? {}) !== JSON.stringify(next)) setShared(MACHINE_HEALTH, next);
    } finally {
      this.healthBusy = false;
    }
  }

  async tick(now = Date.now()) {
    if (!machines().some((m) => m.name && m.layout === "unavailable")) {
      if (Object.keys(shared(MACHINES) ?? {}).length) setShared(MACHINES, {});
      return;
    }
    const r = await exec("hc", ["machine", "ls", "--json"]).catch(() => null);
    let list = [];
    try { list = JSON.parse(r?.stdout ?? "").machines ?? []; } catch { return; }
    const away = {};
    for (const m of list.filter((x) => x.state !== "connected")) {
      away[m.name] = { state: m.state, why: m.why ?? null };
      if (m.state === "needs_login" && !m.via && m.target && now - (this.tried[m.name] ?? 0) > RETRY_MS) {
        this.tried[m.name] = now;
        if (await this.login(m)) away[m.name].state = "connecting";
      }
    }
    if (JSON.stringify(shared(MACHINES) ?? {}) !== JSON.stringify(away)) setShared(MACHINES, away);
  }

  // Only a key that logs in with no one typing is used; `hc machine login` wants a terminal, so `script` gives it one.
  async login(m) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._@:-]{0,127}$/.test(m.target ?? "") || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(m.name ?? "")) return false;
    const key = await exec("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", m.target, "true"]).catch(() => null);
    if (key?.code !== 0) return false;
    const done = await exec("script", ["-q", "/dev/null", "hc", "machine", "login", m.name]).catch(() => null);
    return done?.code === 0;
  }
}

