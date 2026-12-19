// The store end to end, with a fake host, storage and relay: first-run
// source, sharing from a collecting device, and the remote view.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PREFS_KEY } from "../src/prefs.js";
import { tag } from "../src/share.js";
import { createStore } from "../src/store.js";
import { fakeSession, VIEWER } from "./fake-session.mjs";

const T0 = 1_800_000_000_000;
const TOKEN = "sk-ant-oat01-SECRET";
const enc = (obj) => new TextEncoder().encode(JSON.stringify(obj));
const CLAUDE_FILES = {
  "~/.claude/.credentials.json": enc({ claudeAiOauth: { accessToken: TOKEN, subscriptionType: "PLAN-MARKER" } }),
};
const BODY = { limits: [{ kind: "session", percent: 16, resets_at: "2027-01-15T08:00:00Z" }] };

function fakeHost(files = {}) {
  const requests = [];
  return {
    requests,
    async readFile(path) {
      if (!(path in files)) throw new Error(`${path}: No such file`);
      return files[path];
    },
    async request(req) {
      requests.push(req);
      return { status: 200, headers: {}, body: JSON.stringify(BODY) };
    },
  };
}
function fakeStorage(map = new Map()) {
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}
function fakeRelay(session, scope = `wss://one:${VIEWER}`) {
  const state = { status: "ready", session, viewer: VIEWER, scope, generation: 1 };
  return { state, snapshot: () => state, subscribe: () => () => {} };
}
const clockAt = (t) => {
  const c = () => c.now;
  c.now = t;
  return c;
};
let ids = 0;
const newId = () => `${String(++ids).padStart(8, "0")}-2222-4333-8444-555555555555`;

test("a device with a sign-in starts collecting; one without starts remote", async () => {
  const a = createStore({ host: fakeHost(CLAUDE_FILES), storage: fakeStorage(), relay: null, clock: clockAt(T0), locks: null, newId });
  await a.check();
  assert.equal(a.snapshot().prefs.source, "builtin");
  const b = createStore({ host: fakeHost(), storage: fakeStorage(), relay: null, clock: clockAt(T0), locks: null, newId });
  await b.check();
  assert.equal(b.snapshot().prefs.source, "remote");
  assert.deepEqual(b.snapshot().state, { remote: { status: "loading", snapshot: null } });
});

test("a remote device never reads sign-ins or polls", async () => {
  const host = fakeHost();
  const s = createStore({ host, storage: fakeStorage(), relay: null, clock: clockAt(T0), locks: null, newId });
  await s.check();
  await s.check();
  assert.equal(host.requests.length, 0);
});

test("sharing publishes the reading; the other device shows it", async () => {
  const session = fakeSession();
  const clock = clockAt(T0);
  const desktop = createStore({ host: fakeHost(CLAUDE_FILES), storage: fakeStorage(), relay: fakeRelay(session), clock, locks: null, newId });
  await desktop.check();
  await desktop.setPrefs({ share: true, deviceName: "Desktop" });
  await desktop.check();
  assert.equal(session.events.length, 1);
  const content = session.events[0].content;
  for (const secret of [TOKEN, "PLAN-MARKER"]) assert.equal(content.includes(secret), false, secret);

  const surfaceHost = fakeHost();
  const surface = createStore({ host: surfaceHost, storage: fakeStorage(), relay: fakeRelay(session), clock, locks: null, newId });
  await surface.check();
  await surface.readRemote();
  const { remote } = surface.snapshot().state;
  assert.equal(remote.status, "ok");
  assert.equal(remote.snapshot.device.name, "Desktop");
  assert.equal(remote.snapshot.claude.data.limits[0].percent, 16);
  assert.equal(surfaceHost.requests.length, 0);
});

test("no change publishes nothing until the heartbeat", async () => {
  const session = fakeSession();
  const clock = clockAt(T0);
  const s = createStore({ host: fakeHost(CLAUDE_FILES), storage: fakeStorage(), relay: fakeRelay(session), clock, locks: null, newId });
  await s.check();
  await s.setPrefs({ share: true });
  await s.check();
  const after = session.events.length;
  clock.now = T0 + 200_000; // a poll is due; the figures are the same
  await s.check();
  assert.equal(session.events.length, after);
  clock.now = T0 + 15 * 60_000;
  await s.check();
  assert.equal(session.events.length, after + 1);
});

test("turning sharing off withdraws the snapshot", async () => {
  const session = fakeSession();
  const s = createStore({ host: fakeHost(CLAUDE_FILES), storage: fakeStorage(), relay: fakeRelay(session), clock: clockAt(T0), locks: null, newId });
  await s.check();
  await s.setPrefs({ share: true });
  await s.check();
  await s.setPrefs({ share: false });
  const last = session.events.at(-1);
  assert.equal(tag(last, "op"), "delete");
  const viewer = createStore({ host: fakeHost(), storage: fakeStorage(), relay: fakeRelay(session), clock: clockAt(T0), locks: null, newId });
  await viewer.check();
  await viewer.readRemote();
  assert.equal(viewer.snapshot().state.remote.status, "none");
});

test("a remote view never picks its own device", async () => {
  const session = fakeSession();
  const storage = fakeStorage();
  const s = createStore({ host: fakeHost(CLAUDE_FILES), storage, relay: fakeRelay(session), clock: clockAt(T0), locks: null, newId });
  await s.check();
  await s.setPrefs({ share: true });
  await s.check();
  // A second window of the same Buzz, set to show another device: its own
  // snapshot is the only one shared, so there is nothing to show.
  const prefs = JSON.parse(storage.map.get(PREFS_KEY));
  const other = fakeStorage(new Map([[PREFS_KEY, JSON.stringify({ ...prefs, source: "remote" })]]));
  const viewer = createStore({ host: fakeHost(), storage: other, relay: fakeRelay(session), clock: clockAt(T0), locks: null, newId });
  await viewer.readRemote();
  assert.equal(viewer.snapshot().state.remote.status, "none");
});

test("prefs persist across a reload", async () => {
  const storage = fakeStorage();
  const s = createStore({ host: fakeHost(CLAUDE_FILES), storage, relay: null, clock: clockAt(T0), locks: null, newId });
  await s.check();
  await s.setPrefs({ deviceName: "Desk" });
  assert.equal(JSON.parse(storage.map.get(PREFS_KEY)).deviceName, "Desk");
  const again = createStore({ host: fakeHost(), storage, relay: null, clock: clockAt(T0), locks: null, newId });
  assert.equal(again.snapshot().prefs.deviceName, "Desk");
  assert.equal(again.snapshot().prefs.source, "builtin");
});

// --- Sharing is pinned to one community -----------------------------------

const live = async (session) => {
  const viewer = createStore({ host: fakeHost(), storage: fakeStorage(), relay: fakeRelay(session), clock: clockAt(T0), locks: null, newId });
  await viewer.check();
  await viewer.readRemote();
  return viewer.snapshot().state.remote.status;
};
const select = (relay, session, scope) => Object.assign(relay.state, { session, scope });
const desktopIn = (session, over = {}) => {
  const relay = fakeRelay(session);
  const clock = clockAt(T0);
  const storage = fakeStorage();
  const store = createStore({ host: fakeHost(CLAUDE_FILES), storage, relay, clock, locks: null, newId, ...over });
  return { relay, clock, storage, store };
};

test("another community gets nothing: no publish, no channel", async () => {
  const a = fakeSession();
  const b = fakeSession();
  const { relay, clock, store } = desktopIn(a);
  await store.check();
  await store.setPrefs({ share: true });
  select(relay, b, `wss://two:${VIEWER}`);
  for (const t of [20_000, 200_000, 16 * 60_000]) {
    clock.now = T0 + t;
    await store.check();
  }
  assert.equal(b.created.length, 0);
  assert.equal(b.events.length, 0);
  assert.equal(store.snapshot().prefs.shareScope, `wss://one:${VIEWER}|${VIEWER}`);
});

test("turning sharing off while a publish is in flight still ends withdrawn", async () => {
  const a = fakeSession();
  let release;
  const gate = new Promise((r) => (release = r));
  const realPublish = a.configArtifactWriter.publish;
  let first = true;
  a.configArtifactWriter.publish = async (event) => {
    if (first) {
      first = false;
      await gate;
    }
    return realPublish(event);
  };
  const { store } = desktopIn(a);
  await store.check();
  const on = store.setPrefs({ share: true }); // its publish waits on the gate
  await new Promise((r) => setTimeout(r, 0));
  const off = store.setPrefs({ share: false });
  release();
  await Promise.all([on, off]);
  assert.equal(tag(a.events.at(-1), "op"), "delete");
  assert.equal(await live(a), "none");
  assert.deepEqual(store.snapshot().prefs.pendingWithdrawals, []);
});

test("Share here instead: the old community's snapshot is withdrawn when it is next open", async () => {
  const a = fakeSession();
  const b = fakeSession();
  const { relay, store } = desktopIn(a);
  await store.check();
  await store.setPrefs({ share: true });
  select(relay, b, `wss://two:${VIEWER}`);
  await store.setPrefs({ shareHere: true });
  assert.equal(b.events.length, 1); // published in B at once
  assert.deepEqual(store.snapshot().prefs.pendingWithdrawals.map((w) => w.scope), [`wss://one:${VIEWER}|${VIEWER}`]);
  assert.equal(await live(a), "ok"); // still readable until A is open again
  select(relay, a, `wss://one:${VIEWER}`);
  await store.check();
  assert.equal(await live(a), "none");
  assert.deepEqual(store.snapshot().prefs.pendingWithdrawals, []);
});

test("A → B → A before A's delete: A is not deleted and republishes unchanged figures", async () => {
  const a = fakeSession();
  const b = fakeSession();
  const { relay, store } = desktopIn(a);
  await store.check();
  await store.setPrefs({ share: true });
  const inA = a.events.length;
  select(relay, b, `wss://two:${VIEWER}`);
  await store.setPrefs({ shareHere: true });
  select(relay, a, `wss://one:${VIEWER}`);
  await store.setPrefs({ shareHere: true });
  assert.equal(a.events.some((e) => tag(e, "op") === "delete"), false);
  assert.equal(a.events.length, inA + 1); // the cache was cleared, so it published
  assert.deepEqual(store.snapshot().prefs.pendingWithdrawals.map((w) => w.scope), [`wss://two:${VIEWER}|${VIEWER}`]);
});

test("a withdrawal that fails is kept and retried", async () => {
  const a = fakeSession();
  const { clock, store } = desktopIn(a);
  await store.check();
  await store.setPrefs({ share: true });
  const realPublish = a.configArtifactWriter.publish;
  a.configArtifactWriter.publish = async () => {
    throw new Error("Relay offline");
  };
  await store.setPrefs({ share: false });
  assert.equal(store.snapshot().prefs.pendingWithdrawals.length, 1);
  assert.equal(await live(a), "ok");
  a.configArtifactWriter.publish = realPublish;
  clock.now = T0 + 30_000; // inside the retry wait
  await store.check();
  assert.equal(store.snapshot().prefs.pendingWithdrawals.length, 1);
  clock.now = T0 + 61_000;
  await store.check();
  assert.deepEqual(store.snapshot().prefs.pendingWithdrawals, []);
  assert.equal(await live(a), "none");
});

test("a rename publishes, but only after the 180 s floor", async () => {
  const a = fakeSession();
  const { clock, store } = desktopIn(a);
  await store.check();
  await store.setPrefs({ share: true });
  const n = a.events.length;
  clock.now = T0 + 60_000;
  await store.setPrefs({ deviceName: "Office" });
  assert.equal(a.events.length, n);
  clock.now = T0 + 181_000;
  await store.check();
  assert.equal(a.events.length, n + 1);
  assert.ok(a.events.at(-1).content.includes("Office"));
});

test("a slow read from the old community can't overwrite the new one's state", async () => {
  const a = fakeSession();
  const b = fakeSession();
  // Something shared in A, so a read there finds it.
  const { store: desk } = desktopIn(a);
  await desk.check();
  await desk.setPrefs({ share: true });

  let release;
  const gate = new Promise((r) => (release = r));
  const slowRead = a.snapshotRead;
  a.snapshotRead = async (...args) => {
    await gate;
    return slowRead(...args);
  };
  const relay = fakeRelay(a);
  const listeners = [];
  relay.subscribe = (fn) => (listeners.push(fn), () => {});
  const viewer = createStore({ host: fakeHost(), storage: fakeStorage(), relay, clock: clockAt(T0), locks: null, newId });
  await viewer.check();
  const pending = viewer.readRemote();
  await new Promise((r) => setTimeout(r, 0));
  select(relay, b, `wss://two:${VIEWER}`);
  await viewer.readRemote(true); // B has nothing shared
  assert.equal(viewer.snapshot().state.remote.status, "none");
  release();
  await pending;
  assert.equal(viewer.snapshot().state.remote.status, "none");
});

test("sharing again right after a confirmed withdrawal publishes unchanged figures at once", async () => {
  const a = fakeSession();
  const { clock, store } = desktopIn(a);
  await store.check();
  await store.setPrefs({ share: true });
  clock.now = T0 + 30_000;
  await store.setPrefs({ share: false });
  assert.equal(await live(a), "none");
  clock.now = T0 + 40_000;
  await store.setPrefs({ share: true });
  assert.equal(await live(a), "ok");
});

test("re-pinning a community while its withdrawal is in flight ends shared there", async () => {
  const a = fakeSession();
  const { store } = desktopIn(a);
  await store.check();
  await store.setPrefs({ share: true });
  let release;
  const gate = new Promise((r) => (release = r));
  const realPublish = a.configArtifactWriter.publish;
  a.configArtifactWriter.publish = async (event) => {
    if (tag(event, "op") === "delete") await gate;
    return realPublish(event);
  };
  const off = store.setPrefs({ share: false }); // the delete waits on the gate
  await new Promise((r) => setTimeout(r, 0));
  const on = store.setPrefs({ share: true });
  release();
  await Promise.all([off, on]);
  assert.equal(await live(a), "ok");
  assert.deepEqual(store.snapshot().prefs.pendingWithdrawals, []);
});

// --- A settings write that fails -------------------------------------------

const failingWrites = (storage) => {
  const real = storage.setItem;
  storage.failing = false;
  storage.setItem = (k, v) => {
    if (storage.failing && k === PREFS_KEY) throw new Error("QuotaExceededError");
    return real(k, v);
  };
  return storage;
};

test("turning sharing off when the save fails still stops sharing and deletes", async () => {
  const a = fakeSession();
  const storage = failingWrites(fakeStorage());
  const { clock, store } = desktopIn(a, { storage });
  await store.check();
  await store.setPrefs({ share: true });
  storage.failing = true;
  await store.setPrefs({ share: false });
  assert.equal(store.snapshot().unsaved, true);
  assert.equal(JSON.parse(storage.map.get(PREFS_KEY)).share, true); // the old consent is still stored
  assert.equal(tag(a.events.at(-1), "op"), "delete");
  const n = a.events.length;
  clock.now = T0 + 16 * 60_000; // past the heartbeat: nothing more goes out
  await store.check();
  assert.equal(a.events.length, n);
  assert.equal(await live(a), "none");
  // Retry lands once storage accepts writes again.
  storage.failing = false;
  await store.retrySave();
  assert.equal(store.snapshot().unsaved, false);
  assert.equal(JSON.parse(storage.map.get(PREFS_KEY)).share, false);
});

test("turning sharing on when the save fails shares nothing", async () => {
  const a = fakeSession();
  const storage = failingWrites(fakeStorage());
  const { store } = desktopIn(a, { storage });
  await store.check();
  storage.failing = true;
  await store.setPrefs({ share: true });
  assert.equal(store.snapshot().unsaved, true);
  assert.equal(a.events.length, 0);
  storage.failing = false;
  await store.retrySave();
  assert.equal(a.events.length, 1);
});

test("cold start with storage that rejects writes publishes nothing until Retry lands", async () => {
  const a = fakeSession();
  const storage = failingWrites(fakeStorage());
  storage.failing = true; // from the first launch
  const { clock, store } = desktopIn(a, { storage });
  await store.check();
  assert.equal(store.snapshot().unsaved, true);
  await store.setPrefs({ share: true });
  clock.now = T0 + 16 * 60_000;
  await store.check();
  assert.equal(storage.map.has(PREFS_KEY), false);
  assert.equal(a.events.length, 0);
  storage.failing = false;
  await store.retrySave();
  assert.equal(store.snapshot().unsaved, false);
  assert.equal(a.events.length, 1);
  assert.equal(JSON.parse(storage.map.get(PREFS_KEY)).deviceId, store.snapshot().prefs.deviceId);
});
