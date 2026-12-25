// Incremental watcher for Antigravity IDE/CLI transcripts: publishes live context and outside-Herdr sessions.
import { exec, home, shared, setShared } from "herdr";
import { parseStat, showable } from "./lib/desktop.js";
import { agyBrainDirs, agyResumeArgv, parseAgyTail } from "./lib/agy.js";
import { accountOf, openInFolder } from "./accounts.js";

export const AGY_SESSIONS = "relevo.agy";
const TAIL_BYTES = 131072;
const LIST = 'for d in "$@"; do [ -d "$d" ] && find "$d" -maxdepth 4 -name "transcript.jsonl" -type f -mtime -7 -exec stat -f "%m %N" {} +; done 2>/dev/null';

export function openAgySession(sessionOrId) {
  const target = typeof sessionOrId === "string" ? sessionOrId : sessionOrId?.id;
  if (!target) return false;
  const s = (shared(AGY_SESSIONS) ?? []).find((x) => x.id === target);
  const id = s?.id ?? target;
  const folder = s?.cwd || home();
  const name = s?.project || folder.split("/").pop() || "Antigravity";
  const tab = `${(s?.title || name).slice(0, 24)} · ${accountOf("agy").letter}`;
  openInFolder({ name, folder, tab, argv: agyResumeArgv(id) });
  return true;
}

export class AgyWatch {
  constructor() {
    // transcript path -> { mtime, session }
    this.tails = new Map();
  }

  async sessions() {
    const dirs = agyBrainDirs(home());
    const r = await exec("sh", ["-c", LIST, "sh", ...dirs]).catch(() => null);
    if (!r) return null;
    const listed = parseStat(r.stdout ?? "");
    for (const p of this.tails.keys()) if (!listed.has(p)) this.tails.delete(p);
    const nowSec = Date.now() / 1000;
    for (const [filePath, mtime] of listed) {
      if (this.tails.get(filePath)?.mtime === mtime) continue;
      const tail = await exec("tail", ["-c", String(TAIL_BYTES), "--", filePath]).catch(() => null);
      const parsed = parseAgyTail(tail?.stdout ?? "", { path: filePath, mtime, nowSec });
      this.tails.set(filePath, { mtime, session: parsed });
    }
    const all = [...this.tails.values()].map((x) => x.session).filter(Boolean);
    return showable(all, nowSec).sort((a, b) => b.at - a.at);
  }

  async tick() {
    if (this.busy && Date.now() - this.busySince < 60000) return;
    const gen = this.tickGen = (this.tickGen ?? 0) + 1;
    this.busy = true;
    this.busySince = Date.now();
    try {
      const now = await this.sessions();
      if (gen === this.tickGen && now && JSON.stringify(shared(AGY_SESSIONS) ?? []) !== JSON.stringify(now)) {
        setShared(AGY_SESSIONS, now);
      }
    } finally {
      if (gen === this.tickGen) this.busy = false;
    }
  }
}
