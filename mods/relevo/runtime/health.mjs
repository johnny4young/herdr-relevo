import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile as nodeExecFile } from "node:child_process";
import { promisify } from "node:util";
import { parseLinuxMeminfo, parseMacMemory } from "../lib/machine-health.js";

const execFileAsync = promisify(nodeExecFile);

async function runText(bin, args, execImpl = execFileAsync, timeout = 5000) {
  try {
    const res = await execImpl(bin, args, { encoding: "utf8", timeout, maxBuffer: 2 * 1024 * 1024 });
    return String(res?.stdout ?? res ?? "");
  } catch {
    return "";
  }
}

async function readMemory(platform, execImpl) {
  if (platform === "darwin") {
    const [totalRaw, levelRaw] = await Promise.all([
      runText("sysctl", ["-n", "hw.memsize"], execImpl),
      runText("sysctl", ["-n", "kern.memorystatus_level"], execImpl),
    ]);
    const total = totalRaw.trim();
    const level = levelRaw.trim();
    const vm = /^\d+$/.test(level) ? "" : await runText("vm_stat", [], execImpl);
    const parsed = parseMacMemory(total, level, vm);
    if (parsed.total > 0) return parsed;
  } else if (platform === "linux") {
    try {
      const parsed = parseLinuxMeminfo(fs.readFileSync("/proc/meminfo", "utf8"));
      if (parsed.total > 0) return parsed;
    } catch { /* fall back to os.totalmem/freemem */ }
  }
  const total = os.totalmem();
  const used = Math.max(0, total - os.freemem());
  return { total, used, pct: total ? Math.round((used * 100) / total) : 0 };
}

function readDisks(home) {
  const out = [];
  const seen = new Set();
  for (const target of [home, "/tmp"]) {
    try {
      const dev = fs.statSync(target).dev;
      if (seen.has(dev)) continue;
      seen.add(dev);
      const st = fs.statfsSync(target);
      const bsize = st.bsize || 4096;
      const used = (st.blocks - st.bfree) * bsize;
      const avail = st.bavail * bsize;
      if (used + avail <= 0) continue;
      out.push({
        path: target === home ? "home" : target,
        pct: Math.round((used * 100) / (used + avail)),
        freeGb: Math.round(avail / 2 ** 30),
      });
    } catch { /* unavailable mount */ }
  }
  return out;
}

export async function sampleHealth({ platform = process.platform, home = os.homedir(), execImpl = execFileAsync } = {}) {
  const cores = os.cpus()?.length || 1;
  const load = os.loadavg()[0] || 0;
  const cpu = Math.round((load * 100) / cores);
  const mem = await readMemory(platform, execImpl);
  const disks = readDisks(home);
  const disk = disks.length ? Math.max(...disks.map((d) => d.pct)) : 0;
  return {
    at: Date.now(),
    cores,
    load: Math.round(load * 100) / 100,
    cpu,
    memTotal: mem.total,
    memUsed: mem.used,
    memory: mem.pct,
    disk,
    disks,
  };
}

export async function biggestFolders(dirPath, { n = 3, timeoutMs = 15000, execImpl = execFileAsync } = {}) {
  const raw = await runText("du", ["-x", "-k", "-d", "2", dirPath], execImpl, timeoutMs);
  if (!raw) return null;
  const root = path.resolve(dirPath);
  const sizes = new Map();
  for (const line of raw.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab < 1) continue;
    const kb = Number(line.slice(0, tab).trim());
    const p = line.slice(tab + 1).trim();
    if (Number.isFinite(kb) && p) sizes.set(path.resolve(p), kb * 1024);
  }
  const top = [...sizes.keys()].filter((p) => path.dirname(p) === root)
    .sort((a, b) => sizes.get(b) - sizes.get(a)).slice(0, n);
  if (!top.length) return null;
  const biggestSize = sizes.get(top[0]);
  return top.filter((p) => sizes.get(p) * 20 >= biggestSize).map((p) => {
    const kids = [...sizes.keys()].filter((k) => path.dirname(k) === p)
      .sort((a, b) => sizes.get(b) - sizes.get(a));
    const child = kids[0] && sizes.get(kids[0]) * 2 > sizes.get(p) ? kids[0] : null;
    return { path: p, bytes: sizes.get(p), child };
  });
}
