import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake } from "./fake/herdr.mjs";
import { fakeCx, flush } from "./fake/ui.mjs";
import { summarizeDiagnostics } from "../lib/diagnostics.js";
import { PROVIDERS } from "../lib/providers.js";

const { readCodexHealth } = await import("../codex-health.js");
const { Settings } = await import("../settings.js");

beforeEach(() => resetFake());

// A login shell whose files print a line of their own, then the CLI. `on(role, args)` answers for the arguments tried.
let tried;
function codex(version, on = () => ({ code: 0 })) {
  tried = [];
  fake.exec = (cmd, args) => {
    const at = args.indexOf("-ilc");
    if (at < 0) return { code: 0, stdout: "ok" };
    const rest = args.slice(at + 3);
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

test("Health tries the arguments a writer and a reviewer start with, including every non-standard speed, and never a prompt", async () => {
  codex("1.0.0");
  assert.deepEqual(await row(), { id: "codex", label: "Codex CLI", status: "ok", detail: "codex 1.0.0 takes Relevo's options" });
  const speeds = PROVIDERS.codex.speeds.filter((s) => s !== "standard");
  const writer = tried.find(([r]) => r === "writer")?.[1];
  const reviewers = tried.filter(([r]) => r === "reviewer").map(([, args]) => args);
  assert.ok(writer, "writer probed");
  assert.equal(reviewers.length, speeds.length, "reviewer probed for each non-standard speed");
  for (const args of [writer, ...reviewers]) {
    assert.deepEqual(args.slice(-2), ["features", "list"], "a command that opens no session");
    assert.ok(args.includes('model_reasoning_effort="high"'));
  }
  assert.ok(writer.includes(`service_tier="${speeds[0]}"`));
  for (const speed of speeds) {
    assert.ok(reviewers.some((args) => args.includes(`service_tier="${speed}"`)), `service_tier="${speed}" probed`);
  }
  assert.ok(writer.includes("--ask-for-approval") && writer.includes("--add-dir"));
  assert.ok(reviewers.every((args) => args.some((a) => a.startsWith("permissions.")) && args.some((a) => a.includes('trust_level="untrusted"'))));
});

test("Health catches a refusal or deprecation on ultrafast service_tier and does not cache the version", async () => {
  codex("1.5.0", (_role, args) => (args.includes('service_tier="ultrafast"')
    ? { code: 1, stderr: "Error: invalid value 'ultrafast' for service_tier\n" }
    : { code: 0 }));
  assert.deepEqual(await row().then((r) => [r.status, r.detail]),
    ["bad", "codex 1.5.0 refuses how a reviewer starts: invalid value 'ultrafast' for service_tier"]);

  codex("1.5.0", (_role, args) => (args.includes('service_tier="ultrafast"')
    ? { code: 0, stderr: "warning: service_tier=\"ultrafast\" is deprecated\n" }
    : { code: 0 }));
  assert.deepEqual(await row().then((r) => [r.status, r.detail]),
    ["warn", "codex 1.5.0: warning: service_tier=\"ultrafast\" is deprecated"]);
  assert.ok(tried.length >= 3, "refused/warned version was not cached");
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
  const expectedProbes = 1 + PROVIDERS.codex.speeds.filter((s) => s !== "standard").length;
  assert.equal(tried.length, expectedProbes, "an update is");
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
