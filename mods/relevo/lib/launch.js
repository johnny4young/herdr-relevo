// The configured accounts and the command that starts an agent on one: the app and the runtime's own processes read both here.
import * as config from "../config.js";
import { PROVIDERS, providerOf } from "./providers.js";
import { accountDialogEnv, newOutcomeId } from "./handoff.js";
import { shellArgv } from "./session-env.js";
import { SESSION_UUID } from "./elsewhere.js";
import { DEFAULT_CODEX_HOME, codexHomeEnvPrefix, configuredCodexAccounts, hasExplicitCodexAccounts } from "./codex-home.js";

// `file` is the statusline's quota snapshot for that account.
const withFile = (a, provider) => ({ ...a, provider: a.provider ?? provider, file: `quota-${a.key}.json` });
export const ACCOUNTS = (config.ACCOUNTS ?? []).map((a) => withFile(a, "claude"));
export const CODEX_ACCOUNTS = configuredCodexAccounts(config, PROVIDERS.codex.chip).map((a) => withFile(a, "codex"));
export const CODEX = CODEX_ACCOUNTS[0];
const DEFAULT_CODEX = withFile(configuredCodexAccounts({}, PROVIDERS.codex.chip)[0], "codex");
// The other CLIs with one login each, added from Reviews when Relevo finds them.
export const OTHERS = (config.OTHER_CLIS ?? []).map((a) => withFile(a, a.provider));
export const isExplicitCodexList = () => hasExplicitCodexAccounts(config) || CODEX_ACCOUNTS.length > 1;

// Every account the config names, on or off.
export const allAccounts = () => [...ACCOUNTS, ...CODEX_ACCOUNTS, ...OTHERS];
export const findAccount = (key) => allAccounts().find((p) => p.key === key) ?? null;
// A one-login CLI running here without its account in the config is still itself, not the first Claude account.
// "codex" was the only Codex account, on ~/.codex: whichever account has that folder now takes its place.
const unlisted = (key) => {
  if (key === "codex") return CODEX_ACCOUNTS.find((a) => a.home === DEFAULT_CODEX_HOME) ?? null;
  const p = Object.hasOwn(PROVIDERS, key ?? "") ? PROVIDERS[key] : null;
  return p?.chip && !p.caps.accounts ? withFile({ key: p.key, launcher: p.bin, ...p.chip }, p.key) : null;
};
// The account a key names, or null once none has it: work never moves to another account by itself.
export const resolveAccount = (key) => findAccount(key) ?? unlisted(key);
// To show one. To launch, launchAccount.
export const accountOf = (key) => resolveAccount(key) ?? (key === "codex" ? DEFAULT_CODEX : ACCOUNTS[0]);
export function launchAccount(key) {
  const account = resolveAccount(key);
  if (!account) throw Error(`The account "${key ?? "unknown"}" is not set up, so nothing started. Choose another one.`);
  return account;
}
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

const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;

// Codex's shared server runs an agent's commands outside its terminal, so relevo-secret would take the agent for a person.
// The launcher is tried with the flag and --remote, which Codex refuses together in a session but not with --version: it
// exits 2 if the launcher already passes either, as Codex before 0.156 does. Only that older one also refuses them after
// `resume`, and any failure but the launcher's own choice gets a notice. Inside eval, a launcher that ends in a comment
// spoils only the tries.
export function sessionCommand(provider, launcher, args = []) {
  if (provider !== PROVIDERS.codex || args.some((a) => /^--remote(=|$)/.test(a))) return launcher;
  const works = (rest) => `( ${launcher} ${rest} ) </dev/null >/dev/null 2>&1`;
  const both = "--no-daemon --remote ws://127.0.0.1:1";
  const tries = `if ${works(`${both} --version`)}; then relevo_flag=--no-daemon relevo_known=1; `
    + `elif [ $? -eq 2 ] && ${works(`resume ${both} --help`)}; then relevo_known=1; fi`;
  return `relevo_flag=; relevo_known=; eval ${quote(tries)} 2>/dev/null; `
    + '[ -n "$relevo_known" ] || echo "Relevo: Codex did not take --no-daemon, so its commands can run outside this terminal." >&2; '
    + `${launcher} $relevo_flag`;
}

// `args` go before the prompt as positional parameters, never into the shell text. `session: false` is for a command that
// opens no session, such as `codex sandbox`.
export function launchArgv(key, prompt, args = [], { guardBin = null, env = null, session = true } = {}) {
  const p = launchAccount(key), lead = prompt ? providerOf(p).promptArgs(prompt) : [];
  const guardPrefix = guardBin ? '[ -d "$1" ] && export PATH="$1:$PATH" HERDR_GUARD_SESSION="${HC_SESSION:-default}"; ' : "";
  const guardArgs = guardBin ? [guardBin] : [];
  const { prefix: codexPrefix, values: codexValues } = codexHomeEnvPrefix(p, {
    explicitList: isExplicitCodexList(),
    start: 1 + guardArgs.length,
    pos,
  });
  const { prefix: envAssign, values: envValues } = envPrefix(env, 1 + guardArgs.length + codexValues.length);
  const shift = guardArgs.length + codexValues.length + envValues.length;
  const command = session ? sessionCommand(providerOf(p), p.launcher, args) : p.launcher;
  const ref = (from) => (_, i) => ` ${pos(i + from)}`;
  return shellArgv(
    `${guardPrefix}${codexPrefix}${envAssign}${command}${args.map(ref(lead.length + 1 + shift)).join("")}${lead.map(ref(1 + shift)).join("")}`,
    ...guardArgs,
    ...codexValues,
    ...envValues,
    ...lead,
    ...args,
  );
}

// Where a panel leaves a message for the runtime to send, under the home folder.
export const PROMPTS = ".local/state/relevo/prompts";

// A copy of a Claude session that goes on by itself: two programs writing one session file would damage it.
export function forkArgv(key, id, prompt = null, { accountDialog = config.HANDOFF_ACCOUNT_DIALOG } = {}) {
  if (!SESSION_UUID.test(id ?? "")) throw Error("Invalid session id");
  // Claude would take a message that starts with a dash as an option.
  return launchArgv(key, prompt?.startsWith("-") ? ` ${prompt}` : prompt, ["--resume", id, "--fork-session"], { env: accountDialogEnv(accountDialog) });
}

export const newSessionId = () => (globalThis.crypto?.randomUUID?.() ?? newOutcomeId());

// No rule can keep a reviewer from a login whose folder isn't known.
export function refuseUnknownHomes() {
  const invalid = CODEX_ACCOUNTS.find((a) => a.invalidHome);
  if (invalid) throw Error(`Set the Codex home of ${invalid.label} in Settings: a reviewer could read its login`);
}

// Agents write only their checkout and the reports folder, each by its own CLI's flags (lib/providers.js). `root` is
// that checkout; a reviewer needs it.
// RUN_SANDBOX = true also keeps Bash in the OS sandbox, where builds that need the network or a cache outside the
// checkout (SwiftPM, a first npm install) fail.
export function runArgsFor(key, role, { home, userHome, root = null, sessionId = null }) {
  if (role === "reviewer" && !root) throw Error("A reviewer needs its checkout");
  if (role === "reviewer") refuseUnknownHomes();
  return providerOf(launchAccount(key)).runArgs({ role, home, root, userHome, sandboxed: config.RUN_SANDBOX === true, config, sessionId });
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
