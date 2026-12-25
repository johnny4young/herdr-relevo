// Forks a Claude Desktop session into a new Herdr tab using `--resume <uuid> --fork-session`, optionally delivering
// a reply prompt read from a private 0600 file so prompt text never appears in process argv.
import fs from "node:fs";
import path from "node:path";
import { accountOf, findAccount, launchArgv, providerFor } from "../lib/launch.js";
import { SESSION_UUID } from "../lib/elsewhere.js";

function readAndDeletePrompt(promptFile, allowedDir) {
  const full = path.resolve(promptFile);
  const base = path.resolve(allowedDir);
  if (!full.startsWith(`${base}${path.sep}`)) throw Error("Prompt file outside state folder");
  const st = fs.lstatSync(full);
  if (!st.isFile() || st.isSymbolicLink()) throw Error("Prompt file is unsafe");
  const text = fs.readFileSync(full, "utf8");
  fs.rmSync(full, { force: true });
  return text.trim();
}

export async function forkDesktop({ userHome, payload, host }) {
  const { account, sessionId, cwd, project, title = null, promptFile = null } = payload ?? {};
  if (!findAccount(account)) throw Error("Unknown account");
  if (!SESSION_UUID.test(String(sessionId ?? ""))) throw Error("Invalid session id");
  if (!path.isAbsolute(cwd ?? "")) throw Error("Session folder must be an absolute path");
  let prompt = null;
  if (promptFile) {
    if (typeof promptFile !== "string" || !path.isAbsolute(promptFile)) throw Error("Invalid prompt file");
    prompt = readAndDeletePrompt(promptFile, path.join(userHome, ".local/state/relevo/prompts"));
  }
  const acct = accountOf(account);
  const env = providerFor(account).key === "claude" ? { CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: "1" } : null;
  const argv = launchArgv(account, prompt || null, ["--resume", sessionId, "--fork-session"], { env });
  const name = String(project || path.basename(cwd) || "Desktop").slice(0, 60);
  const tab = `${String(title || name).slice(0, 24)} · ${acct.letter}`;
  const terminal = await host.openTab({ name, folder: cwd, tab, argv });
  return { ok: true, terminal, tab };
}
