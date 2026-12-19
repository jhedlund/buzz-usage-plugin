// When to poll next, ported from usage-hud.ps1 Update-Claude and
// Restore-ClaudeSchedule. The usage endpoints rate-limit and their Retry-After
// is no use (0), so: poll gently, double the interval on a 429 up to a cap, and
// walk it back down one step per success.

export const REFRESH_S = 180; // floor, and the step a success walks back by
export const CAP_S = 1800;

// outcome: "ok" | "rate" | anything else (auth, network, server): those retry
// at the current interval without growing it.
export function nextSchedule(prev, outcome, now) {
  let interval = clampInterval(prev?.interval);
  if (outcome === "ok") interval = Math.max(REFRESH_S, interval - REFRESH_S);
  else if (outcome === "rate") interval = Math.min(CAP_S, Math.max(REFRESH_S * 2, interval * 2));
  return { interval, nextPoll: now + interval * 1000 };
}

// A saved schedule from storage, made safe to obey. Anything unreadable is a
// fresh start, which costs one early poll. A next poll further out than the
// cap came from a clock change or a hand edit, so it is pulled in.
export function restoreSchedule(saved, now) {
  const interval = clampInterval(saved?.interval);
  const next = Number(saved?.nextPoll);
  if (!Number.isFinite(next)) return { interval, nextPoll: 0 };
  return { interval, nextPoll: Math.min(next, now + CAP_S * 1000) };
}

function clampInterval(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(CAP_S, Math.max(REFRESH_S, n)) : REFRESH_S;
}
