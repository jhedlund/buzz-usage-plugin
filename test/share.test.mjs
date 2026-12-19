// The shared snapshot: what goes in it, when it is published, and how it
// is written to and read from the relay (against a fake session that
// enforces the relay's NIP-AR rules).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ARTIFACT_KIND,
  buildSnapshot,
  HEARTBEAT_MS,
  heads,
  MIN_PUBLISH_MS,
  parseSnapshot,
  SNAPSHOT_TYPE,
  shareStore,
  snapshotKey,
  shouldPublish,
  snapshotId,
  STORE_LABEL,
  tag,
  uuidv5,
} from "../src/share.js";
import { deriveView } from "../src/view.js";
import { fakeSession, VIEWER } from "./fake-session.mjs";

const T0 = 1_800_000_000_000;
const DEVICE = { id: "11111111-2222-4333-8444-555555555555", name: "Desktop" };

const records = (over = {}) => ({
  claude: {
    interval: 180,
    nextPoll: T0 + 180_000,
    at: T0,
    failure: null,
    absent: false,
    data: { limits: [{ kind: "session", percent: 16.4, resets_at: "2027-01-15T08:00:00Z" }] },
  },
  codex: {
    interval: 180,
    nextPoll: T0 + 180_000,
    at: T0,
    failure: null,
    absent: false,
    data: { plan: "plus", windows: [{ name: "5h window", used_percent: 14, resets_at: "2027-01-15T09:00:00Z" }] },
  },
  ...over,
});
const polledAt = (recs, at) => ({ claude: { ...recs.claude, at }, codex: { ...recs.codex, at } });
const snap = (recs = records(), now = T0) => buildSnapshot(DEVICE, recs, deriveView(recs, now), now);

test("uuidv5 matches the RFC 4122 example", async () => {
  assert.equal(await uuidv5("6ba7b810-9dad-11d1-80b4-00c04fd430c8", "www.example.com"), "2ed6657d-e927-568b-95e1-2665a8aea6a2");
});

test("a snapshot carries percentages and reset times, and no Claude plan", () => {
  const recs = records();
  recs.claude.data.plan = "PLAN-MARKER"; // as an older build might have stored
  const s = snap(recs);
  assert.deepEqual(s.claude, { limits: records().claude.data.limits, fetchedAt: T0, stale: false });
  assert.deepEqual(s.codex, { plan: "plus", windows: records().codex.data.windows, readAt: T0, stale: false });
  assert.equal(JSON.stringify(s).includes("PLAN-MARKER"), false);
  assert.deepEqual(s.device, DEVICE);
});

test("a vendor without a reading, or signed out, is null", () => {
  const s = snap(records({ codex: { absent: true, data: null, at: null, interval: 180, nextPoll: 0 } }));
  assert.equal(s.codex, null);
  assert.ok(s.claude);
});

test("a snapshot round-trips through parse", () => {
  const parsed = parseSnapshot(JSON.stringify(snap()));
  assert.equal(parsed.status, "ok");
  assert.equal(parsed.snapshot.device.name, "Desktop");
  assert.equal(parsed.snapshot.claude.at, T0);
  assert.equal(parsed.snapshot.claude.data.limits[0].percent, 16.4);
  assert.equal(parsed.snapshot.codex.data.plan, "plus");
});

test("unknown versions and bad JSON are unreadable", () => {
  assert.equal(parseSnapshot("{oops").status, "unreadable");
  assert.equal(parseSnapshot(JSON.stringify({ ...snap(), version: 2 })).status, "unreadable");
  assert.equal(parseSnapshot("[]").status, "unreadable");
  assert.equal(parseSnapshot(JSON.stringify({ version: 1, device: {}, publishedAt: T0 })).status, "unreadable");
});

test("publishing: first time, then only on a visible change, at most every 180 s", () => {
  const first = snap();
  assert.equal(shouldPublish(null, first, T0), true);
  const last = { key: snapshotKey(first), at: T0 };
  // No change (the collector kept polling, so the reading stays fresh): quiet
  // until the heartbeat.
  const later = (t) => snap(polledAt(records(), T0 + t), T0 + t);
  assert.equal(shouldPublish(last, later(600_000), T0 + 600_000), false);
  assert.equal(shouldPublish(last, later(HEARTBEAT_MS), T0 + HEARTBEAT_MS), true);
  // A reading going stale is a visible change.
  assert.equal(shouldPublish(last, snap(records(), T0 + 600_000), T0 + 600_000), true);
  // A whole-percent change: not before the floor, then yes.
  const moved = records();
  moved.claude.data.limits[0].percent = 18;
  assert.equal(shouldPublish(last, snap(moved, T0 + 60_000), T0 + 60_000), false);
  assert.equal(shouldPublish(last, snap(moved, T0 + MIN_PUBLISH_MS), T0 + MIN_PUBLISH_MS), true);
  // A fraction that rounds to the same whole percent is no change.
  const fraction = records();
  fraction.claude.data.limits[0].percent = 16.2;
  assert.equal(shouldPublish(last, snap(fraction, T0 + MIN_PUBLISH_MS), T0 + MIN_PUBLISH_MS), false);
});

const signal = () => new AbortController().signal;

test("the first publish creates one private system channel and a titled record", async () => {
  const session = fakeSession();
  const store = shareStore(session, VIEWER);
  await store.publish(snap(), signal());
  assert.equal(session.created.length, 1);
  assert.deepEqual(session.created[0].labels, [STORE_LABEL]);
  assert.equal(session.created[0].visibility, "private");
  const [e] = session.events;
  assert.equal(e.kind, ARTIFACT_KIND);
  assert.equal(tag(e, "type"), SNAPSHOT_TYPE);
  assert.equal(tag(e, "op"), "create");
  assert.equal(tag(e, "d"), await snapshotId(session.created[0].id, DEVICE.id));
  assert.ok(tag(e, "title"));
});

test("a later publish updates with prev and a title; a delete has neither title nor content", async () => {
  const session = fakeSession();
  const store = shareStore(session, VIEWER);
  await store.publish(snap(), signal());
  await store.publish(snap(records(), T0 + 1), signal());
  assert.equal(tag(session.events[1], "op"), "update");
  assert.equal(tag(session.events[1], "prev"), session.events[0].id);
  await store.remove(DEVICE.id, signal());
  const del = session.events[2];
  assert.equal(tag(del, "op"), "delete");
  assert.equal(tag(del, "title"), undefined);
  assert.equal(del.content, "");
  assert.equal(await store.read(DEVICE.id, signal()), null);
  // Removing again writes nothing; publishing again restores.
  await store.remove(DEVICE.id, signal());
  assert.equal(session.events.length, 3);
  await store.publish(snap(), signal());
  assert.equal(tag(session.events[3], "op"), "restore");
});

test("a device that only reads never creates the channel", async () => {
  const session = fakeSession();
  const store = shareStore(session, VIEWER);
  assert.deepEqual(await store.list(signal()), []);
  assert.equal(await store.read(DEVICE.id, signal()), null);
  await store.remove(DEVICE.id, signal());
  assert.equal(session.created.length, 0);
});

test("a head that moved is read again and the write retried", async () => {
  // Another device writes this record first; ours retries on its head.
  const session = fakeSession({ conflictOnce: true });
  const store = shareStore(session, VIEWER);
  await store.publish(snap(), signal());
  assert.equal(session.events.length, 2);
  assert.equal(tag(session.events[1], "op"), "update");
  assert.equal(tag(session.events[1], "prev"), session.events[0].id);
});

test("list gives each device's newest live snapshot, newest first", async () => {
  const session = fakeSession();
  const store = shareStore(session, VIEWER);
  const laptop = { id: "99999999-2222-4333-8444-555555555555", name: "Laptop" };
  await store.publish(snap(), signal());
  await store.publish(buildSnapshot(laptop, records(), deriveView(records(), T0), T0 + 5), signal());
  await store.publish(snap(records(), T0 + 10), signal());
  const list = await store.list(signal());
  assert.deepEqual(
    list.map((s) => [s.device.name, s.publishedAt]),
    [
      ["Desktop", T0 + 10],
      ["Laptop", T0 + 5],
    ],
  );
  await store.remove(laptop.id, signal());
  assert.deepEqual(
    (await store.list(signal())).map((s) => s.device.name),
    ["Desktop"],
  );
});

test("heads ignores other artifact types", () => {
  const e = (d, at, type = SNAPSHOT_TYPE) => ({ created_at: at, tags: [["d", d], ["type", type]] });
  assert.equal(heads([e("x", 1), e("x", 2), e("y", 1, "other")]).length, 1);
  assert.equal(heads([e("x", 1), e("x", 2)])[0].created_at, 2);
});

import { communityLabel } from "../src/share.js";

test("community labels come from Buzz's origin:viewer partition", () => {
  const viewer = "f".repeat(64);
  assert.equal(communityLabel(`wss://relay.example.com:${viewer}|${viewer}`), "relay.example.com");
  assert.equal(communityLabel(`wss://relay.example.com:4433:${viewer}|${viewer}`), "relay.example.com:4433");
  assert.equal(communityLabel(`wss://relay.example.com|${viewer}`), "relay.example.com");
  assert.equal(communityLabel(""), "another community");
});
