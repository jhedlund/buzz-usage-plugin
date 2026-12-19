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
function fakeRelay(session, scope = "wss://one") {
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

test("switching community publishes there at once", async () => {
  const one = fakeSession();
  const two = fakeSession();
  const relay = fakeRelay(one);
  const s = createStore({ host: fakeHost(CLAUDE_FILES), storage: fakeStorage(), relay, clock: clockAt(T0), locks: null, newId });
  await s.check();
  await s.setPrefs({ share: true });
  await s.check();
  Object.assign(relay.state, { session: two, scope: "wss://two" });
  await s.check();
  assert.equal(two.events.length, 1);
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
