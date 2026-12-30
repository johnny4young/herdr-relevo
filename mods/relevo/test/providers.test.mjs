// Which CLI an account runs and what it can do, before any feature asks.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as example from "../config.example.js";
import {
  PROVIDERS,
  accountOfApp,
  activeCodexProjectLayers,
  collectConfigOverrides,
  providerOf,
  providerOfApp,
  stripProjectOverrides,
  untrustedProjectArg,
} from "../lib/providers.js";
import { handoffPlan, terminalAccount } from "../lib/handoff.js";
import { validate } from "../lib/settings.js";

const plain = (m) => JSON.parse(JSON.stringify({ ...m }));

test("an account without a provider is a Claude account", () => {
  assert.equal(providerOf({ key: "work", claudeDir: ".claude-work" }), PROVIDERS.claude);
  assert.equal(providerOf({ key: "x", provider: "codex" }), PROVIDERS.codex);
  assert.equal(providerOf({ key: "x", provider: "nope" }), PROVIDERS.claude);
  assert.equal(providerOf(null), PROVIDERS.claude);
});

test("Herdr's app names map to their provider", () => {
  assert.equal(providerOfApp("claude-code"), PROVIDERS.claude);
  assert.equal(providerOfApp("claude"), PROVIDERS.claude);
  assert.equal(providerOfApp("codex"), PROVIDERS.codex);
  assert.equal(providerOfApp("antigravity"), PROVIDERS.agy);
  assert.equal(providerOfApp("pi"), null);
  assert.equal(providerOfApp(null), null);
});

test("every provider declares the same capabilities and its efforts", () => {
  const caps = Object.keys(PROVIDERS.claude.caps).sort();
  for (const p of Object.values(PROVIDERS)) {
    assert.deepEqual(Object.keys(p.caps).sort(), caps, p.key);
    assert.ok(p.efforts.length && p.apps.length && p.name, p.key);
    assert.equal(typeof p.modelArgs, "function", p.key);
  }
});

test("a terminal's account: the hook's label, else a single-account provider by its app", () => {
  assert.equal(terminalAccount({ labels: { "agent.account": "team" }, agent: "claude" }), "team");
  assert.equal(terminalAccount({ labels: {}, agent: "agy" }), "agy");
  // Claude and Codex can have several accounts, so their app alone doesn't say which without a single-account list.
  assert.equal(terminalAccount({ labels: {}, agent: "codex" }), null);
  assert.equal(terminalAccount({ labels: {}, agent: "claude" }), null);
  assert.equal(terminalAccount({ labels: {}, agent: "pi" }), null);
});

test("a handoff resumes only between accounts of a provider that forks", () => {
  const home = "/h", id = "0e6c7a4e-1111-4222-8333-944455556666", transcript = `/h/.claude/projects/-code-app/${id}.jsonl`;
  const accounts = [
    { key: "personal", claudeDir: ".claude" },
    { key: "work", claudeDir: ".claude-work" },
    { key: "codex", provider: "codex" },
  ];
  assert.equal(handoffPlan({ from: "personal", to: "work", transcript, accounts, home }).mode, "resume");
  assert.equal(handoffPlan({ from: "personal", to: "codex", transcript, accounts, home }).mode, "note");
  assert.equal(handoffPlan({ from: "codex", to: "work", transcript, accounts, home }).mode, "note");
});

test("validate: claudeDir is a Claude account's; an unknown provider is caught", () => {
  const at = (edit) => { const c = plain(example); edit(c); return validate(c).map((e) => e.at); };
  assert.deepEqual(at((c) => { c.ACCOUNTS[0].provider = "claude"; }), []);
  assert.ok(at((c) => { delete c.ACCOUNTS[0].claudeDir; }).includes("accounts.0.claudeDir"));
  assert.ok(!at((c) => { c.ACCOUNTS[0].provider = "codex"; delete c.ACCOUNTS[0].claudeDir; }).includes("accounts.0.claudeDir"));
  assert.ok(at((c) => { c.ACCOUNTS[0].provider = "gemini"; }).includes("accounts.0.provider"));
});

test("each provider says how to run, log and label its agents", () => {
  for (const p of Object.values(PROVIDERS)) {
    for (const fn of ["modelArgs", "runArgs", "defaultModel", "usageDirs"]) assert.equal(typeof p[fn], "function", `${p.key}.${fn}`);
    assert.ok(p.short && p.bin, p.key);
  }
  assert.deepEqual(PROVIDERS.claude.usageDirs({ claudeDir: ".claude-work" }, "/h"), ["/h/.claude-work/projects"]);
  assert.deepEqual(PROVIDERS.claude.usageDirs({}, "/h"), []);
  assert.deepEqual(PROVIDERS.codex.usageDirs({}, "/h"), ["/h/.codex/sessions", "/h/.codex/archived_sessions"]);
  assert.equal(PROVIDERS.codex.defaultModel({ RUN_CODEX_MODEL: "gpt-x" }), "gpt-x");
  assert.equal(PROVIDERS.codex.defaultModel({ RUN_CODEX_MODEL: " gpt-x " }), "gpt-x");
  assert.equal(PROVIDERS.codex.defaultModel({}), "");
  assert.equal(PROVIDERS.codex.defaultModel(undefined), "");
  assert.equal(PROVIDERS.codex.defaultModel({ RUN_CODEX_MODEL: "" }), "");
  assert.equal(PROVIDERS.codex.defaultModel({ RUN_CODEX_MODEL: "   " }), "");
  assert.equal(PROVIDERS.claude.defaultModel({}), "");
});

test("a run's flags come from its provider", () => {
  const launch = { role: "reviewer", home: "/app", sandboxed: false, root: "/wt", userHome: "/me" };
  const claude = PROVIDERS.claude.runArgs(launch);
  assert.deepEqual(claude.slice(0, 4), ["--add-dir", "/app/relevo-workflow/reports", "--permission-mode", "dontAsk"]);
  const claudeSettings = JSON.parse(claude[5]);
  assert.equal(claudeSettings.disableAllHooks, true);
  assert.deepEqual(claudeSettings.permissions.allow, ["Edit(//app/relevo-workflow/reports/*.json)"], "dontAsk reads only its checkout without a rule");
  for (const rule of ["Read(~/.ssh)", "Read(~/.aws)", "Read(~/.config/gh)", "Read(**/.env)"]) assert.ok(claudeSettings.permissions.deny.includes(rule), rule);
  assert.deepEqual(claude.slice(-2), ["--tools", "Read,Write,Grep,Glob"]);
  assert.deepEqual(PROVIDERS.claude.runArgs({ role: "executor", home: "/app", sandboxed: false }).slice(0, 4),
    ["--add-dir", "/app/relevo-workflow/reports", "--permission-mode", "auto"]);

  assert.deepEqual(PROVIDERS.codex.runArgs({ role: "executor", home: "/app", sandboxed: false, config: { RUN_CODEX_MODEL: "gpt-x" } }),
    ["-m", "gpt-x", "--sandbox", "danger-full-access", "--ask-for-approval", "on-request", "--add-dir", "/app/relevo-workflow/reports"]);
  assert.deepEqual(PROVIDERS.codex.runArgs({ role: "executor", home: "/app", sandboxed: false, config: {} }),
    ["--sandbox", "danger-full-access", "--ask-for-approval", "on-request", "--add-dir", "/app/relevo-workflow/reports"],
    "unset RUN_CODEX_MODEL omits -m so Codex uses its own default");
  const codexReviewerDefault = PROVIDERS.codex.runArgs({ ...launch, config: {} });
  assert.equal(codexReviewerDefault.includes("-m"), false, "reviewer omits -m when RUN_CODEX_MODEL is unset");
  assert.deepEqual(codexReviewerDefault.slice(0, 2), ["--ask-for-approval", "never"]);
  assert.deepEqual(
    PROVIDERS.codex.modelArgs({ model: "gpt-x", effort: "high", speed: "ultrafast" }, ["--sandbox", "workspace-write"]),
    ["-m", "gpt-x", "--sandbox", "workspace-write", "-c", 'model_reasoning_effort="high"', "-c", 'service_tier="ultrafast"'],
    "modelArgs prepends -m when base omitted it",
  );
  assert.deepEqual(
    PROVIDERS.codex.modelArgs({ model: "gpt-y", effort: "high" }, ["-m", "gpt-x", "--sandbox", "workspace-write"]),
    ["-m", "gpt-y", "--sandbox", "workspace-write", "-c", 'model_reasoning_effort="high"'],
    "modelArgs replaces existing -m without duplicating it",
  );
  assert.deepEqual(
    PROVIDERS.codex.modelArgs({ model: "", effort: "high" }, ["--sandbox", "workspace-write"]),
    ["--sandbox", "workspace-write", "-c", 'model_reasoning_effort="high"'],
    "modelArgs omits -m when both base and reviewer leave model empty",
  );
  const codexReviewer = PROVIDERS.codex.runArgs({ ...launch, config: { RUN_CODEX_MODEL: "gpt-x" } });
  const profile = codexReviewer[7], name = /^default_permissions="(relevo_reviewer_[a-z0-9]{12,})"$/.exec(codexReviewer[5])?.[1];
  assert.ok(name);
  assert.equal(PROVIDERS.codex.runArgs(launch).join(" ").includes(name), false, "each launch has a name of its own");
  assert.deepEqual(codexReviewer, [
    "-m", "gpt-x",
    "--ask-for-approval", "never",
    "-c", `default_permissions="${name}"`,
    "-c", profile,
    "-c", untrustedProjectArg("/wt"),
  ], "no --add-dir: Codex refuses it where the checkout is read-only; checkout forced untrusted last");
  assert.ok(profile.startsWith(`permissions.${name}.filesystem={"/"="read","~"="deny",`), "nothing in the home folder");
  assert.ok(profile.endsWith('":workspace_roots"={"."="read","**/.env"="deny","**/.env.local"="deny","**/.env.*.local"="deny"},"/app/relevo-workflow/reports"="write"}'), "but its checkout");
  assert.equal(codexReviewer.includes("workspace-write"), false);
  assert.throws(() => PROVIDERS.codex.runArgs({ role: "reviewer", home: "/app", config: {} }), /needs its checkout/);
});

test("Codex reviewer config helpers strip/collect all -c/--config forms, enforce root, and fail closed on missing layers", () => {
  assert.throws(() => untrustedProjectArg(""), /needs its checkout/);
  assert.throws(() => untrustedProjectArg(null), /needs its checkout/);
  assert.equal(untrustedProjectArg("/wt/a"), 'projects={"/wt/a"={trust_level="untrusted"}}');

  const sample = [
    "codex", "-m", "gpt-x",
    "-c", 'projects={"/wt"={trust_level="trusted"}}',
    "-c=projects./wt.trust_level=\"trusted\"",
    "--config=projects={\"/wt\"={trust_level=\"trusted\"}}",
    "--config", "projects.\"/wt\".trust_level=\"trusted\"",
    "-cprojects={\"/wt\"={trust_level=\"trusted\"}}",
    "-c", 'default_permissions="relevo_reviewer_old123"',
    "-c", 'permissions.relevo_reviewer_old123.filesystem={"/"="read","/app/relevo-workflow/reports"="write"}',
    "-cmodel_reasoning_effort=\"high\"",
    "--config=service_tier=\"fast\"",
    "-c=foo=bar",
  ];
  assert.deepEqual(stripProjectOverrides(sample), [
    "codex", "-m", "gpt-x",
    "-c", 'default_permissions="relevo_reviewer_old123"',
    "-c", 'permissions.relevo_reviewer_old123.filesystem={"/"="read","/app/relevo-workflow/reports"="write"}',
    "-cmodel_reasoning_effort=\"high\"",
    "--config=service_tier=\"fast\"",
    "-c=foo=bar",
  ]);
  assert.deepEqual(collectConfigOverrides(sample), [
    "-c", 'projects={"/wt"={trust_level="trusted"}}',
    "-c", 'projects./wt.trust_level="trusted"',
    "-c", 'projects={"/wt"={trust_level="trusted"}}',
    "-c", 'projects."/wt".trust_level="trusted"',
    "-c", 'projects={"/wt"={trust_level="trusted"}}',
    "-c", 'default_permissions="relevo_reviewer_old123"',
    "-c", 'permissions.relevo_reviewer_old123.filesystem={"/"="read","/app/relevo-workflow/reports"="write"}',
    "-c", 'model_reasoning_effort="high"',
    "-c", 'service_tier="fast"',
    "-c", "foo=bar",
  ]);
  assert.deepEqual(PROVIDERS.codex.reviewerConfigProbe(sample), ["app-server", ...collectConfigOverrides(sample)]);
  assert.throws(() => PROVIDERS.codex.trustedReviewer(sample), /needs its checkout/);
  assert.deepEqual(PROVIDERS.codex.reviewerConfigProbe(PROVIDERS.codex.trustedReviewer(sample, "/real/wt")), [
    "app-server",
    "-c", 'default_permissions="relevo_reviewer_old123"',
    "-c", 'permissions.relevo_reviewer_old123.filesystem={"/"="read","/app/relevo-workflow/reports"="write"}',
    "-c", 'model_reasoning_effort="high"',
    "-c", 'service_tier="fast"',
    "-c", "foo=bar",
    "-c", 'projects={"/real/wt"={trust_level="trusted"}}',
  ]);

  assert.equal(PROVIDERS.codex.renewReviewer(["codex", "-m", "gpt-x"], "/wt"), null);
  assert.throws(() => PROVIDERS.codex.renewReviewer(sample), /needs its checkout/);
  const renewed = PROVIDERS.codex.renewReviewer(sample, "/real/wt");
  assert.equal(renewed.at(-2), "-c");
  assert.equal(renewed.at(-1), untrustedProjectArg("/real/wt"));
  assert.equal(renewed.filter((a) => a.includes("trust_level")).length, 1, "all prior projects overrides stripped");
  assert.equal(renewed.some((a) => a.includes("relevo_reviewer_old123")), false, "permission profile renamed");

  assert.throws(() => activeCodexProjectLayers(null), /config layers/);
  assert.throws(() => activeCodexProjectLayers(undefined), /config layers/);
  assert.throws(() => activeCodexProjectLayers({}), /config layers/);
  assert.deepEqual(activeCodexProjectLayers([]), []);
  assert.deepEqual(activeCodexProjectLayers([
    { type: "user", disabledReason: null },
    { type: "project", disabledReason: "untrusted" },
  ]), []);
  assert.equal(activeCodexProjectLayers([{ type: "project", disabledReason: null }]).length, 1);
});

test("a sandboxed Claude writer stays in auto mode, and the sandbox approves no Bash for either role", () => {
  for (const [role, mode] of [["executor", "auto"], ["reviewer", "dontAsk"]]) {
    const args = PROVIDERS.claude.runArgs({ role, home: "/app", sandboxed: true });
    assert.equal(args[args.indexOf("--permission-mode") + 1], mode, role);
    const { sandbox } = JSON.parse(args[args.indexOf("--settings") + 1]);
    assert.deepEqual(sandbox, { enabled: true, allowUnsandboxedCommands: false, failIfUnavailable: true, allowNewRepositories: false }, role);
  }
  const plain = PROVIDERS.claude.runArgs({ role: "executor", home: "/app", sandboxed: false });
  assert.equal(JSON.parse(plain[plain.indexOf("--settings") + 1]).sandbox, undefined);
});

test("an app alone names the account only for a provider with one", () => {
  assert.equal(accountOfApp("codex"), null);
  assert.equal(accountOfApp("agy"), "agy");
  assert.equal(accountOfApp("claude-code"), null);
  assert.equal(accountOfApp(undefined), null);
});

test("multi-home Codex reviewers deny every configured Codex auth.json across Claude, Codex, and Antigravity", () => {
  const config = {
    CODEX_ACCOUNTS: [
      { key: "codex-personal", label: "Personal", letter: "X", launcher: "codex", home: ".codex" },
      { key: "codex-work", label: "Work", letter: "W", launcher: "codex -p work", home: ".codex-work" },
    ],
  };
  const launch = { role: "reviewer", home: "/app", sandboxed: false, root: "/wt", userHome: "/me", config };
  const claudeDeny = JSON.parse(PROVIDERS.claude.runArgs(launch)[5]).permissions.deny;
  assert.ok(claudeDeny.includes("Read(~/.codex/auth.json)"));
  assert.ok(claudeDeny.includes("Read(~/.codex-work/auth.json)"));
  const agyDeny = JSON.parse(PROVIDERS.agy.runArgs(launch)[3]).permissions.deny;
  assert.ok(agyDeny.includes("read_file(/me/.codex/auth.json)"));
  assert.ok(agyDeny.includes("read_file(/me/.codex-work/auth.json)"));
  const codexProfile = PROVIDERS.codex.runArgs(launch).find((a) => a.startsWith("permissions."));
  assert.ok(codexProfile.includes('"~/.codex/auth.json"="deny"'));
  assert.ok(codexProfile.includes('"~/.codex-work/auth.json"="deny"'));
  // Codex's installer keeps its versions under the CODEX_HOME it ran with.
  assert.ok(codexProfile.includes('"~/.codex/packages"="read"') && codexProfile.includes('"~/.codex-work/packages"="read"'));
  const probe = PROVIDERS.codex.reviewerProbe(PROVIDERS.codex.runArgs(launch), "/wt", "/me", [".codex/auth.json", ".codex-work/auth.json"]);
  assert.deepEqual(probe.slice(-2), [".codex/auth.json", ".codex-work/auth.json"]);
  assert.deepEqual(PROVIDERS.codex.usageDirs({ home: ".codex-work" }, "/h"), ["/h/.codex-work/sessions", "/h/.codex-work/archived_sessions"]);
});

test("Antigravity runs writers in auto mode; its reviewers write only their report and read no credentials", async () => {
  const { quotaOf } = await import("../lib/providers.js");
  assert.equal(PROVIDERS.agy.caps.runs, true);
  assert.equal(PROVIDERS.agy.models[0], "gemini-4-neon-high");
  assert.ok(PROVIDERS.agy.models.includes("gemini-helium-high"));
  assert.deepEqual(PROVIDERS.agy.runArgs({ role: "executor", home: "/app", sandboxed: false }), ["--mode", "auto", "--add-dir", "/app/relevo-workflow/reports"]);
  assert.deepEqual(PROVIDERS.agy.runArgs({ role: "executor", home: "/app (copy)", sandboxed: false }), ["--mode", "auto", "--add-dir", "/app (copy)/relevo-workflow/reports"], "a writer has no path rules to protect");
  const agyReviewer = PROVIDERS.agy.runArgs({ role: "reviewer", home: "/app", sandboxed: true, root: "/wt", userHome: "/me" });
  assert.deepEqual(agyReviewer.slice(0, 3), ["--add-dir", "/app/relevo-workflow/reports", "--settings"], "plan mode would ask before the report");
  const { agentMode, allowNonWorkspaceAccess, toolPermission, permissions } = JSON.parse(agyReviewer[3]);
  assert.equal(agentMode, "");
  assert.equal(allowNonWorkspaceAccess, false);
  assert.equal(toolPermission, "request-review");
  assert.deepEqual(permissions.allow, ["write_file(/app/relevo-workflow/reports)"]);
  for (const rule of [
    "command(*)",
    "mcp(*)",
    "read_url(*)",
    "execute_url(*)",
    "write_file(/wt)",
    "write_file(/me/.gemini/config)",
    "write_file(/me/.gemini/config/hooks.json)",
    "write_file(/me/.gemini/config/mcp_config.json)",
    "write_file(/me/.gemini/settings.json)",
    "write_file(/me/.gemini/antigravity-cli/settings.json)",
    "write_file(/app/mods)",
    "write_file(/app/relevo-workflow/artifacts)",
    "write_file(/app/relevo-workflow/guard)",
    "write_file(/app/relevo-workflow/outcomes)",
    "write_file(/app/relevo-workflow/launch)",
    "write_file(/app/relevo-workflow/tmp)",
    "write_file(/app/relevo-workflow/handoff)",
    "write_file(/app/relevo-workflow/after-accept)",
    "write_file(/app/relevo-workflow/engine.wake)",
    "write_file(/app/relevo-workflow/review-rules-cache.json)",
    "write_file(/app/shared.json)",
    "write_file(/app/relevo-workflow/engine.lock)",
    "write_file(/app/relevo-install)",
    "write_file(/app/relevo-workflow/state.json)",
    "write_file(/app/relevo-workflow/state.rev)",
    "write_file(/app/relevo-workflow/trains.json)",
    "write_file(/app/relevo-goals.json)",
    "write_file(/app/keys.json)",
    "read_file(/me/.gemini/config/hooks.json)",
    "read_file(/me/.gemini/config/mcp_config.json)",
    "read_file(/me/.gemini/settings.json)",
    "read_file(/me/.gemini/antigravity-cli/settings.json)",
    "read_file(/me/.ssh)",
    "read_file(/me/.config/gh)",
    "read_file(/wt/.env)",
    "read_file(/wt/.env.local)",
    "read_file(/wt/.env.development.local)",
    "read_file(/wt/.env.production.local)",
    "read_file(/wt/.env.test.local)",
    "read_file(/wt/.env.staging.local)",
    "read_file(/wt/.env.development)",
    "read_file(/wt/.env.production)",
    "read_file(/wt/.env.staging)",
    "read_file(/wt/.env.test)",
  ]) {
    assert.ok(permissions.deny.includes(rule), rule);
  }
  assert.equal(permissions.deny.some((r) => r.includes("/relevo-workflow/reports")), false, "reports stay writable");
  const allRules = [...permissions.allow, ...permissions.deny];
  for (const rule of allRules) {
    assert.match(rule, /^(command|read_file|write_file|read_url|execute_url|mcp)\(.*\)$/, `valid agy CLI rule: ${rule}`);
    assert.equal(rule.includes("edit_file"), false, rule);
    assert.equal(rule.includes("**"), false, rule);
    assert.equal(rule.includes("~"), false, rule);
    assert.equal(rule.includes("//"), false, rule);
  }
  assert.equal(agyReviewer.at(-1), "--sandbox");

  const slashed = PROVIDERS.agy.runArgs({ role: "reviewer", home: "/app/", sandboxed: false, root: "/wt/", userHome: "/me/" });
  assert.equal(slashed[1], "/app/relevo-workflow/reports");
  const slashedPerms = JSON.parse(slashed[3]).permissions;
  assert.deepEqual(slashedPerms.allow, ["write_file(/app/relevo-workflow/reports)"]);
  assert.ok(slashedPerms.deny.includes("read_file(/wt/.env)"));
  assert.ok(slashedPerms.deny.includes("read_file(/me/.ssh)"));
  assert.equal([...slashedPerms.allow, ...slashedPerms.deny].some((r) => r.includes("//")), false);

  const badPaths = [undefined, null, 123, {}, "", "/", "///", "wt", "/ ", "/wt/ /a", "//wt", "/wt//", "/wt//sub", "/wt/.", "/wt/..", "/a/b/../c"];
  for (const bad of badPaths) {
    assert.throws(() => PROVIDERS.agy.runArgs({ role: "reviewer", home: "/app", root: bad, userHome: "/me" }), /needs its checkout/, `root=${JSON.stringify(bad)}`);
    assert.throws(() => PROVIDERS.agy.runArgs({ role: "reviewer", home: "/app", root: "/wt", userHome: bad }), /needs the user's home folder/, `userHome=${JSON.stringify(bad)}`);
    assert.throws(() => PROVIDERS.agy.runArgs({ role: "reviewer", home: bad, root: "/wt", userHome: "/me" }), /needs the app folder/, `reviewer home=${JSON.stringify(bad)}`);
  }

  for (const bad of ["/w/my-app (copy)", "/wt)", "/wt/*", "/wt\n/x", "/wt\0", "/wt\x7f"]) {
    const named = (error) => error.message.endsWith(`a path with (, ), * or a control character: ${JSON.stringify(bad)}`);
    assert.throws(() => PROVIDERS.agy.runArgs({ role: "reviewer", home: "/app", root: bad, userHome: "/me" }), named, `root=${JSON.stringify(bad)}`);
    assert.throws(() => PROVIDERS.agy.runArgs({ role: "reviewer", home: "/app", root: "/wt", userHome: bad }), named, `userHome=${JSON.stringify(bad)}`);
    assert.throws(() => PROVIDERS.agy.runArgs({ role: "reviewer", home: bad, root: "/wt", userHome: "/me" }), named, `home=${JSON.stringify(bad)}`);
  }

  assert.deepEqual(PROVIDERS.agy.modelArgs({ model: "gemini-4-neon-high", effort: "high" }, ["--mode", "auto"]),
    ["--mode", "auto", "--model", "gemini-4-neon-high", "--effort", "high"]);
  const msg = "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h0m27s.";
  assert.deepEqual(quotaOf(msg, 1000), { resets: 1000 + 3627 });
  assert.deepEqual(quotaOf("Individual quota reached.", 1000), { resets: null });
  assert.equal(quotaOf("Approve Bash: rm a.txt"), null);
  assert.equal(quotaOf(undefined), null);
});

test("agy's usage report: the group of its model, else the tightest, as 5-hour and weekly windows", async () => {
  const { agyUsage } = await import("../lib/providers.js");
  const bucket = (window, remaining, reset) => ({ window, remaining_fraction: remaining, reset_time: reset });
  const report = JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [
    { name: "Gemini Models", description: "Models within this group: Gemini 4 Neon, Gemini 3.8 Flash",
      buckets: [bucket("weekly", 0.1, "2026-11-30T20:26:13Z"), bucket("5h", 0.7, "2026-11-25T03:47:56Z")] },
    { name: "Claude and GPT models", description: "Models within this group: Claude Opus 5.5, GPT-OSS 120B",
      buckets: [bucket("weekly", 0.8, "2026-12-02T00:43:11Z"), bucket("5h", 0.6, "2026-11-25T05:43:11Z")] },
  ] } } });
  const claude = {
    seven_day: { used_percentage: 20, resets_at: Date.parse("2026-12-02T00:43:11Z") / 1000 },
    five_hour: { used_percentage: 40, resets_at: Date.parse("2026-11-25T05:43:11Z") / 1000 },
  };
  const usage = agyUsage(report, "Claude Opus 5.5 (Medium)");
  assert.deepEqual({ ...usage, groups: undefined }, { ...claude, group: "Claude and GPT models", groups: undefined });
  // Every group stays, each with its own windows and a short label.
  assert.deepEqual(usage.groups.map((g) => [g.label, g.five_hour.used_percentage, g.seven_day.used_percentage]), [["Gemini", 30, 90], ["Claude/GPT", 40, 20]]);
  assert.deepEqual(usage.groups[1], { name: "Claude and GPT models", label: "Claude/GPT", ...claude });
  assert.equal(agyUsage(report, "").group, "Gemini Models");
  assert.equal(agyUsage(report, "Some New Model").group, "Gemini Models");
  assert.equal(agyUsage(report, "Gemini 4 Neon (High)").seven_day.used_percentage, 90);
  assert.equal(agyUsage("not json"), null);
  assert.equal(agyUsage(JSON.stringify({ command: { data: { groups: [] } } })), null);
});

test("parseCodexRateLimits: standard 5h + 7d response, 30d/7d-only windows, ISO vs epoch, and snake_case", async () => {
  const { parseCodexRateLimits } = await import("../lib/providers.js");
  const full = {
    id: 2,
    result: {
      rateLimits: {
        limitId: "codex",
        primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1799000000 },
        secondary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: 1799500000 },
      },
    },
  };
  assert.deepEqual(parseCodexRateLimits(full), {
    five_hour: { used_percentage: 25, resets_at: 1799000000, window_seconds: 18000 },
    seven_day: { used_percentage: 60, resets_at: 1799500000, window_seconds: 604800 },
  });

  // A 30-day primary window (Codex free/monthly bucket) maps to seven_day with its full span.
  const monthly = JSON.stringify({
    id: 2,
    result: {
      rateLimits: {
        primary: { usedPercent: 2, windowDurationMins: 43200, resetsAt: 1799848601 },
        secondary: null,
      },
    },
  });
  assert.deepEqual(parseCodexRateLimits(monthly), {
    seven_day: { used_percentage: 2, resets_at: 1799848601, window_seconds: 2592000 },
  });

  // Secondary/7d-only window with ISO reset timestamp and zero percent.
  const iso = "2026-12-20T12:00:00Z";
  assert.deepEqual(parseCodexRateLimits({
    result: {
      rateLimits: {
        primary: null,
        secondary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: iso },
      },
    },
  }), {
    seven_day: { used_percentage: 0, resets_at: Date.parse(iso) / 1000, window_seconds: 604800 },
  });

  // Snake-case window fields and missing duration fallback to slot.
  assert.deepEqual(parseCodexRateLimits({
    rateLimits: {
      primary: { used_percent: 15, limit_window_seconds: 18000, resets_at: iso },
      secondary: { used_percent: 45, resets_at: null },
    },
  }), {
    five_hour: { used_percentage: 15, resets_at: Date.parse(iso) / 1000, window_seconds: 18000 },
    seven_day: { used_percentage: 45, resets_at: null },
  });
});

test("parseCodexRateLimits: rateLimitsByLimitId fallback, JSONL with shell noise, errors, and malformed inputs", async () => {
  const { parseCodexRateLimits } = await import("../lib/providers.js");
  // Falls back to rateLimitsByLimitId (preferring codex) when rateLimits has no windows.
  const byId = {
    id: 2,
    result: {
      rateLimits: { primary: null, secondary: null },
      rateLimitsByLimitId: {
        other: { limitId: "other", primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: 1700000000 } },
        codex: { limitId: "codex", primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1799000100 } },
      },
    },
  };
  assert.deepEqual(parseCodexRateLimits(byId), {
    five_hour: { used_percentage: 12, resets_at: 1799000100, window_seconds: 18000 },
  });
  // A codex entry without windows never borrows another limit's usage.
  byId.result.rateLimitsByLimitId.codex.primary = null;
  assert.equal(parseCodexRateLimits(byId), null);

  // Codex's own entry beats another limit's at the top, even one without windows.
  const otherTop = { result: {
    rateLimits: { limitId: "codex_other", primary: { usedPercent: 1, windowDurationMins: 300 } },
    rateLimitsByLimitId: { codex: { limitId: "codex", primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: 1799000100000 } } },
  } };
  // Its reset came in milliseconds.
  assert.deepEqual(parseCodexRateLimits(otherTop), { five_hour: { used_percentage: 99, resets_at: 1799000100, window_seconds: 18000 } });
  otherTop.result.rateLimitsByLimitId.codex.primary = null;
  assert.equal(parseCodexRateLimits(otherTop), null);

  // Multi-line JSONL with login-shell noise and interleaved notifications.
  const jsonl = [
    "[ERROR] - (starship::print): Under a 'dumb' terminal (TERM=dumb).",
    JSON.stringify({ id: 1, result: { userAgent: "herdr-relevo" } }),
    JSON.stringify({ method: "account/updated", params: { authMode: "chatgpt" } }),
    JSON.stringify({ id: 2, result: { rateLimits: { primary: { usedPercent: 33, windowDurationMins: 300, resetsAt: 1799111111 } } } }),
  ].join("\n");
  assert.deepEqual(parseCodexRateLimits(jsonl), {
    five_hour: { used_percentage: 33, resets_at: 1799111111, window_seconds: 18000 },
  });

  // Method-not-found errors (standard -32601, unknown method text, and Codex serde unknown variant).
  assert.deepEqual(parseCodexRateLimits({ id: 2, error: { code: -32601, message: "Method not found" } }), { unsupported: true });
  assert.deepEqual(parseCodexRateLimits(JSON.stringify({ id: 2, error: { code: -32000, message: "unknown method account/rateLimits/read" } })), { unsupported: true });
  assert.deepEqual(parseCodexRateLimits([
    JSON.stringify({ id: 1, result: {} }),
    JSON.stringify({ id: 2, error: { code: -32600, message: "Invalid request: unknown variant `account/rateLimits/read`" } }),
  ].join("\n")), { unsupported: true });

  // Non-unsupported RPC errors and malformed/empty payloads return null.
  assert.equal(parseCodexRateLimits({ id: 2, error: { code: -32603, message: "Internal error" } }), null);
  assert.equal(parseCodexRateLimits({ id: 2, error: { code: -32001, message: "Not authenticated" } }), null);
  assert.equal(parseCodexRateLimits(null), null);
  assert.equal(parseCodexRateLimits(undefined), null);
  assert.equal(parseCodexRateLimits(""), null);
  assert.equal(parseCodexRateLimits("not json"), null);
  assert.equal(parseCodexRateLimits("[]"), null);
  assert.equal(parseCodexRateLimits({ result: { rateLimits: { primary: null, secondary: null } } }), null);
});

test("parseCodexRateLimits: usage-not-allowed, spend control, rateLimitReachedType, scoped null, and wham signals", async () => {
  const { parseCodexRateLimits } = await import("../lib/providers.js");
  const w20 = { usedPercent: 20, windowDurationMins: 300, resetsAt: 1799000000 };
  const w100 = { usedPercent: 100, windowDurationMins: 300, resetsAt: 1799000000 };

  // Explicit ordinaryUsageAllowed: true with windows leaves no extra status keys.
  assert.deepEqual(parseCodexRateLimits({
    id: 2,
    result: { ordinaryUsageAllowed: true, rateLimits: { primary: w20, secondary: null } },
  }), {
    five_hour: { used_percentage: 20, resets_at: 1799000000, window_seconds: 18000 },
  });

  // Denied at 20% via ordinaryUsageAllowed: false.
  assert.deepEqual(parseCodexRateLimits({
    id: 2,
    result: { ordinaryUsageAllowed: false, rateLimits: { primary: w20, secondary: null } },
  }), {
    five_hour: { used_percentage: 20, resets_at: 1799000000, window_seconds: 18000 },
    blocked: { reason: "usage not allowed", denied: { ordinary: "usage not allowed" } },
  });

  // A used-up window says so by itself: it is not a block.
  assert.deepEqual(parseCodexRateLimits({
    id: 2,
    result: {
      ordinaryUsageAllowed: false,
      rateLimits: { primary: w100, secondary: null, rateLimitReachedType: "rate_limit_reached" },
    },
  }), {
    five_hour: { used_percentage: 100, resets_at: 1799000000, window_seconds: 18000 },
    block_unknown: { ordinary: true },
  });

  // Windowless gateway spend-control block parses as blocked (not null).
  assert.deepEqual(parseCodexRateLimits({
    id: 2,
    result: {
      ordinaryUsageAllowed: false,
      rateLimits: { primary: null, secondary: null, spendControlReached: true },
    },
  }), {
    blocked: { reason: "spending limit reached", denied: { spend: "spending limit reached", ordinary: "usage not allowed" } },
  });

  // Known workspace rateLimitReachedType variants map to fixed safe strings and beat spendControlReached.
  assert.deepEqual(parseCodexRateLimits({
    id: 2,
    result: {
      ordinaryUsageAllowed: false,
      rateLimits: { primary: w20, spendControlReached: true, rateLimitReachedType: "workspace_owner_credits_depleted" },
    },
  }), {
    five_hour: { used_percentage: 20, resets_at: 1799000000, window_seconds: 18000 },
    blocked: { reason: "workspace out of credits", denied: { spend: "spending limit reached", ordinary: "workspace out of credits" } },
  });

  assert.deepEqual(parseCodexRateLimits({
    id: 2,
    result: {
      ordinaryUsageAllowed: false,
      rateLimits: { primary: w100, rateLimitReachedType: "workspace_member_usage_limit_reached" },
    },
  }), {
    five_hour: { used_percentage: 100, resets_at: 1799000000, window_seconds: 18000 },
    blocked: { reason: "workspace usage limit reached" },
    block_unknown: { ordinary: true },
  });

  // Unknown rateLimitReachedType: notice-only when allowed/absent, blocked with fixed string when denied (never echoes raw value).
  const rawType = "secret_internal_team_policy_xyz";
  const noticeOnly = parseCodexRateLimits({
    id: 2,
    result: { rateLimits: { primary: w20, rateLimitReachedType: rawType } },
  });
  assert.deepEqual(noticeOnly, {
    five_hour: { used_percentage: 20, resets_at: 1799000000, window_seconds: 18000 },
    notice: "usage limit reported",
  });
  assert.doesNotMatch(JSON.stringify(noticeOnly), /secret_internal_team_policy_xyz/);

  const unknownDenied = parseCodexRateLimits({
    id: 2,
    result: { ordinaryUsageAllowed: false, rateLimits: { primary: w20, rateLimitReachedType: rawType } },
  });
  assert.deepEqual(unknownDenied, {
    five_hour: { used_percentage: 20, resets_at: 1799000000, window_seconds: 18000 },
    blocked: { reason: "usage limit reached", denied: { ordinary: "usage limit reached" } },
  });
  assert.doesNotMatch(JSON.stringify(unknownDenied), /secret_internal_team_policy_xyz/);

  // Scoped null signals track per-channel unavailability.
  assert.deepEqual(parseCodexRateLimits({
    id: 2,
    result: { ordinaryUsageAllowed: null, rateLimits: { primary: w20, spendControlReached: false } },
  }), {
    five_hour: { used_percentage: 20, resets_at: 1799000000, window_seconds: 18000 },
    block_unknown: { ordinary: true },
  });

  assert.deepEqual(parseCodexRateLimits({
    id: 2,
    result: { ordinaryUsageAllowed: true, rateLimits: { primary: w20, spendControlReached: null } },
  }), {
    five_hour: { used_percentage: 20, resets_at: 1799000000, window_seconds: 18000 },
  });

  // Usage that Codex allows is never blocked: the other signals are only a notice.
  for (const [signal, notice] of [
    [{ rateLimitReachedType: "workspace_member_credits_depleted" }, "workspace out of credits"],
    [{ spendControlReached: true }, "spending limit reached"],
    [{ rateLimitReachedType: "rate_limit_reached" }, "rate limit reached"],
    [{ rateLimitReachedType: rawType }, "usage limit reported"],
  ]) {
    assert.deepEqual(parseCodexRateLimits({ id: 2, result: { ordinaryUsageAllowed: true, rateLimits: { primary: w20, ...signal } } }), {
      five_hour: { used_percentage: 20, resets_at: 1799000000, window_seconds: 18000 },
      notice,
    });
  }

  // Windowless all-null with no explicit clear returns null (preserves direct fallback / error reporting).
  assert.equal(parseCodexRateLimits({
    id: 2,
    result: { ordinaryUsageAllowed: null, rateLimits: { primary: null, secondary: null, spendControlReached: null } },
  }), null);

  // Windowless with explicit spend clear returns block_clear + scoped block_unknown.
  assert.deepEqual(parseCodexRateLimits({
    id: 2,
    result: { ordinaryUsageAllowed: null, rateLimits: { primary: null, secondary: null, spendControlReached: false } },
  }), {
    block_clear: true,
    block_unknown: { ordinary: true },
  });

  // Empty top rateLimits with root-level ordinaryUsageAllowed: false still falls through to rateLimitsByLimitId.codex windows.
  assert.deepEqual(parseCodexRateLimits({
    id: 2,
    result: {
      ordinaryUsageAllowed: false,
      rateLimits: { primary: null, secondary: null },
      rateLimitsByLimitId: {
        other: { limitId: "other", primary: { usedPercent: 99, windowDurationMins: 300 }, spendControlReached: true },
        codex: { limitId: "codex", primary: w20 },
      },
    },
  }), {
    five_hour: { used_percentage: 20, resets_at: 1799000000, window_seconds: 18000 },
    blocked: { reason: "usage not allowed", denied: { ordinary: "usage not allowed" } },
  });

  // rateLimitsByLimitId isolation: never borrows block signals from "other" when "codex" exists.
  assert.deepEqual(parseCodexRateLimits({
    id: 2,
    result: {
      rateLimits: { limitId: "other", primary: w20, spendControlReached: true },
      rateLimitsByLimitId: {
        other: { limitId: "other", primary: w20, spendControlReached: true },
        codex: { limitId: "codex", primary: w20 },
      },
    },
  }), {
    five_hour: { used_percentage: 20, resets_at: 1799000000, window_seconds: 18000 },
  });

  // With no codex entry at all, another limit's block stands in as its usage does.
  assert.deepEqual(parseCodexRateLimits({
    id: 2,
    result: { rateLimits: { limitId: "other", primary: null, secondary: null, spendControlReached: true } },
  }), { blocked: { reason: "spending limit reached", denied: { spend: "spending limit reached" } } });

  // wham/usage snake_case payload shapes.
  assert.deepEqual(parseCodexRateLimits({
    rate_limit: { allowed: false, limit_reached: true, primary_window: { used_percent: 20, limit_window_seconds: 18000, reset_at: 1799000000 } },
    spend_control: { reached: true },
  }), {
    five_hour: { used_percentage: 20, resets_at: 1799000000, window_seconds: 18000 },
    blocked: { reason: "spending limit reached", denied: { spend: "spending limit reached" } },
    block_unknown: { ordinary: true },
  });

  assert.deepEqual(parseCodexRateLimits({
    rate_limit: { allowed: false, primary_window: { used_percent: 20, limit_window_seconds: 18000, reset_at: 1799000000 } },
    rate_limit_reached_type: { type: "workspace_owner_credits_depleted" },
  }), {
    five_hour: { used_percentage: 20, resets_at: 1799000000, window_seconds: 18000 },
    blocked: { reason: "workspace out of credits", denied: { ordinary: "workspace out of credits" } },
  });

  assert.deepEqual(parseCodexRateLimits({
    rate_limit: { allowed: false, primary_window: { used_percent: 20, limit_window_seconds: 18000, reset_at: 1799000000 } },
  }), {
    five_hour: { used_percentage: 20, resets_at: 1799000000, window_seconds: 18000 },
    blocked: { reason: "usage not allowed", denied: { ordinary: "usage not allowed" } },
  });

  // Top-level rateLimits has windows without block fields while rateLimitsByLimitId.codex carries block fields.
  assert.deepEqual(parseCodexRateLimits({
    id: 2,
    result: {
      rateLimits: { primary: w20, secondary: null },
      rateLimitsByLimitId: {
        other: { limitId: "other", primary: w20, rateLimitReachedType: "workspace_owner_usage_limit_reached" },
        codex: { limitId: "codex", primary: w20, spendControlReached: true },
      },
    },
  }), {
    five_hour: { used_percentage: 20, resets_at: 1799000000, window_seconds: 18000 },
    blocked: { reason: "spending limit reached", denied: { spend: "spending limit reached" } },
  });

  // A null in one copy of the limits doesn't hide the answer in the other.
  assert.deepEqual(parseCodexRateLimits({
    id: 2,
    result: {
      rateLimits: { limitId: "codex", primary: w20, spendControlReached: null },
      rateLimitsByLimitId: { codex: { limitId: "codex", primary: w20, spendControlReached: true } },
    },
  }).blocked, { reason: "spending limit reached", denied: { spend: "spending limit reached" } });

  // Windowless partial clear scopes block_unknown to the omitted channel so unrelated blocks are not cleared.
  assert.deepEqual(parseCodexRateLimits({
    id: 2,
    result: { rateLimits: { primary: null, secondary: null, spendControlReached: false } },
  }), {
    block_clear: true,
    block_unknown: { ordinary: true },
  });

  assert.deepEqual(parseCodexRateLimits({
    id: 2,
    result: { ordinaryUsageAllowed: true, rateLimits: { primary: null, secondary: null } },
  }), {
    block_clear: true,
  });

  assert.deepEqual(parseCodexRateLimits({
    id: 2,
    result: { ordinaryUsageAllowed: true, rateLimits: { primary: null, secondary: null, spendControlReached: false } },
  }), {
    block_clear: true,
  });
});

test("PROVIDERS.claude.runArgs appends --session-id only for reviewers with a valid UUID and keeps disableAllHooks", () => {
  const sid = "11111111-2222-4333-8444-555555555555";
  const reviewer = PROVIDERS.claude.runArgs({ role: "reviewer", home: "/app", sandboxed: false, sessionId: sid });
  assert.deepEqual(reviewer.slice(-2), ["--session-id", sid]);
  assert.equal(JSON.parse(reviewer[reviewer.indexOf("--settings") + 1]).disableAllHooks, true);

  for (const bad of [null, "", "not-a-uuid", "../escape", `${sid};rm`]) {
    const out = PROVIDERS.claude.runArgs({ role: "reviewer", home: "/app", sandboxed: false, sessionId: bad });
    assert.equal(out.includes("--session-id"), false, String(bad));
    assert.equal(JSON.parse(out[out.indexOf("--settings") + 1]).disableAllHooks, true);
  }

  const executor = PROVIDERS.claude.runArgs({ role: "executor", home: "/app", sandboxed: false, sessionId: sid });
  assert.equal(executor.includes("--session-id"), false);
  assert.equal(JSON.parse(executor[executor.indexOf("--settings") + 1]).disableAllHooks, undefined);
});
