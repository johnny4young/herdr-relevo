// Checks and shares global ~/.claude/CLAUDE.md and ~/.claude/rules across secondary Claude accounts.
import { home } from "herdr";
import { PROVIDERS, providerOf } from "./lib/providers.js";
import { runtimeCommand, runtimeCommandWithNode } from "./runtime-cli.js";

const normalizeDir = (d) => String(d ?? "").trim().replace(/^\.\//, "").replace(/\/+$/, "");

function redactHome(text) {
  const out = String(text ?? "");
  const h = String(home?.() ?? "").replace(/\/+$/, "");
  if (!out || !h || h === "/") return out;
  const escaped = h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return out.replace(new RegExp(`${escaped}(?=[/\\\\'"\\s,;):]|$)`, "g"), "~");
}

const firstLine = (value, fallback) => redactHome(String(value || fallback).trim().split("\n")[0]).slice(0, 200);

export async function readClaudeInstructions(accounts = []) {
  const filtered = (Array.isArray(accounts) ? accounts : [])
    .filter((a) => a && providerOf(a) === PROVIDERS.claude && a.claudeDir);
  if (!filtered.some((a) => normalizeDir(a.claudeDir) !== ".claude")) return null;
  try {
    const r = await runtimeCommand({
      action: "check-claude-instructions",
      accounts: filtered.map(({ key, label, claudeDir, provider }) => ({ key, label, claudeDir, ...(provider ? { provider } : {}) })),
    }, { timeout: 5000 });
    if (r?.code !== 0) return null;
    const out = JSON.parse(r.stdout || "{}");
    if (typeof out?.result?.hasGlobal !== "boolean" || !Array.isArray(out?.result?.accounts)) return null;
    return out.result;
  } catch {
    return null;
  }
}

// Starts the Node process synchronously before any await so closing Settings cannot cancel the write.
export function startShareClaudeInstructions(node, account, expected = null) {
  return runtimeCommandWithNode(node, {
    action: "share-claude-instructions",
    account: { key: account.key, label: account.label, claudeDir: account.claudeDir },
    expected,
  }, { timeout: 10000 }).then((r) => {
    let out = null;
    try { out = JSON.parse(r?.stdout || "{}"); } catch { out = null; }
    if (r?.code !== 0 || !out || out.error || !out.result || typeof out.result !== "object") {
      return { ok: false, error: firstLine(out?.error || r?.stderr, "Could not update Claude instructions") };
    }
    return out.result;
  }).catch((error) => ({ ok: false, error: firstLine(error?.message ?? error, "Could not update Claude instructions") }));
}

export function startDismissClaudeInstructions(node, claudeDir, dismissed = true) {
  return runtimeCommandWithNode(node, {
    action: "dismiss-claude-instructions",
    claudeDir,
    dismissed: Boolean(dismissed),
  }, { timeout: 5000 }).then((r) => {
    let out = null;
    try { out = JSON.parse(r?.stdout || "{}"); } catch { out = null; }
    if (r?.code !== 0 || !out || out.error || !out.result || typeof out.result !== "object") {
      return { ok: false, error: firstLine(out?.error || r?.stderr, "Could not save dismissal") };
    }
    return out.result;
  }).catch((error) => ({ ok: false, error: firstLine(error?.message ?? error, "Could not save dismissal") }));
}
