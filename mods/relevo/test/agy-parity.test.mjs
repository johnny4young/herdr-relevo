// Regression tests for Antigravity first-class parity: transcript parsing, terminal matching, prose questions,
// outside-Herdr sessions, multi-provider SessionFinder, and skill capability.
import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake } from "./fake/herdr.mjs";
import { fakeCx, find, text, click, flush } from "./fake/ui.mjs";
import { agyToolWords, matchAgyTerminal, parseAgyTail, agyResumeArgv } from "../lib/agy.js";
import { PROVIDERS } from "../lib/providers.js";
import { parseCodexIndex, providerOfSession } from "../lib/sessions.js";

const { AGY_SESSIONS, openAgySession } = await import("../agy-watch.js");
const { SessionFinder } = await import("../sessions.js");
const { Inbox } = await import("../inbox.js");
const { AGENT_CONTEXT } = await import("../usage-scan.js");

const UUID_A = "16a41124-baa5-4535-944e-803e82d86fdf";
const UUID_B = "22b41124-baa5-4535-944e-803e82d86aaa";

beforeEach(() => resetFake());

test("parseAgyTail extracts model, 1M context, live tool verb, cwd, and prose question", () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const ts = new Date((nowSec - 10) * 1000).toISOString();
  const workingTranscript = [
    JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: ts, content: "Fix the auth middleware" }),
    JSON.stringify({
      step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", created_at: ts,
      model: "gemini-4-neon-high", input_tokens: 18000, cache_read_tokens: 240000, output_tokens: 600,
      tool_calls: [{ name: "edit_file", args: { Path: "/work/acme-api/src/auth.js" } }],
    }),
  ].join("\n");
  const w = parseAgyTail(workingTranscript, { path: `/h/.gemini/antigravity/brain/${UUID_A}/transcript.jsonl`, nowSec });
  assert.equal(w.id, UUID_A);
  assert.equal(w.model, "gemini-4-neon-high");
  assert.equal(w.context, 258000);
  assert.equal(w.maxWindow, 1000000);
  assert.equal(w.state, "working");
  assert.equal(w.doing, "editing auth.js");
  assert.equal(w.cwd, "/work/acme-api/src");
  assert.equal(w.title, "Fix the auth middleware");

  const questionTranscript = [
    JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: ts, content: "Deploy config" }),
    JSON.stringify({
      step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: ts,
      model: "gemini-4-neon-high", input_tokens: 5000, cache_read_tokens: 20000, output_tokens: 120,
      content: "I prepared the migration. Should I run it against staging first?",
    }),
  ].join("\n");
  const q = parseAgyTail(questionTranscript, { id: UUID_B, nowSec });
  assert.equal(q.state, "blocked");
  assert.equal(q.question, "Should I run it against staging first?");
});

test("agyToolWords formats tool calls and agyResumeArgv validates UUID safely", () => {
  assert.equal(agyToolWords({ name: "run_command", args: { toolSummary: "Run unit tests" } }), "run unit tests");
  assert.equal(agyToolWords({ name: "read_file", args: { AbsolutePath: JSON.stringify("/w/app/ui.js") } }), "reading ui.js");
  assert.equal(agyToolWords({ name: "grep_search", args: {} }), "searching the code");
  assert.equal(agyToolWords({ name: "search_web", args: {} }), "searching the web");
  assert.equal(PROVIDERS.agy.caps.skills, true);

  const argv = agyResumeArgv(UUID_A);
  assert.ok(argv.some((a) => String(a).includes("agy")));
  assert.ok(argv.includes("--resume"));
  assert.ok(argv.includes(UUID_A));
  assert.throws(() => agyResumeArgv("bad; rm -rf /"), /Invalid Antigravity session id/);
});

test("matchAgyTerminal matches by transcript label or cwd and openAgySession launches resume tab", () => {
  const s1 = { id: UUID_A, cwd: "/work/app", project: "app", title: "Refactor auth", at: 200, path: `/h/.gemini/antigravity/brain/${UUID_A}/transcript.jsonl` };
  const s2 = { id: UUID_B, cwd: "/work/other", project: "other", title: "Docs", at: 300 };
  assert.equal(matchAgyTerminal([s1, s2], { address: "t1", cwd: "/work/app" })?.id, UUID_A);
  assert.equal(matchAgyTerminal([s1, s2], { address: "t1", labels: { "agent.transcript": s1.path } })?.id, UUID_A);

  fake.stored[AGY_SESSIONS] = [s1];
  fake.spaces = [{ id: "sp1", name: "app", folder: "/work/app", machine: null }];
  assert.equal(openAgySession(UUID_A), true);
  assert.equal(fake.runs.at(-1)[0], "tab.new");
  assert.ok(fake.runs.at(-1)[1].argv.includes(UUID_A));
});

test("Antigravity prose questions surface in Reviews Needs me", async () => {
  fake.agents = [{ address: "t9", status: "done", app: "agy", pane: "p9", tab_name: "agy" }];
  fake.panes = [{ pane: "p9", terminal: "t9", cwd: "/work/app", branch: "feat/agy" }];
  fake.terminals = [{ address: "t9", state: "live", agent: "agy", labels: {} }];
  fake.stored[AGENT_CONTEXT] = {
    t9: { id: UUID_A, provider: "agy", model: "gemini-4-neon-high", context: 50000, ttl: 300, at: Math.floor(Date.now() / 1000), question: "Ship with default timeout?" },
  };
  fake.exec = (cmd, args) => {
    if (cmd === "gh") return { stdout: JSON.stringify({ data: { viewer: { login: "me", merged: { nodes: [] }, pullRequests: { nodes: [] } }, search: { nodes: [] } } }) };
    if (args.includes("--show-toplevel")) return { stdout: "/work/app\n" };
    if (args.includes("get-url")) return { stdout: "https://github.com/acme/app.git\n" };
    return { stdout: "" };
  };
  const inbox = new Inbox(), cx = fakeCx();
  inbox.init({}, cx);
  await flush();
  await flush();
  const tree = inbox.render(cx);
  const card = find(tree, "in-t9");
  assert.ok(card);
  assert.match(text(card), /Ship with default timeout\?/);
  inbox.close();
});

test("SessionFinder filters Claude, Antigravity, and Codex sessions with Shift+Tab and resumes each provider", async () => {
  const now = Date.now();
  const codexRows = parseCodexIndex(`${Math.floor(now / 1000)}\t/h/.codex/sessions/rollout-${UUID_B}.jsonl\t/work/app\tCheck logs`);
  assert.equal(codexRows.length, 1);
  assert.equal(providerOfSession(codexRows[0]), "codex");

  fake.stored[AGY_SESSIONS] = [{ id: UUID_A, cwd: "/work/app", project: "app", title: "Agy task", at: Math.floor(now / 1000) }];
  fake.props = { overlay: "ov-sess", top: "/work/app" };
  fake.spaces = [{ id: "sp1", name: "app", folder: "/work/app", machine: null }];
  fake.exec = (cmd, args) => {
    if (cmd === "sh" && args[1]?.includes("history.jsonl")) return { stdout: "" };
    if (cmd === "sh" && args[1]?.includes(".codex/sessions")) {
      return { stdout: `${Math.floor(now / 1000)}\t/h/.codex/sessions/rollout-${UUID_B}.jsonl\t/work/app\t\n` };
    }
    return { stdout: "" };
  };
  const finder = new SessionFinder(), cx = fakeCx();
  finder.init({}, cx);
  await flush();
  await flush();
  assert.equal(finder.rows().length, 2);
  // Shift+Tab cycles All -> Claude -> Agy -> Codex
  finder.key({ key: "tab", modifiers: { shift: true } }, cx);
  assert.equal(finder.provider, "claude");
  assert.equal(finder.rows().length, 0);
  finder.key({ key: "tab", modifiers: { shift: true } }, cx);
  assert.equal(finder.provider, "agy");
  assert.equal(finder.rows().length, 1);
  click(find(finder.render(), `session-agy-${UUID_A}`), cx);
  assert.equal(fake.runs.at(-1)[0], "tab.new");
  assert.ok(fake.runs.at(-1)[1].argv.includes("--resume"));
  assert.ok(fake.runs.at(-1)[1].argv.includes(UUID_A));
  finder.close();
});
