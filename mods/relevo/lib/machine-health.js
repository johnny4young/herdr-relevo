// Machine health thresholds, parsers, dispatch hold decisions and memory-pressure hysteresis. Pure.

export const MACHINE_HEALTH = "relevo.machine.health";

// New runs wait while 1-minute load exceeds startLoad * cores, or memory/disk exceed these shares (%).
export const DEFAULT_HOLD = { startLoad: 1.0, startMemory: 80, startDisk: 90 };
// Past these thresholds the header badge escalates to red ("over") and memory alerts may fire.
export const ALERT_LIMITS = { load: 1.5, memory: 90, disk: 90 };
export const MEMORY_RECOVER = 75;
export const ALERT_COOLDOWN_MS = 10 * 60000;
const REAP_MAX = 4;

export function holdLimits(given = null) {
  const out = { ...DEFAULT_HOLD };
  if (!given || typeof given !== "object") return out;
  for (const key of Object.keys(DEFAULT_HOLD)) {
    if (!(key in given)) continue;
    const v = given[key];
    if (v === null) out[key] = null;
    else if (typeof v === "number" && Number.isFinite(v) && v > 0) out[key] = v;
  }
  return out;
}

// macOS reports free share via kern.memorystatus_level (includes reclaimable cache); vm_stat is the fallback.
export function parseMacMemory(totalBytes, memoryStatusLevel, vmStatText = "") {
  const total = Number.isFinite(Number(totalBytes)) && Number(totalBytes) > 0 ? Math.floor(Number(totalBytes)) : 0;
  if (!total) return { total: 0, used: 0, pct: 0 };
  const rawLevel = String(memoryStatusLevel ?? "").trim();
  if (/^\d+$/.test(rawLevel)) {
    const freePct = Math.min(100, Math.max(0, Number(rawLevel)));
    const used = Math.floor((total * (100 - freePct)) / 100);
    return { total, used, pct: Math.round((used * 100) / total) };
  }
  const vm = String(vmStatText ?? "");
  const page = Number(/page size of (\d+)/.exec(vm)?.[1] ?? 4096) || 4096;
  const pages = (label) => {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = new RegExp(`^${escaped}:\\s+(\\d+)`, "m").exec(vm);
    return m ? Number(m[1]) * page : 0;
  };
  const free = pages("Pages free") + pages("Pages inactive") + pages("Pages speculative") + pages("Pages purgeable");
  const used = Math.max(0, total - free);
  return { total, used, pct: Math.round((used * 100) / total) };
}

export function parseLinuxMeminfo(text) {
  const src = String(text ?? "");
  const kb = (name) => {
    const m = new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(src);
    return m ? Number(m[1]) * 1024 : 0;
  };
  const total = kb("MemTotal");
  if (!total) return { total: 0, used: 0, pct: 0 };
  const avail = kb("MemAvailable") || kb("MemFree");
  const used = Math.max(0, total - avail);
  return { total, used, pct: Math.round((used * 100) / total) };
}

function parseDfPct(text) {
  let maxPct = 0;
  for (const line of String(text ?? "").split("\n")) {
    const m = /\b(\d{1,3})%\s+/.exec(line);
    if (m) maxPct = Math.max(maxPct, Math.min(100, Number(m[1])));
  }
  return maxPct;
}

// Parses compact native shell output (macOS sysctl+df or Linux /proc+df) without booting Node.js.
export function parseNativeHealth(text, now = Date.now()) {
  const src = String(text ?? "");
  const sections = Object.fromEntries(
    src.split(/^---([A-Z]+)---$/m).slice(1).reduce((acc, part, idx, arr) => {
      if (idx % 2 === 0) acc.push([part, (arr[idx + 1] ?? "").trim()]);
      return acc;
    }, []),
  );
  if (!sections.OS) return null;
  const disk = parseDfPct(sections.DF);
  if (sections.OS === "Darwin") {
    const lines = (sections.SYSCTL ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
    const loadMatch = /\{\s*([0-9.]+)/.exec(lines[0] ?? "") ?? /^([0-9.]+)/.exec(lines[0] ?? "");
    const load = loadMatch ? Number(loadMatch[1]) : 0;
    const cores = Math.max(1, Number(lines[1]) || 1);
    const mem = parseMacMemory(lines[2], lines[3], sections.VMSTAT ?? "");
    if (!mem.total) return null;
    return { cores, load, cpu: Math.round((load * 100) / cores), memory: mem.pct, disk, at: now };
  }
  const load = Number((sections.LOAD ?? "").split(/\s+/)[0]) || 0;
  const cores = Math.max(1, Number(sections.CORES) || 1);
  const mem = parseLinuxMeminfo(sections.MEMINFO ?? "");
  if (!mem.total) return null;
  return { cores, load, cpu: Math.round((load * 100) / cores), memory: mem.pct, disk, at: now };
}

// Plain reason a queued run waits on this machine, or null when resources are within limits.
export function holdReason(sample, limits = null) {
  if (!sample || typeof sample !== "object") return null;
  const lim = holdLimits(limits);
  if (lim.startMemory !== null && typeof sample.memory === "number" && sample.memory > lim.startMemory) {
    return `memory is ${Math.round(sample.memory)}% full`;
  }
  if (lim.startLoad !== null && typeof sample.load === "number" && typeof sample.cores === "number" && sample.cores > 0
    && sample.load > lim.startLoad * sample.cores) {
    return `CPU is ${Math.round(sample.cpu ?? (sample.load * 100) / sample.cores)}% busy`;
  }
  if (lim.startDisk !== null && typeof sample.disk === "number" && sample.disk > lim.startDisk) {
    return `disk is ${Math.round(sample.disk)}% full`;
  }
  return null;
}

const RANK = { ok: 0, busy: 1, over: 2 };
const levelOf = (v, busyAt, alertAt) => (v > alertAt ? "over" : busyAt !== null && v > busyAt ? "busy" : "ok");

// Quiet (null) while healthy; returns the highest-severity compact badge when busy or over alert limits.
export function alertBadge(sample, limits = null) {
  if (!sample || typeof sample !== "object") return null;
  const lim = holdLimits(limits);
  const cores = typeof sample.cores === "number" && sample.cores > 0 ? sample.cores : 1;
  const cpuPct = Math.round(sample.cpu ?? ((sample.load ?? 0) * 100) / cores);
  const memPct = Math.round(sample.memory ?? 0);
  const diskPct = Math.round(sample.disk ?? 0);
  const loadRatio = (sample.load ?? 0) / cores;
  const cpuLabel = loadRatio > 1 ? `Load ${loadRatio.toFixed(1)}×` : `CPU ${cpuPct}%`;
  const metrics = [
    { key: "RAM", label: `RAM ${memPct}%`, level: levelOf(memPct, lim.startMemory, ALERT_LIMITS.memory) },
    { key: "CPU", label: cpuLabel, level: levelOf(sample.load ?? 0, lim.startLoad === null ? null : lim.startLoad * cores, ALERT_LIMITS.load * cores) },
    { key: "Disk", label: `Disk ${diskPct}%`, level: levelOf(diskPct, lim.startDisk, ALERT_LIMITS.disk) },
  ];
  const worst = metrics.reduce((best, cur) => (RANK[cur.level] > RANK[best.level] ? cur : best), metrics[0]);
  if (worst.level === "ok") return null;
  const detail = `Memory ${memPct}% · Load ${(sample.load ?? 0).toFixed(1)}/${cores} (${cpuPct}%) · Disk ${diskPct}%`;
  return { level: worst.level, label: worst.label, detail };
}

// Memory pressure state machine with hysteresis: reaps idle finished-run terminals before alerting,
// and stays engaged until memory drops to or below recover threshold.
export function memoryGuardStep(state = {}, sample, { limits = null, now = Date.now(), reclaimable = [] } = {}) {
  const prev = { active: Boolean(state?.active), lastAlertAt: Number(state?.lastAlertAt ?? 0) };
  if (!sample || typeof sample.memory !== "number") return { state: prev, reap: [], alert: false };
  const lim = holdLimits(limits);
  const high = lim.startMemory ?? ALERT_LIMITS.memory;
  const recover = Math.min(MEMORY_RECOVER, Math.max(10, high - 5));
  if (sample.memory <= recover) {
    return { state: { ...prev, active: false }, reap: [], alert: false };
  }
  const engaged = sample.memory > high || prev.active;
  if (!engaged) return { state: prev, reap: [], alert: false };
  const reap = [...new Set(reclaimable.filter(Boolean))].slice(0, REAP_MAX);
  const shouldAlert = sample.memory >= ALERT_LIMITS.memory && reap.length === 0 && now - prev.lastAlertAt >= ALERT_COOLDOWN_MS;
  return {
    state: { active: true, lastAlertAt: shouldAlert ? now : prev.lastAlertAt },
    reap,
    alert: shouldAlert,
  };
}
