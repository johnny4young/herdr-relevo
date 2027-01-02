// Why another machine is away, for Spaces and Agents, and the login Herdr waits for once an SSH key would do it.
import { exec, home, machines, setShared, shared } from "herdr";
import * as config from "./config.js";
import { MACHINE_HEALTH, alertBadge, parseNativeHealth } from "./lib/machine-health.js";
import { isMachineName, isNetworkMachine, isRemoteMachine, machineSelector } from "./lib/machines.js";

export const MACHINES = "relevo.machines";
export { MACHINE_HEALTH };
const RETRY_MS = 120000;
const HEALTH_MS = 45000;

// Samples host load, memory, and disk in one shell invocation (~20 ms) without booting Node.js.
// LC_ALL=C: sysctl prints the load with the person's decimal comma otherwise.
export const NATIVE_HEALTH_SCRIPT = [
  'export LC_ALL=C',
  'os=$(uname -s); printf -- "---OS---\\n%s\\n" "$os"',
  'if [ "$os" = Darwin ]; then',
  '  printf -- "---SYSCTL---\\n"',
  '  sysctl -n vm.loadavg hw.ncpu hw.memsize 2>/dev/null',
  '  lvl=$(sysctl -n kern.memorystatus_level 2>/dev/null || true)',
  '  printf "%s\\n" "$lvl"',
  '  if [ -z "$lvl" ]; then printf -- "---VMSTAT---\\n"; vm_stat 2>/dev/null || true; fi',
  'else',
  '  printf -- "---LOAD---\\n"; cat /proc/loadavg 2>/dev/null || true',
  '  printf -- "---CORES---\\n"; nproc 2>/dev/null || echo 1',
  '  printf -- "---MEMINFO---\\n"; cat /proc/meminfo 2>/dev/null || true',
  'fi',
  'printf -- "---DF---\\n"; df -k "$1" /tmp 2>/dev/null || true',
].join("\n");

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
      const r = await exec("sh", ["-c", NATIVE_HEALTH_SCRIPT, "sh", home()], { timeout: 5000 }).catch(() => null);
      const sample = r?.code === 0 ? parseNativeHealth(r.stdout, now) : null;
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
    if (!machines().some((m) => isRemoteMachine(m) && m.layout === "unavailable")) {
      if (Object.keys(shared(MACHINES) ?? {}).length) setShared(MACHINES, {});
      return;
    }
    const r = await exec("hc", ["machine", "ls", "--json"]).catch(() => null);
    let list = [];
    try { list = JSON.parse(r?.stdout ?? "").machines ?? []; } catch { return; }
    const remote = Array.isArray(list) ? list.filter(isRemoteMachine) : [];
    const nameCounts = new Map();
    for (const m of remote) nameCounts.set(m.name, (nameCounts.get(m.name) ?? 0) + 1);
    const away = {};
    for (const m of remote.filter((x) => x.state !== "connected")) {
      const routeId = typeof m.route_id === "string" && m.route_id ? m.route_id : null;
      const network = isNetworkMachine(m);
      const entry = { state: m.state, why: m.why ?? null };
      if (routeId) entry.name = m.name;
      if (network) entry.network = true;
      if (routeId && routeId !== "__proto__") away[routeId] = entry;
      if (((nameCounts.get(m.name) ?? 0) === 1 || !routeId) && m.name !== "__proto__") away[m.name] = entry;
      const retryKey = machineSelector(m);
      const lastTried = retryKey && Object.hasOwn(this.tried, retryKey) ? this.tried[retryKey] : 0;
      if (m.state === "needs_login" && !network && !m.via && m.target && retryKey && now - lastTried > RETRY_MS) {
        if (retryKey !== "__proto__") this.tried[retryKey] = now;
        if (await this.login(m)) entry.state = "connecting";
      }
    }
    if (JSON.stringify(shared(MACHINES) ?? {}) !== JSON.stringify(away)) setShared(MACHINES, away);
  }

  // Only a key that logs in with no one typing is used; `hc machine login` wants a terminal, so `script` gives it one.
  async login(m) {
    if (!m || isNetworkMachine(m)) return false;
    if (typeof m.target !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._@:-]{0,127}$/.test(m.target) || !isMachineName(m.name)) return false;
    const key = await exec("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", m.target, "true"]).catch(() => null);
    if (key?.code !== 0) return false;
    const done = await exec("script", ["-q", "/dev/null", "hc", "machine", "login", m.name]).catch(() => null);
    return done?.code === 0;
  }
}

