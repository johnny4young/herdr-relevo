// Claude Code in terminals outside Herdr and CLI background sessions: hook notes + `claude agents`, in shared state.
import { exec, home, readTextFile, shared, setShared, terminals } from "herdr";
import { parseStat, showable } from "./lib/desktop.js";
import { SESSION_UUID, elsewhereSession, mergeElsewhereSessions, parseBackgroundAgents } from "./lib/elsewhere.js";
import { accountOf, attachArgv, claudeAccounts, openInFolder, shellArgv } from "./accounts.js";
import { DESKTOP, readTails } from "./desktop.js";

export const ELSEWHERE = "relevo.elsewhere";
export const AGENTS_MARK = "__RELEVO_CLAUDE_AGENTS_JSON__";
const BG_TIMEOUT_MS = 15000;
const BG_BACKOFF_MS = 10 * 60 * 1000;
// Asking an account again though none of its job files changed: a session that died leaves its file as it was.
const BG_RECHECK_MS = 10 * 60 * 1000;
const BG_LIVE_RECHECK_MS = 2 * 60 * 1000;
const UNSUPPORTED_CLI = /(?:unrecognized|unknown|invalid|no such)\s+(?:sub)?command|(?:unknown|unrecognized)\s+option/i;
// A folder under home, never `..` or absolute: transcripts are read only from the session's own account.
const SAFE_CLAUDE_DIR = /^(?!(?:.*\/)?\.\.?(?:\/|$))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const DIRTY = ".local/state/relevo/elsewhere/.bg-dirty";
// Every note, one per line; a note a week old belongs to a session that ended without saying so.
const NOTES = 'd="$1/.local/state/relevo/elsewhere"; [ -d "$d" ] || exit 0; find "$d" -name "*.json" -mtime +7 -delete; for f in "$d"/*.json; do [ -f "$f" ] && head -c 4096 "$f" && echo; done';
const STAT = 'for f in "$@"; do [ -f "$f" ] && { stat -c "%Y %n" -- "$f" 2>/dev/null || stat -f "%m %N" -- "$f" 2>/dev/null; }; done';
// Each account's background jobs by modification time and size, without starting Claude or a login shell.
const JOBS = 'h=$1; shift; for d in "$@"; do for f in "$h/$d"/jobs/*/state.json; do [ -f "$f" ] || continue; m=$(stat -c "%.Y %s %n" -- "$f" 2>/dev/null || stat -f "%Fm %z %N" -- "$f" 2>/dev/null) && echo "$d $m" || echo "$d ERR"; done; done; echo end';
const BG_TRANSCRIPTS = 'h=$1; shift; for pair in "$@"; do d=${pair%%:*}; id=${pair#*:}; for f in "$h"/"$d"/projects/*/"$id".jsonl; do [ -f "$f" ] && { stat -c "%Y %n" -- "$f" 2>/dev/null || stat -f "%m %N" -- "$f" 2>/dev/null; }; done; done';

// Attaches to a background Claude session in a Herdr tab inside its repo space.
export function openBackgroundSession(sessionOrId) {
  const target = typeof sessionOrId === "string" ? sessionOrId : (sessionOrId?.id ?? sessionOrId?.jobId);
  if (!target) return false;
  const s = (shared(ELSEWHERE) ?? []).find((x) => x?.background === true && (x.id === target || x.jobId === target));
  if (!s) return false;
  openInFolder({
    name: s.project || "Background",
    folder: s.cwd || home(),
    tab: s.title || s.project || "Background",
    argv: attachArgv(s.account, s.jobId),
  });
  return true;
}

export class ElsewhereWatch {
  constructor() {
    this.tails = new Map();
    this.bgTails = new Map();
    this.bgCache = new Map();
    this.bgBackoff = new Map();
    this.bgFailures = new Map();
    // Per launcher: its job files when it last answered, and when that was.
    this.bgRead = new Map();
    this.bgBusy = false;
    this.bgBusySince = 0;
    this.bgPending = false;
    this.bgPendingManual = false;
    this.lastDirty = null;
  }

  async statTranscripts(entries) {
    const out = new Map();
    const pairs = [];
    const seen = new Set();
    for (const s of entries) {
      if (!s?.sessionId || !SESSION_UUID.test(s.sessionId) || seen.has(s.sessionId)) continue;
      seen.add(s.sessionId);
      const dir = s.account ? String(accountOf(s.account)?.claudeDir ?? "").replace(/\/+$/, "") : "";
      if (SAFE_CLAUDE_DIR.test(dir)) pairs.push(`${dir}:${s.sessionId}`);
    }
    if (!pairs.length) {
      this.bgTails.clear();
      return out;
    }
    const r = await exec("sh", ["-c", BG_TRANSCRIPTS, "sh", home(), ...pairs]).catch(() => null);
    const listed = parseStat(r?.stdout ?? "");
    await readTails(this.bgTails, listed);
    for (const [path, entry] of this.bgTails) {
      const id = path.split("/").pop().replace(/\.jsonl$/, "");
      const prev = out.get(id);
      if (!prev || entry.mtime > prev.mtime) {
        out.set(id, { mtime: entry.mtime, doing: entry.activity?.doing ?? null, said: entry.activity?.said ?? null });
      }
    }
    return out;
  }

  async sessions() {
    const r = await exec("sh", ["-c", NOTES, "sh", home()]).catch(() => null);
    const cachedBg = [], interactiveIds = [];
    for (const entry of this.bgCache.values()) {
      cachedBg.push(...entry.sessions);
      interactiveIds.push(...entry.interactiveIds);
    }
    if (!r && !cachedBg.length) return null;
    const notes = r ? r.stdout.split("\n").map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter((n) => n?.session) : [];
    // Claude Desktop lists its own sessions.
    const desktop = new Set((shared(DESKTOP) ?? []).map((s) => s.cli).filter(Boolean));
    const mine = notes.filter((n) => !desktop.has(n.session) && n.transcript?.endsWith(".jsonl"));
    const st = mine.length ? await exec("sh", ["-c", STAT, "sh", ...mine.map((n) => n.transcript)]).catch(() => null) : null;
    const listed = parseStat(st?.stdout ?? "");
    await readTails(this.tails, listed);
    const now = Date.now() / 1000;
    const hookRows = mine.map((n) => elsewhereSession(n, listed.get(n.transcript), this.tails.get(n.transcript)?.activity, now)).filter(Boolean);
    const bgActivity = cachedBg.length ? await this.statTranscripts(cachedBg) : new Map();
    const enrichedBg = cachedBg.map((s) => {
      const info = s.sessionId ? bgActivity.get(s.sessionId) : null;
      return info ? { ...s, transcriptMtime: info.mtime, doing: info.doing, said: info.said } : s;
    });
    const attachedBgIds = new Set(
      (terminals() ?? []).filter((k) => k.state === "live").map((k) => k.labels?.["agent.bg-attach"]).filter(Boolean),
    );
    const prevById = new Map((shared(ELSEWHERE) ?? []).map((s) => [s.id, s]));
    const merged = mergeElsewhereSessions(hookRows, enrichedBg, { desktopCliIds: desktop, attachedBgIds, interactiveIds, prevById, now });
    return showable(merged, now).sort((a, b) => b.at - a.at);
  }

  launchers() {
    const byLauncher = new Map();
    for (const a of claudeAccounts()) if (a?.launcher && !byLauncher.has(a.launcher)) byLauncher.set(a.launcher, a);
    return [...byLauncher.values()];
  }

  // { launcher: its job files }, leaving out what can't be told.
  async jobMarks(accounts) {
    const dirOf = (a) => String(a.claudeDir ?? "").replace(/\/+$/, "");
    const known = accounts.filter((a) => SAFE_CLAUDE_DIR.test(dirOf(a)));
    if (!known.length) return new Map();
    const r = await exec("sh", ["-c", JOBS, "sh", home(), ...new Set(known.map(dirOf))]).catch(() => null);
    const lines = String(r?.stdout ?? "").trim().split("\n");
    if (r?.code !== 0 || lines.pop() !== "end") return new Map();
    const out = new Map();
    for (const a of known) {
      const own = lines.filter((l) => l.startsWith(`${dirOf(a)} `));
      if (own.includes(`${dirOf(a)} ERR`)) continue;
      out.set(a.launcher, own.join("\n"));
    }
    return out;
  }

  // The timer's turn: `claude agents` takes a login shell and a Claude start per account, so only those with news are asked.
  async pollBg() {
    const now = Date.now(), accounts = this.launchers().filter((a) => now >= (this.bgBackoff.get(a.launcher) ?? 0));
    // The dirty mark a past session left is not news at startup: the job files read next already cover it.
    this.lastDirty ??= await this.readDirty();
    const marks = await this.jobMarks(accounts);
    const due = [];
    for (const a of accounts) {
      const read = this.bgRead.get(a.launcher), mark = marks.get(a.launcher);
      // Startup with confirmed zero job files: seed empty cache without spawning a login shell + claude.
      if (!read && mark === "") {
        this.bgRead.set(a.launcher, { mark: "", at: now });
        if (!this.bgCache.has(a.launcher)) this.bgCache.set(a.launcher, { sessions: [], interactiveIds: [] });
        continue;
      }
      if (!read || mark === undefined || mark !== read.mark) {
        due.push(a);
        continue;
      }
      const cached = this.bgCache.get(a.launcher)?.sessions ?? [];
      // No job files on disk and no cached sessions: nothing can die silently, so skip periodic re-polling.
      if (mark === "" && cached.length === 0) continue;
      const live = cached.some((s) => s.state !== "review");
      if (now - read.at >= (live ? BG_LIVE_RECHECK_MS : BG_RECHECK_MS)) due.push(a);
    }
    if (due.length) await this.tickBg({ only: new Set(due.map((a) => a.launcher)), prefetchedMarks: marks });
  }

  async tickBg({ dirty = false, manual = false, only = null, prefetchedMarks = null } = {}) {
    if (this.bgBusy && Date.now() - this.bgBusySince < 60000) {
      if (dirty || manual) {
        this.bgPending = true;
        if (manual) this.bgPendingManual = true;
      }
      return;
    }
    const gen = this.bgGen = (this.bgGen ?? 0) + 1;
    this.bgBusy = true;
    this.bgBusySince = Date.now();
    try {
      // This poll covers any dirty mark already written.
      this.lastDirty = await this.readDirty() ?? this.lastDirty;
      const launchers = this.launchers().filter((a) => !only || only.has(a.launcher));
      // Reuse marks from pollBg when present; otherwise read before asking so mid-poll changes stay news.
      const marks = prefetchedMarks ?? await this.jobMarks(launchers);
      const active = launchers.filter((a) => manual || Date.now() >= (this.bgBackoff.get(a.launcher) ?? 0));
      await Promise.all(active.map(async (a) => {
        const [cmd, ...args] = shellArgv(`if [ -n "\${ZSH_VERSION:-}" ]; then builtin printf '\\n%s\\n' "${AGENTS_MARK}"; else command printf '\\n%s\\n' "${AGENTS_MARK}"; fi && ${a.launcher} agents --all --json`);
        const r = await exec(cmd, args, { timeout: BG_TIMEOUT_MS }).catch(() => null);
        if (r?.code === 0) {
          this.bgBackoff.delete(a.launcher);
          this.bgFailures.delete(a.launcher);
          this.bgRead.set(a.launcher, { mark: marks.get(a.launcher), at: Date.now() });
          this.bgCache.set(a.launcher, parseBackgroundAgents(r.stdout ?? "", { account: a.key, marker: AGENTS_MARK }));
        } else {
          const fails = (this.bgFailures.get(a.launcher) ?? 0) + 1;
          this.bgFailures.set(a.launcher, fails);
          if (UNSUPPORTED_CLI.test(r?.stderr ?? "") || fails >= 2) {
            this.bgBackoff.set(a.launcher, Date.now() + BG_BACKOFF_MS);
            this.bgCache.set(a.launcher, { sessions: [], interactiveIds: [] });
          }
        }
      }));
      await this.tick();
    } finally {
      if (gen === this.bgGen) this.bgBusy = false;
      if (gen === this.bgGen && this.bgPending) {
        const nextManual = this.bgPendingManual;
        this.bgPending = false;
        this.bgPendingManual = false;
        await this.tickBg({ dirty: true, manual: nextManual });
      }
    }
  }

  async readDirty() {
    const raw = await readTextFile(`${home()}/${DIRTY}`).catch(() => null);
    return raw?.trim() || null;
  }

  async checkDirty() {
    const val = await this.readDirty();
    if (!val || val === this.lastDirty) return;
    this.lastDirty = val;
    await this.tickBg({ dirty: true });
  }

  async tick() {
    // A tick asked for mid-read runs right after, so a fresh background poll is never dropped.
    if (this.busy && Date.now() - this.busySince < 60000) { this.tickPending = true; return; }
    this.tickPending = false;
    const gen = this.tickGen = (this.tickGen ?? 0) + 1;
    this.busy = true;
    this.busySince = Date.now();
    try {
      const now = await this.sessions();
      if (gen === this.tickGen && now && JSON.stringify(shared(ELSEWHERE) ?? []) !== JSON.stringify(now)) setShared(ELSEWHERE, now);
    } finally {
      if (gen === this.tickGen) this.busy = false;
    }
    if (gen === this.tickGen && this.tickPending) await this.tick();
  }
}
