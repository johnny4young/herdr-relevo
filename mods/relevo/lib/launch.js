// The configured accounts and the command that starts an agent on one: the app and the runtime's own processes read both here.
import { ACCOUNTS as CONFIGURED, CODEX as CODEX_ACCOUNT } from "../config.js";
import * as config from "../config.js";
import { PROVIDERS, providerOf } from "./providers.js";
import { shellArgv } from "./session-env.js";

// `file` is the statusline's quota snapshot for that account.
const withFile = (a, provider) => ({ ...a, provider: a.provider ?? provider, file: `quota-${a.key}.json` });
export const ACCOUNTS = CONFIGURED.map((a) => withFile(a, "claude"));
export const CODEX = withFile(CODEX_ACCOUNT, "codex");
// The other CLIs with one login each, added from Reviews when Relevo finds them.
export const OTHERS = (config.OTHER_CLIS ?? []).map((a) => withFile(a, a.provider));

// Every account the config names, on or off.
export const allAccounts = () => [...ACCOUNTS, CODEX, ...OTHERS];
export const findAccount = (key) => allAccounts().find((p) => p.key === key) ?? null;
const defaultProviderAccount = (key) => {
  const p = PROVIDERS[key];
  return p && !p.caps.accounts && p.chip ? withFile({ key: p.key, provider: p.key, launcher: p.bin, ...p.chip }, p.key) : null;
};
export const accountOf = (key) => findAccount(key) ?? defaultProviderAccount(key) ?? ACCOUNTS[0];
export const providerFor = (key) => providerOf(accountOf(key));

const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
export const pos = (n) => (n < 10 ? `"$${n}"` : `"\${${n}}"`);

// Env values travel as positional parameters, never interpolated into the shell text.
export function envPrefix(env, start = 1) {
  if (env == null) return { prefix: "", values: [] };
  if (typeof env !== "object") throw Error("Invalid env map");
  const proto = Object.getPrototypeOf(env);
  if (proto !== Object.prototype && proto !== null) throw Error("Invalid env map");
  const assigns = [], values = [];
  for (const [name, raw] of Object.entries(env)) {
    if (!ENV_NAME.test(name)) throw Error(`Invalid env var name: ${name}`);
    if (raw == null || typeof raw === "object" || typeof raw === "symbol" || typeof raw === "function") {
      throw Error(`Invalid env var value for ${name}`);
    }
    const value = String(raw);
    if (value.includes("\0")) throw Error(`Invalid env var value for ${name}`);
    assigns.push(`${name}=${pos(start + values.length)}`);
    values.push(value);
  }
  return { prefix: assigns.length ? `export ${assigns.join(" ")}; ` : "", values };
}

// `args` go before the prompt as positional parameters, never into the shell text.
export function launchArgv(key, prompt, args = [], { guardBin = null, env = null } = {}) {
  const p = accountOf(key), lead = prompt ? providerOf(p).promptArgs(prompt) : [];
  const guardPrefix = guardBin ? '[ -d "$1" ] && export PATH="$1:$PATH" HERDR_GUARD_SESSION="${HC_SESSION:-default}"; ' : "";
  const guardArgs = guardBin ? [guardBin] : [];
  const { prefix: envAssign, values: envValues } = envPrefix(env, 1 + guardArgs.length);
  const shift = guardArgs.length + envValues.length;
  const ref = (from) => (_, i) => ` ${pos(i + from)}`;
  return shellArgv(
    `${guardPrefix}${envAssign}${p.launcher}${args.map(ref(lead.length + 1 + shift)).join("")}${lead.map(ref(1 + shift)).join("")}`,
    ...guardArgs,
    ...envValues,
    ...lead,
    ...args,
  );
}

// Agents write only their checkout and the reports folder, each by its own CLI's flags (lib/providers.js). `root` is
// that checkout; a reviewer needs it.
// RUN_SANDBOX = true also keeps Bash in the OS sandbox, where builds that need the network or a cache outside the
// checkout (SwiftPM, a first npm install) fail.
export function runArgsFor(key, role, { home, userHome, root = null }) {
  if (role === "reviewer" && !root) throw Error("A reviewer needs its checkout");
  return providerFor(key).runArgs({ role, home, root, userHome, sandboxed: config.RUN_SANDBOX === true, config });
}

// A run's tabs say their role first, so a cut name still tells the writer from the reviewer.
export const runTab = (role, branch) => `${role === "reviewer" ? "Reviewer" : "Writer"} · ${branch.replace(/^run\//, "").replace(/-[0-9a-f]{6}$/, "")}`;
export const guardBinOf = (appHome) => `${appHome}/relevo-workflow/guard/bin`;
export const reportsFolderOf = (appHome) => `${appHome}/relevo-workflow/reports`;

const normFolder = (p) => String(p ?? "").replace(/\/+$/, "");

// The space an agent's tab goes in: the folder's own, else the repo's; none asks for a new space.
export const spaceFor = (spaces, { name, folder }) => {
  const target = normFolder(folder);
  return spaces.find((s) => !s.machine && target && normFolder(s.folder) === target)
    ?? spaces.find((s) => !s.machine && s.name === name) ?? null;
};
