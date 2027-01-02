import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake } from "./fake/herdr.mjs";
import { fakeCx, flush } from "./fake/ui.mjs";
import { summarizeDiagnostics } from "../lib/diagnostics.js";
import { PROVIDERS } from "../lib/providers.js";
import { shellArgs, shellScript } from "../lib/session-env.js";

const { readCodexHealth } = await import("../codex-health.js");
const { Settings } = await import("../settings.js");

beforeEach(() => resetFake());

// A login shell whose files print a line of their own, then the CLI. `on(role, args)` answers for the arguments tried.
let tried;
function codex(version, on = () => ({ code: 0 })) {
  tried = [];
  fake.exec = (cmd, args) => {
    if (shellScript(args) == null) return { code: 0, stdout: "ok" };
    const rest = shellArgs(args);
    const shell = { stdout: "welcome 9.9.9\n", stderr: "nvm: a deprecated setting\n" };
    if (rest[0] === "--version") return version ? { code: 0, stdout: `${shell.stdout}codex-cli ${version}\n`, stderr: shell.stderr } : { code: 127, ...shell };
    if (rest.slice(-2).join(" ") !== "features list") return { code: 0 };
    const role = rest.some((a) => a.startsWith("default_permissions=")) ? "reviewer" : "writer";
    tried.push([role, rest]);
    const r = on(role, rest);
    return { ...r, stderr: `${shell.stderr}${r.stderr ?? ""}` };
  };
}
const row = async () => summarizeDiagnostics({ codex: await readCodexHealth() }).find((r) => r.id === "codex");

test("Health tries the arguments a writer and a reviewer start with, and never a prompt", async () => {
  codex("1.0.0");
  assert.deepEqual(await row(), { id: "codex", label: "Codex CLI", status: "ok", detail: "codex 1.0.0 takes Relevo's options" });
  const [writer, reviewer] = ["writer", "reviewer"].map((role) => tried.find(([r]) => r === role)[1]);
  for (const args of [writer, reviewer]) {
    assert.deepEqual(args.slice(-2), ["features", "list"], "a command that opens no session");
    assert.ok(args.includes('model_reasoning_effort="high"'));
  }
  assert.deepEqual([writer, reviewer].map((args) => args.find((a) => a.startsWith("service_tier="))).sort(),
    PROVIDERS.codex.speeds.filter((s) => s !== "standard").map((s) => `service_tier="${s}"`).sort(), "every faster tier is tried");
  assert.ok(writer.includes("--ask-for-approval") && writer.includes("--add-dir"));
  assert.ok(reviewer.some((a) => a.startsWith("permissions.")) && reviewer.some((a) => a.includes('trust_level="untrusted"')));
});

test("Health says what Codex refused, and for which agent", async () => {
  codex("2.0.0", () => ({ code: 2, stderr: "error: unexpected argument '--add-dir' found\n\nUsage: codex [OPTIONS]\n\nFor more information, try '--help'.\n" }));
  assert.deepEqual(await row().then((r) => [r.status, r.detail]),
    ["bad", "codex 2.0.0 refuses how a writer starts: unexpected argument '--add-dir' found"]);
  codex("2.0.0", (role) => (role === "writer" ? { code: 0 }
    : { code: 1, stderr: "Error: failed to load configuration\n\nCaused by:\n    unknown permission profile\n" }));
  assert.deepEqual(await row().then((r) => [r.status, r.detail]),
    ["bad", "codex 2.0.0 refuses how a reviewer starts: failed to load configuration: unknown permission profile"]);
});

test("Health warns about a deprecation Codex prints, not about the shell's own", async () => {
  codex("3.0.0", (role) => ({ code: 0, stderr: role === "writer" ? "warning: `-c service_tier` is deprecated\n" : "" }));
  assert.deepEqual(await row().then((r) => [r.status, r.detail]), ["warn", "codex 3.0.0: warning: `-c service_tier` is deprecated"]);
});

test("Health warns when Codex is missing or doesn't answer", async () => {
  codex(null);
  assert.deepEqual(await row().then((r) => [r.status, r.detail]), ["warn", "codex did not say its version"]);
  assert.equal(tried.length, 0);
  codex("4.0.0", () => ({ code: -1 }));
  assert.deepEqual(await row().then((r) => [r.status, r.detail]), ["warn", "codex 4.0.0 did not answer for a writer"]);
});

test("Health tries a version that passed once, and any other again", async () => {
  codex("5.0.0"); await row();
  codex("5.0.0"); assert.equal((await row()).status, "ok");
  assert.equal(tried.length, 0, "the same version is not tried again");
  codex("5.0.1", () => ({ code: 2, stderr: "error: no\n" })); assert.equal((await row()).status, "bad");
  assert.equal(tried.length, 2, "an update is");
  codex("5.0.1"); assert.equal((await row()).status, "ok", "a refused version is tried on every read");
});

test("Settings shows the Codex row beside the others", async () => {
  codex("6.0.0");
  const s = new Settings();
  s.init({}, fakeCx()); await flush();
  assert.equal(s.health.find((r) => r.id === "codex")?.status, "ok");
  assert.equal(summarizeDiagnostics({}).some((r) => r.id === "codex"), false, "no row with Codex off");
  s.close();
});

test("Health ignores non-TTY bash job-control warnings with varying process group ids", async () => {
  let seq = 100;
  fake.exec = (_cmd, args) => {
    seq += 1;
    const noise = `bash: cannot set terminal process group (${seq}): Inappropriate ioctl for device\nbash: no job control in this shell\n`;
    if (args.includes("--version")) return { code: 0, stdout: "codex-cli 7.0.0\n", stderr: noise };
    if (args.slice(-2).join(" ") === "features list") return { code: 1, stdout: "", stderr: noise };
    return { code: 0, stdout: "", stderr: "" };
  };
  const health = await readCodexHealth();
  assert.equal(health.problem, "");
  assert.deepEqual(
    summarizeDiagnostics({ codex: health }).find((r) => r.id === "codex"),
    { id: "codex", label: "Codex CLI", status: "warn", detail: "codex 7.0.0 did not answer for a writer" },
  );
});
