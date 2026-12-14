import "./fake/register.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fake, resetFake } from "./fake/herdr.mjs";

const { collectQuotas, quotaPollingMode } = await import("../quota.js");

beforeEach(resetFake);

test("quotaPollingMode defaults to direct when unset and honors passive", () => {
  assert.equal(quotaPollingMode({}), "direct");
  assert.equal(quotaPollingMode({ QUOTA_POLLING: undefined }), "direct");
  assert.equal(quotaPollingMode({ QUOTA_POLLING: null }), "direct");
  assert.equal(quotaPollingMode({ QUOTA_POLLING: "direct" }), "direct");
  assert.equal(quotaPollingMode({ QUOTA_POLLING: "passive" }), "passive");
});

test("passive mode skips Keychain and auth.json private endpoints", async () => {
  const execCalls = [];
  fake.exec = (cmd, args) => {
    execCalls.push([cmd, args]);
    return { code: 1, stdout: "", stderr: "should not run" };
  };
  let fetchCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetchCalls += 1; throw Error("should not fetch"); };
  try {
    const out = await collectQuotas({ QUOTA_POLLING: "passive" });
    assert.deepEqual(out, {});
    assert.equal(execCalls.length, 0);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});
