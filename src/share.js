// Sharing this device's reading with the account's other devices, through
// the relay. Same pattern as the Threads plugin's marks (src/marks.ts there):
// - Channel: a private system channel labelled STORE_LABEL that only the
//   viewer is in, found by the relay's label lookup and created on the first
//   publish (a device that only reads never creates one). If two devices
//   each create one, everyone uses the oldest, as the lookup orders them.
// - Record: one NIP-AR artifact per device, type SNAPSHOT_TYPE,
//   d = uuidv5(channel, SNAPSHOT_TYPE + ":" + deviceId). The relay requires a
//   nonblank `title` on every revision and refuses one on a delete.
// - Content: percentages and reset times only. Nothing from a credentials
//   file is ever part of it (the Claude plan is left out for that reason).
// The record lives in whichever community is selected, so two devices share
// only while both have the same community open.

import { claude } from "./sources/claude.js";
import { codex } from "./sources/codex.js";

export const STORE_LABEL = "jhedlund.usage-hud";
export const STORE_NAME = "AI usage";
export const SNAPSHOT_TYPE = "jhedlund.usage-snapshot";
const SNAPSHOT_TITLE = "AI usage snapshot";
export const SNAPSHOT_VERSION = 1;
export const ARTIFACT_KIND = 45010;
const WRITE_ATTEMPTS = 3;

export const MIN_PUBLISH_MS = 180_000;
export const HEARTBEAT_MS = 15 * 60_000;
/** A snapshot older than this is shown as not live. */
export const LIVE_MS = 30 * 60_000;

const encoder = new TextEncoder();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** RFC 4122 UUIDv5 of `name` in `namespace`. */
export async function uuidv5(namespace, name) {
  if (!UUID.test(namespace)) throw new Error("Invalid UUID namespace");
  const ns = Uint8Array.from(namespace.replace(/-/g, "").match(/../g), (h) => parseInt(h, 16));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", new Uint8Array([...ns, ...encoder.encode(name)])));
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = [...hash.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const tag = (event, name) => event.tags.find((t) => t[0] === name)?.[1];
export const snapshotId = (channel, deviceId) => uuidv5(channel, `${SNAPSHOT_TYPE}:${deviceId}`);

const finite = (n) => typeof n === "number" && Number.isFinite(n);

/**
 * The snapshot to publish, from the collectors' records and what the view
 * says about staleness. A vendor without a reading is null.
 */
export function buildSnapshot(device, records, view, now) {
  const stale = (name) => Boolean(view.bars.find((b) => b.name === name)?.stale);
  const c = records.claude;
  const x = records.codex;
  return {
    version: SNAPSHOT_VERSION,
    device: { id: device.id, name: device.name },
    publishedAt: now,
    claude: c?.data && !c.absent ? { limits: claude.restore(c.data).limits, fetchedAt: c.at, stale: stale("Claude") } : null,
    codex: x?.data && !x.absent ? { ...codex.restore(x.data), readAt: x.at, stale: stale("Codex") } : null,
  };
}

/** A snapshot's content, validated. Unknown versions and bad JSON are unreadable. */
export function parseSnapshot(content) {
  let value;
  try {
    value = JSON.parse(content);
  } catch {
    return { status: "unreadable", reason: "not JSON" };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { status: "unreadable", reason: "not a record" };
  if (value.version !== SNAPSHOT_VERSION) return { status: "unreadable", reason: `version ${String(value.version)}` };
  const device = value.device;
  if (!device || typeof device.id !== "string" || !finite(value.publishedAt))
    return { status: "unreadable", reason: "no device or time" };
  const vendor = (raw, restore, at) => {
    if (!raw || typeof raw !== "object" || !finite(raw[at])) return null;
    const data = restore(raw);
    return data ? { data, at: raw[at], stale: raw.stale === true } : null;
  };
  return {
    status: "ok",
    snapshot: {
      device: { id: device.id, name: typeof device.name === "string" ? device.name : "" },
      publishedAt: value.publishedAt,
      claude: vendor(value.claude, claude.restore, "fetchedAt"),
      codex: vendor(value.codex, codex.restore, "readAt"),
    },
  };
}

/** What a remote viewer sees: whole percentages, reset times and staleness. */
export function snapshotKey(snapshot) {
  const pct = (n) => (finite(Number(n)) ? Math.round(Number(n)) : null);
  return JSON.stringify([
    snapshot.claude && [snapshot.claude.stale, snapshot.claude.limits.map((l) => [l.kind, pct(l.percent), l.resets_at])],
    snapshot.codex && [snapshot.codex.stale, snapshot.codex.plan, snapshot.codex.windows.map((w) => [w.name, pct(w.used_percent), w.resets_at])],
    snapshot.device.name,
  ]);
}

/**
 * Whether to publish `next`, given the last publish `{ key, at }`: when what
 * a viewer sees changed, at most once per MIN_PUBLISH_MS, and otherwise a
 * heartbeat every HEARTBEAT_MS so a viewer can tell the device is still live.
 */
export function shouldPublish(last, next, now) {
  if (!last || !finite(last.at)) return true;
  const since = now - last.at;
  if (since >= HEARTBEAT_MS) return true;
  return since >= MIN_PUBLISH_MS && last.key !== snapshotKey(next);
}

/**
 * A community's name for display, from a share scope key: "<partition>|<viewer>",
 * where Buzz's partition is "<relay origin>:<viewer>" (relay/partition.ts).
 * Origins may contain ":" (a port); the viewer suffix is stripped, not split.
 */
export function communityLabel(key) {
  const text = String(key ?? "");
  const bar = text.lastIndexOf("|");
  const partition = bar < 0 ? text : text.slice(0, bar);
  const viewer = bar < 0 ? "" : text.slice(bar + 1);
  const origin = viewer && partition.endsWith(`:${viewer}`) ? partition.slice(0, -(viewer.length + 1)) : partition;
  try {
    return new URL(origin).host || origin;
  } catch {
    return origin || "another community";
  }
}

const isConflict = (message) => /^conflict:|artifact head changed|artifact identity is taken/.test(message);
const reason = (error) =>
  error?.reason?.toString() ?? (error instanceof Error ? error.message : String(error));

/** The newest revision per `d` among `events`, which are snapshot revisions. */
export function heads(events) {
  const out = new Map();
  for (const e of events) {
    if (tag(e, "type") !== SNAPSHOT_TYPE) continue;
    const d = tag(e, "d");
    if (!d) continue;
    const seen = out.get(d);
    if (!seen || e.created_at > seen.created_at) out.set(d, e);
  }
  return [...out.values()];
}

/** Reads and writes snapshots for one relay session. */
export function shareStore(session, viewer) {
  let channel;

  async function find(signal) {
    const lookup = session.channels?.findLabeled;
    if (!lookup) throw new Error("This community can't store shared usage.");
    const found = await lookup({ creator: viewer, label: STORE_LABEL }, { consistency: "strong", signal });
    return found.find(
      (c) => c.channelType === "system" && c.creator === viewer && !c.archived && c.labels?.includes(STORE_LABEL),
    )?.id;
  }

  async function headOf(d, signal) {
    const events = await session.snapshotRead(
      [{ kinds: [ARTIFACT_KIND], "#h": [channel], "#d": [d], limit: 1, consistency: "strong" }],
      { signal },
    );
    return events.length === 1 && tag(events[0], "d") === d ? events[0] : undefined;
  }

  async function write(deviceId, content, signal) {
    const writer = session.configArtifactWriter;
    if (!writer || !session.snapshotRead) throw new Error("This community can't store shared usage.");
    const remove = content === null;
    channel ??= await find(signal);
    if (!channel) {
      if (remove) return; // nothing was ever shared here
      await session.channelCreation.create({ name: STORE_NAME, visibility: "private", labels: [STORE_LABEL], system: true });
      channel = await find(signal);
      if (!channel) throw new Error("The new shared-usage channel isn't readable yet.");
    }
    const d = await snapshotId(channel, deviceId);
    for (let attempt = 1; ; attempt++) {
      const head = await headOf(d, signal);
      const deleted = head && tag(head, "op") === "delete";
      if (remove && (!head || deleted)) return;
      const op = remove ? "delete" : !head ? "create" : deleted ? "restore" : "update";
      const signed = await writer.sign(
        {
          kind: ARTIFACT_KIND,
          created_at: Math.floor(Date.now() / 1000),
          content: remove ? "" : content,
          tags: [
            ["ar", "1"],
            ["d", d],
            ["h", channel],
            ["type", SNAPSHOT_TYPE],
            ["op", op],
            ...(head ? [["prev", head.id]] : []),
            ...(remove ? [] : [["title", SNAPSHOT_TITLE]]),
          ],
        },
        signal,
      );
      try {
        await writer.publish(signed, signal);
        return;
      } catch (error) {
        const message = reason(error);
        if (/^duplicate:/.test(message)) return;
        if (!isConflict(message) || attempt >= WRITE_ATTEMPTS) throw new Error(message);
      }
    }
  }

  /** Every live snapshot in the channel, newest first; none before the first
   * publish. For choosing a device, not for polling: it reads up to 500
   * revisions, which covers about a day of every sharing device. */
  async function list(signal) {
    if (!session.snapshotRead) throw new Error("This community can't read shared usage.");
    channel ??= await find(signal);
    if (!channel) return [];
    const events = await session.snapshotRead(
      [{ kinds: [ARTIFACT_KIND], "#h": [channel], limit: 500, consistency: "strong" }],
      { signal },
    );
    return heads(events)
      .filter((e) => tag(e, "op") !== "delete")
      .map((e) => parseSnapshot(e.content))
      .filter((p) => p.status === "ok")
      .map((p) => p.snapshot)
      .sort((a, b) => b.publishedAt - a.publishedAt);
  }

  /** One device's snapshot: null when it isn't shared here, or was turned off. */
  async function read(deviceId, signal) {
    if (!session.snapshotRead) throw new Error("This community can't read shared usage.");
    channel ??= await find(signal);
    if (!channel) return null;
    const head = await headOf(await snapshotId(channel, deviceId), signal);
    if (!head || tag(head, "op") === "delete") return null;
    const parsed = parseSnapshot(head.content);
    return parsed.status === "ok" ? parsed.snapshot : null;
  }

  return {
    read,
    publish: (snapshot, signal) => write(snapshot.device.id, JSON.stringify(snapshot), signal),
    remove: (deviceId, signal) => write(deviceId, null, signal),
    list,
  };
}
