// A receipt for each agent turn, Herdr's and Claude Desktop's: how much it took, and how much went to subagents.
// A heavy turn gets an alert; the Tokens dialog lists the day's heaviest.
import { exec, home, notify, shared, setShared } from "herdr";
import { claudeAccounts } from "./accounts.js";
import { compact } from "./lib/usage.js";
import { AWK, CLAUDE_SCAN, parseList, parseScan, plan } from "./lib/usage-scan.js";
import { SIZES, heavy, keepReceipts, receiptOf, turnRanges } from "./lib/turns.js";
import { pauseSince, tickStopped } from "./ledger.js";

export const TURNS = "relevo.turns";
const FIND = 'for p; do for f in $p; do [ -f "$f" ] && echo "$f"; done; done';

const sizes = async (transcript) => parseList((await exec("sh", ["-c", SIZES, "sh", transcript]).catch(() => null))?.stdout ?? "");

async function measure(before, transcript, since) {
  const ranges = turnRanges(before, await sizes(transcript));
  const files = [];
  for (const batch of plan(ranges)) {
    const specs = batch.map((r) => `${r.path}|${r.start}|${r.end}|`);
    const r = await exec("sh", ["-c", CLAUDE_SCAN, "sh", AWK, ...specs]).catch(() => null);
    files.push(...parseScan(r?.stdout ?? ""));
  }
  return receiptOf(before, files, since);
}

export class TurnWatch {
  constructor() {
    // key -> { transcript, sizes at the start, when, pauses }
    this.open = new Map();
    this.paths = new Map();
    this.desktopTick = 0;
    this.lastTick = null;
    // What the Mac had slept as of the last gap, for the next one.
    this.slept = null;
  }

  noteTick(nowSec = Date.now() / 1000) {
    const last = this.lastTick;
    this.lastTick = nowSec;
    if (!tickStopped(last, nowSec)) return;
    const asked = pauseSince(last, this.slept);
    this.slept = null;
    asked.then((r) => { this.slept = r.total; });
    for (const turn of this.open.values()) turn.pauses.push(asked.then((r) => r.pause));
  }

  // Marked open at once, so a second tick before the sizes arrive doesn't start it again.
  start(key, transcript, where, surface) {
    if (!transcript || this.open.get(key)?.transcript === transcript) return;
    // A terminal can start a new session between polls without ever looking idle.
    if (this.open.has(key)) this.end(key);
    this.open.set(key, { transcript, where, surface, before: sizes(transcript), at: Date.now() / 1000, pauses: [] });
  }

  async end(key) {
    const turn = this.open.get(key);
    if (!turn) return;
    const { where, surface } = turn;
    this.open.delete(key);
    const r = await measure(await turn.before, turn.transcript, turn.at - 1);
    if (!r.write && !r.output) return;
    let paused = 0;
    for (const pause of await Promise.all(turn.pauses)) if (pause) paused += Math.max(0, pause.to - Math.max(pause.from, turn.at));
    const nowSec = Date.now() / 1000;
    const receipt = { ...r, where, surface, at: Math.round(nowSec), took: Math.max(0, Math.round(nowSec - turn.at - paused)) };
    setShared(TURNS, keepReceipts(shared(TURNS), receipt));
    if (!heavy(r)) return;
    const subs = r.subs ? `${r.subs} ${r.subs === 1 ? "subagent" : "subagents"}: ${compact(r.subWrite + r.subOutput)} · ` : "";
    notify({
      title: `${where} · that turn took ${compact(r.write + r.output)}`,
      body: `${subs}main conversation: ${compact(r.write + r.output - r.subWrite - r.subOutput)}`,
      level: "info",
      action: { name: "relevo.usage" },
    });
  }

  // Herdr's agents: a turn runs while the agent works; a question pauses it rather than ending it.
  // An agent that left the list ended its turn too.
  agents(list, labels) {
    this.noteTick();
    const listed = new Set(list.map((a) => a.address));
    for (const a of list) {
      const transcript = labels.get(a.address)?.["agent.transcript"];
      if (a.status === "working") this.start(a.address, transcript, a.tab_name || a.space_name || a.address, "terminal");
      else if (a.status !== "blocked") this.end(a.address);
    }
    for (const key of this.open.keys()) if (!key.startsWith("desktop:") && !listed.has(key)) this.end(key);
  }

  // Desktop's sessions, from its own files; the transcript is found once by the session's CLI id.
  // A finished session leaves the list Relevo shows, so anything not working now ends its turn.
  async desktop(sessions) {
    this.noteTick();
    const tick = ++this.desktopTick;
    const working = new Set();
    for (const s of sessions.filter((x) => x.state === "working")) {
      const key = `desktop:${s.id}`;
      working.add(key);
      const transcript = await this.transcriptOf(s.cli);
      if (tick !== this.desktopTick) return;
      this.start(key, transcript, s.title && s.title !== s.project ? `${s.project} · ${s.title}` : s.project, "desktop");
    }
    for (const key of [...this.open.keys()]) {
      if (tick !== this.desktopTick) return;
      if (key.startsWith("desktop:") && !working.has(key)) await this.end(key);
    }
  }

  async transcriptOf(id) {
    if (!id || !/^[\w-]+$/.test(id)) return null;
    if (!this.paths.has(id)) {
      const globs = claudeAccounts().map((a) => `${home()}/${a.claudeDir}/projects/*/${id}.jsonl`);
      const r = await exec("sh", ["-c", FIND, "sh", ...globs]).catch(() => null);
      const found = r?.stdout.split("\n").find(Boolean) ?? null;
      if (!found) return null;
      this.paths.set(id, found);
    }
    return this.paths.get(id);
  }
}
