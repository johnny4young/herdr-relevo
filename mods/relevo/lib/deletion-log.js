// Pure deletion-log entry builder and staging constants shared by QuickJS panels and Node runtime.
import { utf8Bytes } from "./glance.js";

// A build folder of many GB takes git longer than exec's 30 s default to delete.
export const REMOVE_TIMEOUT = 600_000;
export const REMOVE_CLI_TIMEOUT = REMOVE_TIMEOUT + 120_000;
export const LOG_IGNORED_MAX_BYTES = 64 * 1024;

// Stage the deletion entry in an atomically created 0700 temp folder with canonicalized path matching os.tmpdir().
export const STAGE_ENTRY_SCRIPT = 'umask 077; t=${TMPDIR:-${TMP:-${TEMP:-/tmp}}}; d=$(mktemp -d "${t%/}/relevo-del.XXXXXX") && d=$(cd -P "$d" && pwd) && : > "$d/entry.json" && printf %s "$d/entry.json"';

export function buildDeletionEntry(w, head, said, ignored = [], now = new Date()) {
  const list = Array.isArray(ignored) ? ignored : [];
  const kept = [];
  let bytes = 2;
  for (const file of list) {
    const add = utf8Bytes(JSON.stringify(file)) + (kept.length ? 1 : 0);
    if (bytes + add > LOG_IGNORED_MAX_BYTES) break;
    kept.push(file);
    bytes += add;
  }
  const more = list.length - kept.length;
  return {
    at: now.toISOString(),
    said,
    repo: w.repo,
    path: w.path,
    branch: w.branch ?? null,
    head: head || null,
    ...(kept.length ? { ignored: kept } : {}),
    ...(more > 0 ? { ignoredMore: more } : {}),
  };
}
