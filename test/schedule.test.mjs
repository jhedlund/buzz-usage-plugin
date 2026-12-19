// Poll schedule, ported from usage-hud.ps1 Update-Claude / Restore-ClaudeSchedule.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CAP_S, nextSchedule, REFRESH_S, restoreSchedule } from "../src/sources/schedule.js";

const T0 = 1_800_000_000_000;

test("a success polls again after the floor", () => {
  assert.deepEqual(nextSchedule({ interval: 180 }, "ok", T0), { interval: 180, nextPoll: T0 + 180_000 });
});

test("a 429 doubles the interval, from at least twice the floor", () => {
  assert.equal(nextSchedule({ interval: 180 }, "rate", T0).interval, 360);
  assert.equal(nextSchedule({ interval: 360 }, "rate", T0).interval, 720);
  assert.equal(nextSchedule({ interval: 720 }, "rate", T0).nextPoll, T0 + 1440_000);
});

test("backoff stops at the cap", () => {
  assert.equal(nextSchedule({ interval: 1440 }, "rate", T0).interval, CAP_S);
  assert.equal(nextSchedule({ interval: CAP_S }, "rate", T0).interval, CAP_S);
});

test("each success steps the interval down by one floor", () => {
  assert.equal(nextSchedule({ interval: 1440 }, "ok", T0).interval, 1260);
  assert.equal(nextSchedule({ interval: 300 }, "ok", T0).interval, REFRESH_S);
});

test("a 401 or a network error retries at the current interval", () => {
  assert.deepEqual(nextSchedule({ interval: 720 }, "auth", T0), { interval: 720, nextPoll: T0 + 720_000 });
  assert.equal(nextSchedule({ interval: 720 }, "error", T0).interval, 720);
});

test("no saved schedule polls now at the floor", () => {
  assert.deepEqual(restoreSchedule(null, T0), { interval: REFRESH_S, nextPoll: 0 });
  assert.deepEqual(restoreSchedule({ interval: "x", nextPoll: "y" }, T0), { interval: REFRESH_S, nextPoll: 0 });
});

test("a saved schedule is kept, clamped to the floor, cap and clock", () => {
  assert.deepEqual(restoreSchedule({ interval: 720, nextPoll: T0 + 60_000 }, T0), {
    interval: 720,
    nextPoll: T0 + 60_000,
  });
  assert.equal(restoreSchedule({ interval: 99_999, nextPoll: T0 }, T0).interval, CAP_S);
  assert.equal(restoreSchedule({ interval: 10, nextPoll: T0 }, T0).interval, REFRESH_S);
  assert.equal(restoreSchedule({ interval: 180, nextPoll: T0 + 86_400_000 }, T0).nextPoll, T0 + CAP_S * 1000);
});
