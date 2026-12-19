// Polls one source's usage endpoint on its schedule and keeps the result in
// localStorage, so a reload or a second Buzz window reuses the last reading
// and the backoff instead of polling again. The Claude endpoint allows about
// one success per 141 s per account, shared with every Claude Code session,
// so an extra poll is never free.
//
// Tokens live only inside one poll: read from the sign-in file, put in the
// Authorization header of one request, then dropped. Nothing here stores,
// logs or returns them.

import { nextSchedule, restoreSchedule, REFRESH_S } from "./sources/schedule.js";

export const storageKey = (source) => `jhedlund.usage-hud.${source.key}.v1`;
const REQUEST_MS = 15_000;

export function isMissing(error) {
  return /: No such file$/.test(String(error?.message ?? error));
}

// The record as stored: { interval, nextPoll, at, data, failure }.
// at/data: the last good reading. failure: why the latest attempt failed
// ("rate" | "auth" | "error"), or null after a success.
export function readRecord(storage, source, now) {
  let saved = null;
  try {
    saved = JSON.parse(storage.getItem(storageKey(source)) ?? "null");
  } catch {
    saved = null;
  }
  const schedule = restoreSchedule(saved, now);
  const at = Number(saved?.at);
  const good = Number.isFinite(at) && saved?.data && typeof saved.data === "object";
  const failure = ["rate", "auth", "error"].includes(saved?.failure) ? saved.failure : null;
  // Through the source's own filter, so a field an older build stored (such as
  // a plan read from a credentials file) is dropped on the way in.
  const data = good ? source.restore(saved.data) : null;
  return { ...schedule, at: data ? at : null, data, failure };
}

function writeRecord(storage, source, record) {
  const { interval, nextPoll, at, data, failure } = record;
  try {
    storage.setItem(storageKey(source), JSON.stringify({ interval, nextPoll, at, data, failure }));
  } catch {
    // Storage full or unavailable: this window still has the record in memory.
  }
}

export function outcomeOf(status) {
  if (status === 429) return "rate";
  if (status === 401 || status === 403) return "auth";
  return "error";
}

const decode = (bytes) => JSON.parse(new TextDecoder().decode(bytes)); // drops a BOM

// The first sign-in file that exists. Returns { cred } , { absent: true } when
// none exists, or { error: true } when one exists but can't be read or parsed
// (Claude Code may be mid-rewrite): that is retried, not reported as signed out.
export async function findCredentials(host, source) {
  let unreadable = false;
  for (const path of source.paths) {
    let obj;
    try {
      obj = decode(await host.readFile(path));
    } catch (error) {
      if (!isMissing(error)) unreadable = true;
      continue;
    }
    const cred = source.credentials(obj);
    if (cred) return { cred };
    unreadable = true; // present but without a usable token
  }
  return unreadable ? { error: true } : { absent: true };
}

// Web Locks, so only one Buzz window polls a source at a time. Where the API
// is missing, the slot written to storage before each request is the guard.
const defaultLocks = () => globalThis.navigator?.locks ?? null;

export function createCollector({ host, storage, source, clock = Date.now, locks = defaultLocks() }) {
  let record = { ...readRecord(storage, source, clock()), absent: false };
  let busy = false;
  const lockName = `jhedlund.usage-hud.poll.${source.key}`;

  // Another window may have polled since: its record wins if it is newer.
  function adopt(now) {
    const saved = readRecord(storage, source, now);
    const newerReading = (saved.at ?? 0) > (record.at ?? 0);
    if (saved.nextPoll > record.nextPoll || newerReading) {
      // A newer reading means the account is signed in somewhere this Buzz
      // shares storage with, so this window stops treating it as absent.
      record = { ...saved, absent: newerReading ? false : record.absent };
      return true;
    }
    return false;
  }

  async function poll() {
    if (busy) return false;
    busy = true;
    try {
      if (!locks) return await pollLocked();
      // A window that doesn't get the lock skips this check rather than
      // queueing: the holder's result reaches it through storage.
      return await locks.request(lockName, { ifAvailable: true }, (lock) =>
        lock ? pollLocked() : adopt(clock()),
      );
    } finally {
      busy = false;
    }
  }

  async function pollLocked() {
    let now = clock();
    const adopted = adopt(now);
    if (now < record.nextPoll) return adopted;

    const found = await findCredentials(host, source);
    if (found.absent) {
      // No network call: look for the sign-in again after one refresh.
      const changed = !record.absent;
      record = { ...record, absent: true, nextPoll: now + REFRESH_S * 1000 };
      return changed || adopted;
    }
    if (found.error) {
      // Present but unreadable: say so, keep the last reading, retry later.
      const changed = record.absent || record.failure !== "error";
      record = { ...record, absent: false, failure: "error", nextPoll: now + REFRESH_S * 1000 };
      return changed || adopted;
    }

    // Look again after the file read: without Web Locks, a sibling window may
    // have claimed the slot meanwhile. Still best effort there.
    now = clock();
    if (adopt(now) && now < record.nextPoll) return true;

    // Claim the slot before the request, so another window that looks now
    // waits for this poll instead of making its own, and a reload
    // mid-request doesn't send a second one.
    record = { ...record, absent: false, nextPoll: now + record.interval * 1000 };
    writeRecord(storage, source, record);

    const { url, headers } = source.request(found.cred);
    let outcome = "error";
    let data = null;
    try {
      const response = await host.request({ url, headers, timeoutMs: REQUEST_MS });
      if (response.status === 200) {
        data = source.parse(JSON.parse(response.body));
        outcome = data ? "ok" : "error";
      } else {
        outcome = outcomeOf(response.status);
      }
    } catch {
      outcome = "error";
    }

    const done = clock();
    record = {
      ...record,
      ...nextSchedule(record, outcome, done),
      ...(outcome === "ok" ? { at: done, data, failure: null } : { failure: outcome }),
    };
    writeRecord(storage, source, record);
    return true;
  }

  return {
    poll,
    record: () => record,
    // A storage event from another window: take its record if newer.
    refresh: () => adopt(clock()),
  };
}
