// Antigravity CLI conversations, read from its own files: what each does or asks. Read only.
import { exec, home, panes, setShared, shared, terminals } from "herdr";
import { parseStat, showable } from "./lib/desktop.js";
import { agyHistoryPath, agySession, agyTranscriptPath, matchAgyTerminals, parseAgyHistory, parseAgyTail } from "./lib/agy.js";
import { providerOf, providerOfApp } from "./lib/providers.js";
import { agentAccounts, launchArgv, openInFolder } from "./accounts.js";

export const AGY_SESSIONS = "relevo.agy";
export const AGY_SETTLED = "relevo.agy.settled";
const HISTORY_BYTES = 1048576, TAIL_BYTES = 131072;
const STAT = 'for f; do [ ! -f "$f" ] || stat -c "%Y %n" "$f" 2>/dev/null || stat -f "%m %N" "$f"; done';

export const agyAccount = () => agentAccounts().find((a) => providerOf(a).key === "agy") ?? null;

// Path -> modification time, and the conversations that still have a transcript. Nothing is read without an account that is on.
export async function agyConversations() {
  if (!agyAccount()) return { list: [], times: new Map() };
  const h = home(), r = await exec("tail", ["-c", String(HISTORY_BYTES), "--", agyHistoryPath(h)]).catch(() => null);
  const typed = parseAgyHistory(r?.stdout).map((s) => ({ ...s, path: agyTranscriptPath(h, s.id) }));
  if (!typed.length) return { list: [], times: new Map() };
  const times = parseStat((await exec("sh", ["-c", STAT, "sh", ...typed.map((s) => s.path)]).catch(() => null))?.stdout ?? "");
  return { list: typed.filter((s) => times.has(s.path)), times };
}

// The Antigravity terminals here, each with the folder its pane is in.
export function agyTerminals() {
  const paneCwd = new Map(panes().map((p) => [p.terminal, p.cwd]));
  return terminals().filter((k) => k.state === "live" && providerOfApp(k.agent)?.key === "agy")
    .map((k) => ({ address: k.address, created_ms: k.created_ms, cwd: paneCwd.get(k.address) ?? k.cwd }));
}
export const liveAgySessions = () => matchAgyTerminals(shared(AGY_SESSIONS) ?? [], agyTerminals());

export function resumeAgy({ id, cwd, title }) {
  const acct = agyAccount();
  if (!acct) return;
  const name = cwd.split("/").pop();
  openInFolder({ name, folder: cwd, tab: `${(title || name).slice(0, 24)} · ${acct.letter}`, argv: launchArgv(acct.key, null, ["--resume", id]) });
}

export function openAgySession(id) {
  const s = (shared(AGY_SESSIONS) ?? []).find((x) => x.id === id);
  // A turn runs in another program: a second one on it would write the same conversation.
  if (s && s.state !== "working") resumeAgy(s);
}

export class AgyWatch {
  constructor() {
    // transcript path -> { mtime, tail }: read again only when it changes.
    this.tails = new Map();
  }

  async sessions() {
    const { list, times } = await agyConversations(), now = Date.now() / 1000;
    const fresh = list.filter((s) => now - times.get(s.path) < 7 * 86400), kept = new Set(fresh.map((s) => s.path));
    for (const path of this.tails.keys()) if (!kept.has(path)) this.tails.delete(path);
    for (const { path } of fresh) {
      const mtime = times.get(path);
      if (this.tails.get(path)?.mtime === mtime) continue;
      const r = await exec("tail", ["-c", String(TAIL_BYTES), "--", path]).catch(() => null);
      this.tails.set(path, { mtime, tail: parseAgyTail(r?.stdout) });
    }
    return showable(fresh.map((s) => ({
      ...agySession(s, this.tails.get(s.path).tail, times.get(s.path), now),
      // When its folder's other conversations last moved, whether they are shown or not: matchAgyTerminals needs it.
      rival: Math.max(0, ...list.filter((o) => o.id !== s.id && o.cwd === s.cwd).map((o) => times.get(o.path))),
    })), now).sort((a, b) => b.at - a.at);
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const now = await this.sessions();
      if (JSON.stringify(shared(AGY_SESSIONS) ?? []) !== JSON.stringify(now)) setShared(AGY_SESSIONS, now);
    } finally {
      this.busy = false;
    }
  }
}
