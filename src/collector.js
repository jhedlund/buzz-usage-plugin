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
  return { ...schedule, at: good ? at : null, data: good ? saved.data : null, failure };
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

export function createCollector({ host, storage, source, clock = Date.now }) {
  let record = { ...readRecord(storage, source, clock()), absent: false };
  let busy = false;

  // Another window may have polled since: its record wins if it is newer.
  function adopt(now) {
    const saved = readRecord(storage, source, now);
    if (saved.nextPoll > record.nextPoll || (saved.at ?? 0) > (record.at ?? 0)) {
      record = { ...saved, absent: record.absent };
      return true;
    }
    return false;
  }

  async function poll() {
    if (busy) return false;
    busy = true;
    try {
      const now = clock();
      const adopted = adopt(now);
      if (now < record.nextPoll) return adopted;

      const found = await findCredentials(host, source);
      if (found.absent || found.error) {
        // No network call: look for the sign-in again after one refresh.
        const changed = record.absent !== Boolean(found.absent);
        record = { ...record, absent: Boolean(found.absent), nextPoll: now + REFRESH_S * 1000 };
        return changed || adopted;
      }

      // Claim the slot before the request, so another window that looks now
      // waits for this poll instead of making its own.
      record = { ...record, absent: false, nextPoll: now + record.interval * 1000 };
      writeRecord(storage, source, record);

      const { url, headers } = source.request(found.cred);
      let outcome = "error";
      let data = null;
      try {
        const response = await host.request({ url, headers, timeoutMs: REQUEST_MS });
        if (response.status === 200) {
          data = source.parse(JSON.parse(response.body), found.cred);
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
    } finally {
      busy = false;
    }
  }

  return {
    poll,
    record: () => record,
    // A storage event from another window: take its record if newer.
    refresh: () => adopt(clock()),
  };
}
