// Asks the installed Codex whether it still takes the arguments Relevo starts it with. `codex features list` reads its
// options and its config and ends: no session, prompt or login. What only the interactive screen checks stays unseen.
import { appHome, exec, home } from "herdr";
import { CODEX, launchArgv, providerFor, runArgsFor } from "./lib/launch.js";

const TIMEOUT = 10000;
const lines = (text) => String(text ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

// What a run or a review passes, with an effort and a speed so their overrides are tried too.
const codexArgs = (role, speed = "fast") => providerFor(CODEX.key).modelArgs({ effort: "high", speed },
  runArgsFor(CODEX.key, role, { home: appHome(), userHome: home(), root: home() }));

// From / no project's own config loads.
function ask(args) {
  const [cmd, ...rest] = launchArgv(CODEX.key, null, args);
  return exec(cmd, rest, { cwd: "/", timeout: TIMEOUT }).catch(() => ({ code: -1 }));
}

// Its error and the cause under it, without the usage text.
function reason(said) {
  const at = said.findIndex((l) => /^error:/i.test(l));
  if (at < 0) return said.at(-1) ?? "";
  const cause = said[at + 1] === "Caused by:" ? said[at + 2] : null;
  return [said[at].replace(/^error:\s*/i, ""), cause].filter(Boolean).join(": ");
}

// The last version that took them, so opening Settings again asks only for the version.
let passed = null;

// { version, role, problem, notice }: `problem` is why Codex refused `role`'s arguments ("" when it didn't answer), and
// `notice` a deprecation it printed for them.
export async function readCodexHealth() {
  const asked = await ask(["--version"]);
  const version = /\d+\.\d+\.\d+\S*/.exec(lines(asked.stdout).findLast((l) => /^codex/i.test(l)) ?? "")?.[0] ?? null;
  if (asked.code !== 0 || !version) return { version: null, role: null, problem: null, notice: null };
  if (passed === version) return { version, role: null, problem: null, notice: null };
  // The person's shell files print the same lines before every command.
  const noise = new Set(lines(asked.stderr));
  const speeds = (providerFor(CODEX.key).speeds ?? []).filter((s) => s !== "standard");
  const probes = [
    { role: "executor", speed: speeds[0] ?? "standard" },
    ...(speeds.length ? speeds.map((speed) => ({ role: "reviewer", speed })) : [{ role: "reviewer", speed: "standard" }]),
  ];
  const tries = await Promise.all(probes.map(async ({ role, speed }) => {
    const r = await ask([...codexArgs(role, speed), "features", "list"]);
    const said = lines(r.stderr).filter((l) => !noise.has(l));
    return { role, problem: r.code === 0 ? null : reason(said), notice: said.find((l) => /deprecated/i.test(l)) ?? null };
  }));
  const bad = tries.find((t) => t.problem !== null) ?? tries.find((t) => t.notice);
  if (bad) return { version, ...bad };
  passed = version;
  return { version, role: null, problem: null, notice: null };
}
