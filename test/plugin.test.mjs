// npm test
// Checks the card's pure rules against the cache files the tray writes. The
// store and React parts need a Buzz host; see README "Develop".
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  deriveView,
  headerMetadata,
  hhmm,
  isMissing,
  barFill,
  parseJson,
  pctColor,
  readCodex,
  readLimits,
  readSchedule,
  span,
} from "../src/plugin.js";

const T0 = Date.parse("2026-12-17T19:50:00-05:00");
const min = 60_000;
const iso = (ms) => new Date(ms).toISOString();

// Shaped like a real limits.json (2026-12-17), BOM included.
const LIMITS = {
  fetchedAt: iso(T0),
  limits: [
    { kind: "session", percent: 16, resets_at: iso(T0 + 60 * min) },
    { kind: "weekly_all", percent: 6, resets_at: iso(T0 + 6 * 24 * 60 * min) },
    { kind: "weekly_scoped", percent: 4, scope: { model: { display_name: "Fable" } }, resets_at: iso(T0) },
  ],
};
const bom = (obj) => new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(JSON.stringify(obj))]);

const state = (over = {}) => ({
  limits: readLimits(LIMITS),
  schedule: readSchedule({ interval: 180, nextPoll: iso(T0 + 3 * min) }),
  codex: readCodex({
    readAt: iso(T0 - 30 * min),
    plan: "plus",
    windows: [
      { name: "5h window", window_minutes: 300, used_percent: 78, resets_at: iso(T0 + 10 * min) },
      { name: "Week", window_minutes: 10080, used_percent: 28, resets_at: iso(T0 + 3 * 24 * 60 * min) },
    ],
  }),
  ...over,
});

test("BOM-prefixed cache files parse", () => {
  assert.equal(parseJson(bom(LIMITS)).limits.length, 3);
  assert.throws(() => JSON.parse(String.fromCharCode(0xfeff) + "{}x"));
});

test("validators reject torn or foreign files", () => {
  assert.equal(readLimits({ limits: [] }), null); // no fetchedAt
  assert.equal(readLimits({ fetchedAt: "junk", limits: [] }), null);
  assert.equal(readSchedule({ interval: 0, nextPoll: iso(T0) }), null);
  assert.equal(readCodex({ readAt: iso(T0), windows: {} }), null);
  assert.ok(readLimits(LIMITS));
});

test("fresh Claude rows match the panel's labels and countdowns", () => {
  const v = deriveView(state(), T0 + 1 * min);
  assert.deepEqual(
    v.claude.rows.map((r) => r.name),
    ["Session (5h)", "Week (all models)", "Week - Fable"],
  );
  assert.equal(v.claude.rows[0].note, "resets in 59m");
  assert.equal(v.claude.rows[1].note, "resets in 5d 23h");
  assert.equal(v.claude.rows[2].note, "resets in now");
  assert.equal(v.idleSince, null);
});

test("bars follow each vendor's worst limit, Claude first", () => {
  const v = deriveView(state(), T0 + 1 * min);
  assert.deepEqual(
    v.bars.map((b) => [b.name, b.pct, b.stale]),
    [["Claude", 16, false], ["Codex", 78, false]],
  );
  assert.equal(headerMetadata(v), "16% · 78%");
});

test("an expired Codex window reads 0 on the card's own clock", () => {
  const v = deriveView(state(), T0 + 11 * min);
  assert.equal(v.codex.rows[0].pct, 0);
  assert.equal(v.codex.rows[0].note.startsWith("reset 1m ago"), true);
  assert.equal(v.bars[1].pct, 28);
  // readAt is T0 - 30m, shown as a local date, so the day depends on the zone.
  assert.ok(v.codex.rows[0].note.endsWith(` ${new Date(T0 - 30 * min).getDate()} ` + hhmm(T0 - 30 * min)));
});

test("staleness: panel label after 1.5x interval, hollow bar after 2x nominal", () => {
  let v = deriveView(state(), T0 + 4 * min); // 240s: under 270s
  assert.equal(v.claude.rows[0].note.includes("as of"), false);
  v = deriveView(state(), T0 + 5 * min); // 300s: label, not yet hollow
  assert.ok(v.claude.rows[0].note.endsWith("as of " + hhmm(T0)));
  assert.equal(v.bars[0].stale, false);
  v = deriveView(state(), T0 + 6 * min + 1000); // past 360s
  assert.equal(v.bars[0].stale, true);
  // A long backoff interval keeps the label quiet, as in the panel.
  const backoff = state({ schedule: readSchedule({ interval: 1080, nextPoll: iso(T0 + 18 * min) }) });
  assert.equal(deriveView(backoff, T0 + 10 * min).claude.rows[0].note.includes("as of"), false);
});

test("a nextPoll well in the past means the tray isn't polling", () => {
  assert.equal(deriveView(state(), T0 + 4 * min).idleSince, null);
  assert.equal(deriveView(state(), T0 + 6 * min).idleSince, T0 + 3 * min);
});

test("no files at all is an empty card, not an error", () => {
  const v = deriveView({ limits: null, schedule: null, codex: null }, T0);
  assert.equal(v.empty, true);
  assert.deepEqual(v.bars, []);
  assert.equal(headerMetadata(v), "");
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

test("no codex.json draws no Codex bar or rows", () => {
  const v = deriveView(state({ codex: null }), T0 + 1 * min);
  assert.equal(v.codex, null);
  assert.deepEqual(v.bars.map((b) => b.name), ["Claude"]);
  assert.equal(headerMetadata(v), "16%");
  assert.equal(v.empty, false);
});

test("only the host's NotFound text counts as a missing file", () => {
  assert.equal(isMissing(new Error("~/AppData/Local/ClaudeUsageHud/codex.json: No such file")), true);
  assert.equal(isMissing("~/x.json: No such file"), true);
  assert.equal(isMissing(new Error("Could not read ~/x.json: Access is denied. (os error 5)")), false);
  assert.equal(isMissing(new Error("Too many file operations are under way; try again soon")), false);
});

test("a stale bar at 1-4% still draws a visible outline", () => {
  for (const pct of [1, 2, 3, 4]) {
    const g = barFill(pct, true, 22);
    assert.equal(g.outline, true);
    assert.ok(g.width >= 2, `${pct}% outline width ${g.width}`);
  }
  assert.equal(barFill(4, false, 22).width, 1); // solid: one unit is visible
  assert.equal(barFill(100, true, 22).width, 21);
  assert.equal(barFill(0, true, 22), null);
});

test("staleness follows the tray's configured refresh, default 180s", () => {
  const slow = state({ schedule: readSchedule({ interval: 300, refresh: 300, nextPoll: iso(T0 + 5 * min) }) });
  assert.equal(deriveView(slow, T0 + 7 * min).bars[0].stale, false); // tray: solid until 10m
  assert.equal(deriveView(slow, T0 + 10 * min + 1000).bars[0].stale, true);
  const old = readSchedule({ interval: 180, nextPoll: iso(T0) });
  assert.equal(old.refresh, 180);
});
