// What each source reads from a sign-in file and an endpoint's answer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { claude } from "../src/sources/claude.js";
import { codex, codexWindowName } from "../src/sources/codex.js";

test("Claude credentials need an access token", () => {
  // Only the token: subscriptionType and every other field stay in the file.
  assert.deepEqual(claude.credentials({ claudeAiOauth: { accessToken: "tok", subscriptionType: "max" } }), {
    token: "tok",
  });
  assert.equal(claude.credentials({ claudeAiOauth: {} }), null);
  assert.equal(claude.credentials({}), null);
  assert.equal(claude.credentials(null), null);
});

test("the Claude request carries the token only in Authorization", () => {
  const { url, headers } = claude.request({ token: "tok" });
  assert.equal(url, "https://api.anthropic.com/api/oauth/usage");
  assert.equal(headers.Authorization, "Bearer tok");
  assert.equal(headers["anthropic-beta"], "oauth-2025-04-20");
  assert.deepEqual(
    Object.entries(headers)
      .filter(([, v]) => v.includes("tok"))
      .map(([k]) => k),
    ["Authorization"],
  );
});

test("Claude limits keep only the drawn fields", () => {
  const body = {
    limits: [
      { kind: "session", percent: 16, resets_at: "2026-12-18T01:00:00Z", extra: "x" },
      null,
      { kind: "weekly_scoped", percent: 4, resets_at: null, scope: { model: { display_name: "Fable", id: "m" } } },
    ],
    other: 1,
  };
  assert.deepEqual(claude.parse(body), {
    limits: [
      { kind: "session", percent: 16, resets_at: "2026-12-18T01:00:00Z" },
      { kind: "weekly_scoped", percent: 4, resets_at: null, scope: { model: { display_name: "Fable" } } },
    ],
  });
  assert.equal(claude.parse({ error: "x" }), null);
});

test("Codex credentials need both the token and the account id", () => {
  assert.deepEqual(codex.credentials({ tokens: { access_token: "tok", account_id: "acc", id_token: "i" } }), {
    token: "tok",
    account: "acc",
  });
  assert.equal(codex.credentials({ tokens: { access_token: "tok" } }), null);
  assert.equal(codex.credentials({ OPENAI_API_KEY: "sk" }), null);
});

test("the Codex request sends the account header", () => {
  const { url, headers } = codex.request({ token: "tok", account: "acc" });
  assert.equal(url, "https://chatgpt.com/backend-api/wham/usage");
  assert.deepEqual(headers, { Authorization: "Bearer tok", "chatgpt-account-id": "acc" });
});

// Shaped like a real answer (2026-12-18).
const win = (pct, seconds, resetAt) => ({
  used_percent: pct,
  limit_window_seconds: seconds,
  reset_after_seconds: 100,
  reset_at: resetAt,
});

test("Codex maps two windows to rows", () => {
  const body = {
    plan_type: "plus",
    email: "someone@example.com",
    rate_limit: {
      allowed: true,
      primary_window: win(14, 18000, 1797646853),
      secondary_window: win(12, 604800, 1797976654),
    },
  };
  assert.deepEqual(codex.parse(body), {
    plan: "plus",
    windows: [
      { name: "5h window", used_percent: 14, resets_at: new Date(1797646853 * 1000).toISOString() },
      { name: "Week", used_percent: 12, resets_at: new Date(1797976654 * 1000).toISOString() },
    ],
  });
});

test("Codex maps one window", () => {
  const out = codex.parse({
    plan_type: "plus",
    rate_limit: { primary_window: win(3, 18000, 1797646853), secondary_window: null },
  });
  assert.deepEqual(
    out.windows.map((w) => w.name),
    ["5h window"],
  );
});

test("Codex with no rate_limit has no windows, which is not a failure", () => {
  assert.deepEqual(codex.parse({ plan_type: "free", rate_limit: null }), { plan: "free", windows: [] });
  assert.equal(codex.parse(null), null);
});

test("a Codex answer without a rate_limit key is not a reading", () => {
  assert.equal(codex.parse({ error: "oops" }), null);
  assert.equal(codex.parse({ plan_type: "plus" }), null);
  assert.equal(codex.parse({ plan_type: "plus", rate_limit: "x" }), null);
});

test("restoring a stored reading keeps only the fields this build writes", () => {
  assert.deepEqual(claude.restore({ plan: "PLAN-MARKER", limits: [{ kind: "session", percent: 5, resets_at: null }] }), {
    limits: [{ kind: "session", percent: 5, resets_at: null }],
  });
  assert.equal(claude.restore({ plan: "max" }), null);
  assert.deepEqual(codex.restore({ plan: "plus", windows: [{ name: "Week", used_percent: 1, resets_at: null, x: 1 }] }), {
    plan: "plus",
    windows: [{ name: "Week", used_percent: 1, resets_at: null }],
  });
});

test("Codex window names follow the tray", () => {
  assert.equal(codexWindowName(18000), "5h window");
  assert.equal(codexWindowName(604800), "Week");
  assert.equal(codexWindowName(1800), "30m window");
  assert.equal(codexWindowName(undefined), "window");
});
