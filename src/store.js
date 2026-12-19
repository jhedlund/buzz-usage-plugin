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
const RETRY_MS = 60_000; // after a failed publish or withdrawal
const CACHE_KEY = "jhedlund.usage-hud.published.v1";
const WRITE_MS = 20_000;

const defaultLocks = () => globalThis.navigator?.locks ?? null;

// The last publish, { scope, at, key }, for the 180 s floor and the change
// check. Only good for the scope it names; cleared when that scope's snapshot
// is withdrawn or the pin moves, so a new pin publishes at once.
function readCache(storage, scope) {
  try {
    const v = JSON.parse(storage.getItem(CACHE_KEY) ?? "null");
    return v && v.scope === scope && typeof v.at === "number" ? v : null;
  } catch {
    return null;
  }
}
const clearCache = (storage) => {
  try {
    storage.removeItem(CACHE_KEY);
  } catch {
    // nothing to clear
  }
};

/** Pinning sharing to `scope`: a pin and a pending withdrawal never name the same scope. */
export function pinTo(prefs, scope) {
  const pending = prefs.pendingWithdrawals.filter((w) => w.scope !== scope);
  if (prefs.shareScope && prefs.shareScope !== scope)
    pending.push({ scope: prefs.shareScope, deviceId: prefs.deviceId });
  return { ...prefs, share: true, shareScope: scope, pendingWithdrawals: pending };
}

/** Stopping sharing: the pinned scope's snapshot is owed a withdrawal. */
export function unpin(prefs) {
  const pending = prefs.pendingWithdrawals.filter((w) => w.scope !== prefs.shareScope);
  if (prefs.shareScope) pending.push({ scope: prefs.shareScope, deviceId: prefs.deviceId });
  return { ...prefs, share: false, shareScope: null, pendingWithdrawals: pending };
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
  // This window's latest intent. When a save fails (`unsaved`), it differs
  // from the stored prefs, and consent fails closed: sharing needs both.
  let prefs = loadPrefs(storage);
  let unsaved = false;
  let remote = { status: "loading", snapshot: null };
  let picked = null; // { id, at }: the device an unpinned remote view settled on
  const failedAt = {}; // ledger key -> when its last write failed
  let stores = new WeakMap(); // relay session -> shareStore

  const records = () => Object.fromEntries(collectors.map((c) => [c.key, c.collector.record()]));
  const state = () => (prefs?.source === "remote" ? { remote } : records());
  const currentScope = () => share()?.key ?? null;
  let snapshot = { state: state(), now: clock(), prefs, scope: null, unsaved };
  const listeners = new Set();

  const publish = () => {
    snapshot = { state: state(), now: clock(), prefs, scope: currentScope(), unsaved };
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
    return { store, key: `${snap.scope ?? ""}|${viewer}` };
  }

  async function ensurePrefs() {
    if (prefs) return;
    const found = await Promise.all(sources.map((s) => findCredentials(host, s)));
    // Unreadable counts as present: a sign-in exists, it just can't be read now.
    const probe = Object.fromEntries(sources.map((s, i) => [s.key, !found[i].absent]));
    setSaved(loadPrefs(storage) ?? initialPrefs(probe, newId(), platform));
    publish();
  }

  // Publishing and withdrawing run one at a time across windows (Web Lock)
  // and in this window (`syncing`); a request that arrives meanwhile runs
  // again afterwards, so the last choice always wins.
  let syncing = false;
  let rerun = false;
  async function sync() {
    if (syncing) {
      rerun = true;
      return;
    }
    syncing = true;
    try {
      do {
        rerun = false;
        // Waits for the lock: a withdrawal must never be dropped.
        if (locks) await locks.request("jhedlund.usage-hud.publish", () => syncOnce());
        else await syncOnce();
      } while (rerun);
    } finally {
      syncing = false;
      publish();
    }
  }

  async function syncOnce() {
    const target = share();
    if (!target) return;
    const scope = target.key;
    const now = clock();
    if (now - (failedAt[scope] ?? 0) < RETRY_MS) return;
    // Act on the prefs as saved now (another window, or a click while this
    // waited for the lock, may have changed them) and on this window's intent.
    // Publishing needs both to say so; a withdrawal either one owes runs.
    if (!prefs) return;
    // `stored` is only what storage actually holds; never this window's intent
    // standing in for it.
    let stored = loadPrefs(storage);
    if (!unsaved && stored) prefs = stored;
    if (!unsaved && stored?.source === "builtin" && stored.share && !stored.shareScope) {
      // Shared before pins existed: pin where it is now.
      setSaved(pinTo(stored, scope));
      stored = unsaved ? null : prefs;
    }
    const sharesHere = (p) => !!p && p.source === "builtin" && p.share && p.shareScope === scope;
    // Publishing needs a saved pin here that this window's intent agrees with,
    // for the same device: so a device whose choice never saved shares nothing,
    // and a reload can always find the device to withdraw.
    const publishing = sharesHere(stored) && sharesHere(prefs) && stored.deviceId === prefs.deviceId;
    const signal = AbortSignal.timeout(WRITE_MS);
    const owed = [...prefs.pendingWithdrawals, ...(stored?.pendingWithdrawals ?? [])].find((w) => w.scope === scope);
    if (owed && !publishing) {
      try {
        await target.store.remove(owed.deviceId, signal);
        const base = unsaved ? prefs : loadPrefs(storage) ?? prefs;
        setSaved({ ...base, pendingWithdrawals: base.pendingWithdrawals.filter((w) => w.scope !== scope) });
        if (readCache(storage, scope)) clearCache(storage);
      } catch {
        failedAt[scope] = now; // retried; Settings shows it pending meanwhile
      }
      return;
    }
    if (!publishing) return;
    const next = buildSnapshot({ id: stored.deviceId, name: stored.deviceName }, records(), deriveView(records(), now), now);
    if (!shouldPublish(readCache(storage, scope), next, now)) return;
    try {
      await target.store.publish(next, signal);
      storage.setItem(CACHE_KEY, JSON.stringify({ scope, at: now, key: snapshotKey(next) }));
    } catch {
      failedAt[scope] = now;
    }
  }

  function setSaved(next) {
    prefs = next;
    unsaved = !savePrefs(storage, next);
  }

  /** The Settings card's Retry for a save that failed. */
  async function retrySave() {
    if (prefs) setSaved(prefs);
    publish();
    await sync();
  }

  // Remote reads: each read is numbered, and only the newest applies, so a
  // slow read from before a community or device change can't overwrite the
  // new state.
  let readSeq = 0;
  function resetRemote() {
    readSeq++;
    picked = null;
    remote = { status: "loading", snapshot: null };
    publish();
  }

  async function readRemote(force = false) {
    if (prefs?.source !== "remote") return;
    const target = share();
    if (!target) return;
    const mine = ++readSeq;
    const now = clock();
    const signal = AbortSignal.timeout(WRITE_MS);
    let next;
    let nextPicked = picked;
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
          nextPicked = found ? { id: found.device.id, at: now } : null;
        }
      }
      next = found ? { status: "ok", snapshot: found } : { status: "none", snapshot: null };
    } catch {
      next = { status: remote.snapshot ? "ok" : "error", snapshot: remote.snapshot };
    }
    if (mine !== readSeq) return; // superseded
    picked = nextPicked;
    remote = next;
    publish();
  }

  async function check() {
    await ensurePrefs();
    if (prefs.source === "builtin") {
      const changed = await Promise.all(collectors.map((c) => c.collector.poll().catch(() => false)));
      if (changed.some(Boolean)) publish();
    }
    // Also in remote mode: a withdrawal may still be owed.
    await sync();
  }

  /** Saves new prefs and acts on what changed. */
  /**
   * Saves a change and acts on it. `share: true` (or `shareHere: true`)
   * pins sharing to the selected community; `share: false`, or showing
   * another device instead, withdraws the pinned snapshot.
   */
  async function setPrefs(change) {
    await ensurePrefs();
    const before = unsaved ? prefs : loadPrefs(storage) ?? prefs;
    const { share: shareOn, shareHere, ...rest } = change;
    let next = { ...before, ...rest };
    const scope = currentScope();
    if (shareOn === true || shareHere === true) {
      if (!scope) throw new Error("Connect to a community to share from it.");
      next = pinTo(next, scope);
      clearCache(storage);
    } else if (shareOn === false || (next.source === "remote" && before.share)) {
      next = unpin(next);
    }
    setSaved(next);
    if (next.remoteDevice !== before.remoteDevice || next.source !== before.source) resetRemote();
    else publish();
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
        if (!unsaved) prefs = loadPrefs(storage) ?? prefs;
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
        // Another community's snapshot is not this one's.
        if (prefs?.source === "remote") resetRemote();
        void readRemote(true);
        void sync(); // publish there, or finish a withdrawal owed there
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
    retrySave,
    devices,
    snapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
