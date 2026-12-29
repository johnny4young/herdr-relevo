// config.js with ALERTS_VIA = "terminal-notifier": Herdr's own notifications stay unused.
import "./fake/register.mjs";
import { registerHooks } from "node:module";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake, setFakeCap, calls } from "./fake/herdr.mjs";
import { flush } from "./fake/ui.mjs";

registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (!url.endsWith("/mods/relevo/config.js")) return loaded;
    const source = String(loaded.source).replace(/^export const ALERTS_VIA = .*\n/m, "");
    return { ...loaded, source: `${source}\nexport const ALERTS_VIA = "terminal-notifier";\n` };
  },
});

const { AgentWatch, prAlerts, resetAlertsForTest } = await import("../alerts.js");
const failed = [{ kind: "ci-failed", title: "CI failed · app #42", repo: "acme/app", url: "https://github.com/acme/app/pull/42" }];
let shown;

beforeEach(() => {
  resetFake();
  resetAlertsForTest();
  shown = [];
  setFakeCap("systemNotify", (n) => { shown.push(n); return null; });
  setFakeCap("withdrawSystemNotification", () => null);
  fake.window = { active: false, platform: "macos" };
  fake.exec = (cmd) => (cmd === "sh" ? { stdout: "/opt/bin/terminal-notifier\n/opt/bin/herdr-app\n" } : null);
});

test("alerts and their withdrawal use terminal-notifier even when Herdr has its own", async () => {
  // In "system" mode Herdr's toasts are native too, so Relevo can't leave any to it.
  for (const notifications of ["in_app", "system"]) {
    fake.settings = { zoom: 1, notifications };
    fake.execs.length = 0;
    fake.panes = [{ pane: "p1", cwd: "/w/app" }];
    const watch = new AgentWatch(), at = (status) => { fake.agents = [{ address: "t1", status, pane: "p1", tab_name: "fix" }]; watch.tick(); };
    at("working");
    at("blocked");
    prAlerts(failed, () => "all");
    await flush();
    assert.equal(calls(/terminal-notifier -title fix needs you/).length, 1, notifications);
    assert.equal(calls(/terminal-notifier -title CI failed/).length, 1, notifications);
    at("working");
    await flush();
    assert.equal(calls(/terminal-notifier -remove relevo-t1/).length, 1, notifications);
  }
  assert.equal(shown.length, 0);
});

test("without terminal-notifier the alert shows through osascript", async () => {
  fake.exec = (cmd) => (cmd === "sh" ? { stdout: "\n\n" } : null);
  prAlerts(failed, () => "all");
  await flush();
  assert.equal(calls(/^osascript /).length, 1);
  assert.equal(shown.length, 0);
});

test("outside macOS, where neither program exists, Herdr's own stay in use", async () => {
  fake.window = { active: false, platform: "linux" };
  prAlerts(failed, () => "all");
  await flush();
  assert.equal(shown.length, 1);
  assert.equal(calls(/notifier|osascript/).length, 0);
});
