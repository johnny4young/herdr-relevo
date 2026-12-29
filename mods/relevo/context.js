import { exec, shared, setShared } from "herdr";
import { CONTEXTS } from "./config.js";
import { contextFor } from "./lib/context.js";
import { githubRepo, withoutLogin } from "./lib/git.js";
import { PROVIDERS, providerOf } from "./lib/providers.js";
import { sandbox } from "./lib/trusted-git.js";

export { contextFor };

// What the agents sidebar needs to draw account chips, published once per change. `single`: its provider has one
// account, which no repository owns, so it is never borrowed.
export const SHARED_SETUP = "relevo.setup";
export function publishSetup(accounts) {
  const apps = {};
  const codexCount = accounts.filter((a) => providerOf(a) === PROVIDERS.codex).length;
  const isSingle = (a) => {
    const p = providerOf(a);
    return !p.caps.accounts || (p === PROVIDERS.codex && codexCount === 1);
  };
  for (const a of accounts) {
    const p = providerOf(a);
    if (isSingle(a)) for (const app of p.apps ?? []) apps[app] = a.key;
  }
  const setup = {
    accounts: Object.fromEntries(accounts.map((a) => [a.key, {
      letter: a.letter, bg: a.bg, fg: a.fg, label: a.label,
      provider: providerOf(a).key, single: isSingle(a),
    }])),
    contexts: CONTEXTS.map((c) => ({ key: c.key, account: c.account, ...(c.codexAccount ? { codexAccount: c.codexAccount } : {}) })),
    apps,
  };
  if (JSON.stringify(shared(SHARED_SETUP)) !== JSON.stringify(setup)) setShared(SHARED_SETUP, setup);
}

// Focus: "all" or a context key. Paths use each context folder's repo list.
export const FOCUS = "relevo.focus";
export const focus = () => shared(FOCUS) ?? "all";
// Called per row on every Inbox render, so each split rule list is kept until it changes.
const names = new Map();
const repoNames = (key) => {
  const match = (shared("space-folders")?.[""]?.list ?? []).find((f) => f.id === key)?.match ?? "";
  if (names.get(key)?.match !== match) names.set(key, { match, set: new Set(match.split(", ").filter(Boolean)) });
  return names.get(key).set;
};
// Kept per path until the folders' rules change, so a render asks the shared state once per path at most.
let byPath = { sign: null, map: new Map() };
export const contextOfPathMatch = (path) => {
  const sign = (shared("space-folders")?.[""]?.list ?? []).map((f) => `${f.id}:${f.match ?? ""}`).join("|");
  if (sign !== byPath.sign || byPath.map.size > 500) byPath = { sign, map: new Map() };
  if (!byPath.map.has(path)) {
    const parts = (path ?? "").split("/");
    byPath.map.set(path, CONTEXTS.slice(1).find((c) => parts.some((part) => repoNames(c.key).has(part))) ?? null);
  }
  return byPath.map.get(path);
};
export const contextOfPath = (path) => (contextOfPathMatch(path) ?? CONTEXTS[0]).key;

const isLocalPath = (v) => typeof v === "string" && (v.startsWith("/") || v.startsWith("~/") || v === "~");

export function contextOf(remoteOrPath, { remote = null } = {}) {
  if (isLocalPath(remoteOrPath)) {
    return contextOfPathMatch(remoteOrPath) ?? (remote ? contextFor(remote) : CONTEXTS[0]);
  }
  return contextFor(remoteOrPath);
}

const inSandbox = sandbox(exec);
export async function resolveRunContext(root) {
  if (!root) return { context: CONTEXTS[0], remote: null };
  if (!isLocalPath(root)) return { context: contextFor(root), remote: root };
  const matched = contextOfPathMatch(root);
  if (matched) return { context: matched, remote: null };
  const r = await inSandbox(["git", "remote", "get-url", "origin"], { cwd: root }).catch(() => null);
  const cleaned = r?.code === 0 ? withoutLogin(r.stdout).trim() : "";
  const remote = cleaned ? (githubRepo(cleaned) ?? cleaned) : null;
  return { context: remote ? contextFor(remote) : CONTEXTS[0], remote };
}

export const accountFor = (remoteOrPath, opts) => contextOf(remoteOrPath, opts).account;
export const codexAccountFor = (remoteOrPath, opts) => contextOf(remoteOrPath, opts).codexAccount ?? null;

export const inFocus = (context) => {
  const now = focus();
  return now === "all" || now === context;
};
