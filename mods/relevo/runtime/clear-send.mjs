// Runs `/clear`, waits until the agent returns to idle/done, then sends the follow-up prompt in one detached process.
// The prompt travels in a private 0600 file (never process argv) and is deleted immediately on read.
import fs from "node:fs";
import path from "node:path";
import { withLimit } from "./host.mjs";

const CLEAR_LIMIT_MS = 30000;
const WAIT_STEP_MS = 400;
const WAIT_TRIES = 40;
const ADDRESS_RE = /^[\w./-]{1,120}$/;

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

export async function clearAndSend({ userHome, payload, host, limitMs = CLEAR_LIMIT_MS }) {
  const { address, promptFile } = payload ?? {};
  if (typeof address !== "string" || !ADDRESS_RE.test(address)) throw Error("Invalid agent address");
  if (typeof promptFile !== "string" || !path.isAbsolute(promptFile)) throw Error("Missing prompt file");
  const promptsDir = path.join(userHome, ".local/state/relevo/prompts");
  const prompt = readAndDeletePrompt(promptFile, promptsDir);
  if (!prompt) throw Error("Empty prompt");

  return withLimit(limitMs, "Timed out waiting for /clear to settle", async (over) => {
    const clear = await host.exec("hc", ["send", address, "/clear"]);
    if (clear.code !== 0) throw Error(clear.stderr?.trim().split("\n")[0] || "Could not send /clear");
    // Give the agent a moment to process /clear and return to a resting state before sending the prompt.
    await host.sleep(600);
    for (let i = 0; i < WAIT_TRIES && !over(); i += 1) {
      const rec = await host.record(address);
      if (!rec) throw Error("Agent is no longer running");
      if (rec.status === "blocked") throw Error("Agent is waiting for confirmation after /clear");
      if (rec.status === "idle" || rec.status === "done") break;
      await host.sleep(WAIT_STEP_MS);
    }
    if (over()) throw Error("Timed out waiting for /clear");
    const sent = await host.exec("hc", ["send", address, prompt]);
    if (sent.code !== 0) throw Error(sent.stderr?.trim().split("\n")[0] || "Could not send message after /clear");
    return { ok: true, address };
  });
}
