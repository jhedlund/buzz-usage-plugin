// One store per plugin revision, outside React: a sidebar card body is not a
// lifetime to hang polling on, and the icon needs the same data as the body.
//
// In "builtin" mode the collectors poll here, and with sharing on the reading
// is published for the account's other devices. In "remote" mode nothing is
// polled; the store reads another device's snapshot from the relay instead.

import { createCollector, findCredentials, storageKey } from "./collector.js";
import { initialPrefs, loadPrefs, PREFS_KEY, savePrefs } from "./prefs.js";
import { buildSnapshot, shareStore, shouldPublish, snapshotKey } from "./share.js";
import { claude } from "./sources/claude.js";
import { codex } from "./sources/codex.js";
import { deriveView } from "./view.js";

const CHECK_MS = 20_000; // how often to see whether a poll or publish is due
const TICK_MS = 60_000; // countdowns move by the minute
const REMOTE_MS = 60_000; // how often a remote view reads the snapshot
const RELIST_MS = 15 * 60_000; // how often an unpinned remote view looks for a newer device
const RETRY_MS = 60_000; // after a failed publish
const PUBLISHED_KEY = "jhedlund.usage-hud.share.v1";

const defaultLocks = () => globalThis.navigator?.locks ?? null;

function readPublished(storage) {
  try {
    const v = JSON.parse(storage.getItem(PUBLISHED_KEY) ?? "null");
    return v && typeof v.at === "number" ? v : null;
  } catch {
    return null;
  }
}

export function createStore({
  host,
  storage,
  relay,
  clock = Date.now,
  locks = defaultLocks(),
  newId = () => crypto.randomUUID(),
  platform = globalThis.navigator?.userAgentData?.platform ?? globalThis.navigator?.platform ?? "",
}) {
  const sources = [claude, codex];
  const collectors = sources.map((source) => ({
    key: source.key,
    storageKey: storageKey(source),
    collector: createCollector({ host, storage, source, clock, locks }),
  }));
  let prefs = loadPrefs(storage);
  let remote = { status: "loading", snapshot: null };
  let picked = null; // { id, at }: the device an unpinned remote view settled on
  let publishError = 0; // when the last publish failed
  let stores = new WeakMap(); // relay session -> shareStore

  const records = () => Object.fromEntries(collectors.map((c) => [c.key, c.collector.record()]));
  const state = () => (prefs?.source === "remote" ? { remote } : records());
  let snapshot = { state: state(), now: clock(), prefs };
  const listeners = new Set();

  const publish = () => {
    snapshot = { state: state(), now: clock(), prefs };
    for (const listener of listeners) listener();
  };

  // The relay session and its share store, when the selected community is ready.
  function share() {
    const snap = relay?.snapshot?.();
    if (!snap || snap.status !== "ready" || !snap.session) return null;
    const viewer = snap.viewer ?? snap.session.viewer;
    if (!viewer) return null;
    let store = stores.get(snap.session);
    if (!store) {
      store = shareStore(snap.session, viewer);
      stores.set(snap.session, store);
    }
    return { store, scope: snap.scope ?? "" };
  }

  async function ensurePrefs() {
    if (prefs) return;
    const found = await Promise.all(sources.map((s) => findCredentials(host, s)));
    // Unreadable counts as present: a sign-in exists, it just can't be read now.
    const probe = Object.fromEntries(sources.map((s, i) => [s.key, !found[i].absent]));
    prefs = loadPrefs(storage) ?? initialPrefs(probe, newId(), platform);
    savePrefs(storage, prefs);
    publish();
  }

  let publishing = false;
  async function publishShare() {
    if (prefs?.source !== "builtin" || !prefs.share || publishing) return;
    const now = clock();
    if (now - publishError < RETRY_MS) return;
    const target = share();
    if (!target) return;
    const view = deriveView(records(), now);
    const next = buildSnapshot({ id: prefs.deviceId, name: prefs.deviceName }, records(), view, now);
    const last = readPublished(storage);
    const moved = last && last.scope !== target.scope; // another community selected
    if (!moved && !shouldPublish(last, next, now)) return;
    const run = async () => {
      // Another window may have published while this one waited.
      const again = readPublished(storage);
      if (again && again.scope === target.scope && !shouldPublish(again, next, now)) return;
      try {
        await target.store.publish(next, AbortSignal.timeout(20_000));
        storage.setItem(PUBLISHED_KEY, JSON.stringify({ key: snapshotKey(next), at: now, scope: target.scope }));
      } catch {
        publishError = now;
      }
    };
    publishing = true;
    try {
      if (locks) await locks.request("jhedlund.usage-hud.publish", { ifAvailable: true }, (lock) => lock && run());
      else await run();
    } finally {
      publishing = false;
    }
  }

  let reading = false;
  async function readRemote(force = false) {
    if (prefs?.source !== "remote" || reading) return;
    const target = share();
    if (!target) return;
    reading = true;
    const now = clock();
    const signal = AbortSignal.timeout(20_000);
    try {
      let found = null;
      const pinned = prefs.remoteDevice;
      if (pinned) {
        found = await target.store.read(pinned, signal);
      } else {
        if (picked && (force || now - picked.at < RELIST_MS)) found = await target.store.read(picked.id, signal);
        if (!found) {
          const devices = (await target.store.list(signal)).filter((d) => d.device.id !== prefs.deviceId);
          found = devices[0] ?? null;
          picked = found ? { id: found.device.id, at: now } : null;
        }
      }
      remote = found ? { status: "ok", snapshot: found } : { status: "none", snapshot: null };
    } catch {
      remote = { status: remote.snapshot ? "ok" : "error", snapshot: remote.snapshot };
    } finally {
      reading = false;
    }
    publish();
  }

  async function check() {
    await ensurePrefs();
    if (prefs.source !== "builtin") return;
    const changed = await Promise.all(collectors.map((c) => c.collector.poll().catch(() => false)));
    if (changed.some(Boolean)) publish();
    await publishShare();
  }

  /** Saves new prefs and acts on what changed. */
  async function setPrefs(change) {
    await ensurePrefs();
    const before = prefs;
    prefs = { ...prefs, ...change };
    savePrefs(storage, prefs);
    if (prefs.remoteDevice !== before.remoteDevice || prefs.source !== before.source) {
      picked = null;
      remote = { status: "loading", snapshot: null };
    }
    publish();
    const wasSharing = before.source === "builtin" && before.share;
    const sharing = prefs.source === "builtin" && prefs.share;
    if (wasSharing && !sharing) {
      // Turning sharing off withdraws this device's snapshot.
      try {
        await share()?.store.remove(prefs.deviceId, AbortSignal.timeout(20_000));
        storage.removeItem?.(PUBLISHED_KEY);
      } catch {
        // The record stays until sharing is turned on and off again.
      }
    } else if (sharing && (!wasSharing || prefs.deviceName !== before.deviceName)) {
      storage.removeItem?.(PUBLISHED_KEY); // publish at the next check
    }
    await check();
    await readRemote(true);
  }

  /** The devices sharing in the selected community, for the Settings picker. */
  async function devices() {
    const target = share();
    if (!target) return [];
    return target.store.list(AbortSignal.timeout(20_000));
  }

  function start() {
    const visible = () => document.visibilityState !== "hidden";
    const onVisibility = () => {
      if (!visible()) return;
      publish();
      void readRemote();
    };
    const onStorage = (event) => {
      if (event.key === PREFS_KEY) {
        prefs = loadPrefs(storage) ?? prefs;
        publish();
        return;
      }
      const c = collectors.find((c) => c.storageKey === event.key);
      if (c && c.collector.refresh()) publish();
    };
    // A relay that becomes ready, or a community switch, is worth a read now;
    // other relay changes are not.
    let relayKey = "";
    const offRelay =
      relay?.subscribe?.(() => {
        const snap = relay.snapshot();
        const key = `${snap.status}|${snap.scope ?? ""}|${snap.generation ?? ""}`;
        if (key === relayKey) return;
        relayKey = key;
        picked = null;
        // Another community's snapshot is not this one's.
        if (prefs?.source === "remote") remote = { status: "loading", snapshot: null };
        void readRemote(true);
      }) ?? (() => {});
    void check().then(() => readRemote());
    // Polls carry on while Buzz is hidden, as the tray's did while its panel
    // was: the numbers are for whoever looks next, here or on another device.
    const checker = setInterval(() => void check(), CHECK_MS);
    const reader = setInterval(() => visible() && void readRemote(), REMOTE_MS);
    const ticker = setInterval(() => visible() && publish(), TICK_MS);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("storage", onStorage);
    return () => {
      clearInterval(checker);
      clearInterval(reader);
      clearInterval(ticker);
      offRelay();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("storage", onStorage);
      listeners.clear();
      stores = new WeakMap();
    };
  }

  return {
    start,
    check,
    readRemote,
    setPrefs,
    devices,
    snapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
