// The card's drawing rules, from collector records and a clock.
import { test } from "node:test";
import assert from "node:assert/strict";
import { barFill, deriveView, headerMetadata, hhmm, pctColor, span } from "../src/view.js";

const T0 = Date.parse("2026-12-17T19:50:00-05:00");
const min = 60_000;
const iso = (ms) => new Date(ms).toISOString();

const claudeRecord = (over = {}) => ({
  interval: 180,
  nextPoll: T0 + 3 * min,
  at: T0,
  failure: null,
  absent: false,
  data: {
    limits: [
      { kind: "session", percent: 16, resets_at: iso(T0 + 60 * min) },
      { kind: "weekly_all", percent: 6, resets_at: iso(T0 + 6 * 24 * 60 * min) },
      { kind: "weekly_scoped", percent: 4, scope: { model: { display_name: "Fable" } }, resets_at: iso(T0) },
    ],
  },
  ...over,
});
const codexRecord = (over = {}) => ({
  interval: 180,
  nextPoll: T0 + 3 * min,
  at: T0,
  failure: null,
  absent: false,
  data: {
    plan: "plus",
    windows: [
      { name: "5h window", used_percent: 78, resets_at: iso(T0 + 10 * min) },
      { name: "Week", used_percent: 28, resets_at: iso(T0 + 3 * 24 * 60 * min) },
    ],
  },
  ...over,
});
const state = (over = {}) => ({ claude: claudeRecord(), codex: codexRecord(), ...over });

test("fresh Claude rows match the panel's labels and countdowns", () => {
  const v = deriveView(state(), T0 + 1 * min);
  assert.deepEqual(
    v.claude.rows.map((r) => r.name),
    ["Session (5h)", "Week (all models)", "Week - Fable"],
  );
  assert.equal(v.claude.rows[0].note, "resets in 59m");
  assert.equal(v.claude.rows[1].note, "resets in 5d 23h");
  assert.equal(v.claude.rows[2].note, "resets in now");
  assert.equal(v.claude.plan, ""); // no Claude plan: it would come from the credentials file
});

test("bars follow each vendor's worst limit, Claude first", () => {
  const v = deriveView(state(), T0 + 1 * min);
  assert.deepEqual(
    v.bars.map((b) => [b.name, b.pct, b.stale]),
    [
      ["Claude", 16, false],
      ["Codex", 78, false],
    ],
  );
  assert.equal(headerMetadata(v), "16% · 78%");
});

test("a fresh Codex reading has no 'as of' note", () => {
  const v = deriveView(state(), T0 + 1 * min);
  assert.equal(v.codex.rows[0].note, "resets in 9m");
  assert.equal(v.codex.plan, "plus");
});

test("an expired Codex window reads 0 on the card's own clock", () => {
  const v = deriveView(state(), T0 + 11 * min);
  assert.equal(v.codex.rows[0].pct, 0);
  assert.ok(v.codex.rows[0].note.startsWith("reset 1m ago"));
  assert.equal(v.bars[1].pct, 28);
});

test("staleness: 'as of' after 1.5x interval, hollow bar after 2x refresh", () => {
  let v = deriveView(state(), T0 + 4 * min); // 240s: under 270s
  assert.equal(v.claude.rows[0].note.includes("as of"), false);
  v = deriveView(state(), T0 + 5 * min); // 300s: label, not yet hollow
  assert.ok(v.claude.rows[0].note.endsWith("as of " + hhmm(T0)));
  assert.ok(v.codex.rows[0].note.endsWith("as of " + hhmm(T0)));
  assert.equal(v.bars[0].stale, false);
  v = deriveView(state(), T0 + 6 * min + 1000); // past 360s
  assert.equal(v.bars[0].stale, true);
  // A long backoff interval keeps the label quiet, as in the panel.
  const backoff = state({ claude: claudeRecord({ interval: 1080, nextPoll: T0 + 18 * min }) });
  assert.equal(deriveView(backoff, T0 + 10 * min).claude.rows[0].note.includes("as of"), false);
});

test("a rate-limited poll keeps the last figures and says when it retries", () => {
  const rec = claudeRecord({ failure: "rate", interval: 360, nextPoll: T0 + 8 * min });
  const v = deriveView(state({ claude: rec }), T0 + 2 * min);
  assert.equal(v.claude.rows[0].pct, 16);
  assert.equal(v.claude.rows[0].note, `resets in 58m  -  rate limited - retry in 6m  -  as of ${hhmm(T0)}`);
});

test("an expired sign-in says which app to open", () => {
  const v = deriveView(state({ codex: codexRecord({ failure: "auth" }) }), T0 + 1 * min);
  assert.ok(v.codex.rows[0].note.includes("sign-in expired - open Codex"));
  const none = deriveView(state({ claude: claudeRecord({ data: null, at: null, failure: "auth" }) }), T0);
  assert.deepEqual(none.claude.rows, []);
  assert.equal(none.claude.message, "sign-in expired - open Claude Code");
  assert.deepEqual(
    none.bars.map((b) => b.name),
    ["Codex"],
  );
});

test("an unreadable sign-in before any reading says it couldn't check", () => {
  const rec = claudeRecord({ data: null, at: null, failure: "error", nextPoll: T0 + 3 * min });
  assert.equal(deriveView(state({ claude: rec }), T0).claude.message, "couldn't check - retry in 3m");
});

test("before the first reading a group says it is checking", () => {
  const v = deriveView(state({ codex: codexRecord({ data: null, at: null }) }), T0);
  assert.equal(v.codex.message, "checking…");
  assert.equal(v.codex.bar, null);
});

test("a source with no sign-in on this device draws nothing", () => {
  const v = deriveView(state({ codex: codexRecord({ absent: true }) }), T0 + 1 * min);
  assert.equal(v.codex, null);
  assert.deepEqual(
    v.bars.map((b) => b.name),
    ["Claude"],
  );
  assert.equal(headerMetadata(v), "16%");
  assert.equal(v.empty, false);
});

test("no sign-in at all is an empty card, not an error", () => {
  const v = deriveView({ claude: claudeRecord({ absent: true }), codex: codexRecord({ absent: true }) }, T0);
  assert.equal(v.empty, true);
  assert.deepEqual(v.bars, []);
  assert.equal(headerMetadata(v), "");
});

test("a reading with no limits says so", () => {
  const v = deriveView(state({ codex: codexRecord({ data: { plan: "free", windows: [] } }) }), T0);
  assert.equal(v.codex.message, "no limits reported");
  assert.equal(v.codex.plan, "free");
});

test("span truncates whole units instead of rounding up", () => {
  assert.equal(span(4 * 60 * min + 37 * min), "4h 37m");
  assert.equal(span(39 * 60 * min), "1d 15h");
  assert.equal(span(59 * min + 59_000), "59m");
  assert.equal(span(0), "now");
  assert.equal(span(-5), "now");
});

test("colour thresholds match the tray", () => {
  assert.equal(pctColor(69.9), "rgb(122, 190, 240)");
  assert.equal(pctColor(70), "rgb(224, 168, 68)");
  assert.equal(pctColor(90), "rgb(219, 88, 74)");
});

test("a stale bar at 1-4% still draws a visible outline", () => {
  for (const pct of [1, 2, 3, 4]) {
    const g = barFill(pct, true, 22);
    assert.equal(g.outline, true);
    assert.ok(g.width >= 2, `${pct}% outline width ${g.width}`);
  }
  assert.equal(barFill(4, false, 22).width, 1);
  assert.equal(barFill(100, true, 22).width, 21);
  assert.equal(barFill(0, true, 22), null);
});

import { remoteNote } from "../src/view.js";

const shared = (over = {}) => ({
  device: { id: "d", name: "Desktop" },
  publishedAt: T0,
  claude: { data: claudeRecord().data, at: T0 - 10 * min, stale: false },
  codex: null,
  ...over,
});

test("another device's snapshot: its rows, its stale verdict, no 'as of' per row", () => {
  // fetchedAt is 10 minutes old, but the publisher says it isn't stale.
  const v = deriveView({ remote: { status: "ok", snapshot: shared() } }, T0 + 1 * min);
  assert.equal(v.claude.rows[0].note, "resets in 59m");
  assert.equal(v.bars[0].stale, false);
  assert.equal(v.codex, null);
  assert.equal(remoteNote(v.remote, T0 + 1 * min), `from Desktop - as of ${hhmm(T0)}`);
  const stale = deriveView({ remote: { status: "ok", snapshot: shared({ claude: { ...shared().claude, stale: true } }) } }, T0);
  assert.equal(stale.bars[0].stale, true);
});

test("a snapshot older than 30 minutes is not live and draws hollow", () => {
  const now = T0 + 31 * min;
  const v = deriveView({ remote: { status: "ok", snapshot: shared() } }, now);
  assert.equal(v.remote.live, false);
  assert.equal(v.bars[0].stale, true);
  assert.equal(remoteNote(v.remote, now), `from Desktop - not live since ${hhmm(T0)} (31m ago)`);
});

test("no shared device says how to share one", () => {
  const v = deriveView({ remote: { status: "none" } }, T0);
  assert.equal(v.empty, true);
  assert.ok(remoteNote(v.remote, T0).startsWith("No shared device in this community."));
  assert.equal(remoteNote(deriveView({ remote: { status: "loading" } }, T0).remote, T0), "Looking for a shared device…");
});
