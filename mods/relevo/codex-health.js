// Asks the installed Codex whether it still takes the arguments Relevo starts it with. `codex features list` reads its
// options and its config and ends: no session, prompt or login. What only the interactive screen checks stays unseen.
import { appHome, exec, home } from "herdr";
import { codexAccounts } from "./accounts.js";
import { CODEX, launchArgv, providerFor, runArgsFor } from "./lib/launch.js";
import { DEFAULT_CODEX_HOME, normalizeCodexRelHome } from "./lib/codex-home.js";
import { cleanShellStderr } from "./lib/session-env.js";

const TIMEOUT = 10000;
const lines = (text) => String(text ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

// What a run or a review passes, with an effort and a speed so their overrides are tried too.
const codexArgs = (key, role, speed) => providerFor(key).modelArgs({ effort: "high", speed },
  runArgsFor(key, role, { home: appHome(), userHome: home(), root: home() }));

// From / no project's own config loads.
function ask(key, args) {
  const [cmd, ...rest] = launchArgv(key, null, args, { session: false });
  return exec(cmd, rest, { cwd: "/", timeout: TIMEOUT }).catch(() => ({ code: -1 }));
}

// Its error and the cause under it, without the usage text.
function reason(said) {
  const at = said.findIndex((l) => /^error:/i.test(l));
  if (at < 0) return said.at(-1) ?? "";
  const cause = said[at + 1] === "Caused by:" ? said[at + 2] : null;
  return [said[at].replace(/^error:\s*/i, ""), cause].filter(Boolean).join(": ");
}

// The last version that passed per (launcher, home), so opening Settings again asks only for the version.
const passed = new Map();

async function checkOne(account) {
  const key = account.key;
  const cacheKey = `${account.launcher?.trim() || "codex"}\0${normalizeCodexRelHome(account.home) ?? DEFAULT_CODEX_HOME}`;
  const asked = await ask(key, ["--version"]);
  const version = /\d+\.\d+\.\d+\S*/.exec(lines(asked.stdout).findLast((l) => /^codex/i.test(l)) ?? "")?.[0] ?? null;
  if (asked.code !== 0 || !version) return { version: null, role: null, problem: null, notice: null };
  if (passed.get(cacheKey) === version) return { version, role: null, problem: null, notice: null };
  // The person's shell files print the same lines before every command.
  const noise = new Set(lines(cleanShellStderr(asked.stderr)));
  // A writer and a reviewer take a faster tier each, so both tiers are tried without a third process.
  const speeds = providerFor(key).speeds.filter((s) => s !== "standard");
  const tries = await Promise.all(["executor", "reviewer"].map(async (role, i) => {
    const r = await ask(key, [...codexArgs(key, role, speeds[i]), "features", "list"]);
    const said = lines(cleanShellStderr(r.stderr)).filter((l) => !noise.has(l));
    return { role, problem: r.code === 0 ? null : reason(said), notice: said.find((l) => /deprecated/i.test(l)) ?? null };
  }));
  const bad = tries.find((t) => t.problem !== null) ?? tries.find((t) => t.notice);
  if (bad) return { version, ...bad };
  passed.set(cacheKey, version);
  return { version, role: null, problem: null, notice: null };
}

// { version, role, problem, notice }: `problem` is why Codex refused `role`'s arguments ("" when it didn't answer), and
// `notice` a deprecation it printed for them.
export async function readCodexHealth() {
  const unique = new Map();
  for (const a of codexAccounts()) {
    const k = `${a.launcher?.trim() || "codex"}\0${normalizeCodexRelHome(a.home) ?? DEFAULT_CODEX_HOME}`;
    if (!unique.has(k)) unique.set(k, a);
  }
  const list = unique.size ? [...unique.values()] : [CODEX];
  const results = await Promise.all(list.map(checkOne));
  return results.find((r) => r.problem !== null)
    ?? results.find((r) => r.notice)
    ?? results.find((r) => !r.version)
    ?? results[0];
}
