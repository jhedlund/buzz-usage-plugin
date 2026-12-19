// This device's choices, kept in localStorage (there is no plugin storage
// API) and offered on the Settings card.
// - source: "builtin" collects here; "remote" shows another device's snapshot.
// - share: a builtin device publishes its reading for the account's others,
//   only in shareScope ("relay scope|viewer"), the community it was turned on
//   in. pendingWithdrawals: [{ scope, deviceId }] snapshots left in scopes
//   this device stopped sharing in, deleted when each is selected again.
// - remoteDevice: the device a remote view shows; unset means the newest one.

export const PREFS_KEY = "jhedlund.usage-hud.prefs.v1";
const MAX_NAME = 60;

export function cleanName(name) {
  return String(name ?? "")
    .replace(/[\p{Cc}\u2028\u2029]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_NAME);
}

function defaultName(id, platform) {
  const os = /win/i.test(platform) ? "Windows" : /mac/i.test(platform) ? "Mac" : /linux/i.test(platform) ? "Linux" : "Device";
  return `${os} ${id.slice(0, 4)}`;
}

/** First run: collect here when a sign-in file exists, else show another device. */
export function initialPrefs(probe, id, platform = "") {
  return {
    source: probe.claude || probe.codex ? "builtin" : "remote",
    share: false,
    shareScope: null,
    pendingWithdrawals: [],
    deviceId: id,
    deviceName: defaultName(id, platform),
    remoteDevice: null,
  };
}

/** Saved prefs, or null when there are none or they can't be used. */
export function parsePrefs(text) {
  let v;
  try {
    v = JSON.parse(text ?? "null");
  } catch {
    return null;
  }
  if (!v || typeof v !== "object" || typeof v.deviceId !== "string" || !v.deviceId) return null;
  return {
    source: v.source === "remote" ? "remote" : "builtin",
    share: v.share === true,
    shareScope: typeof v.shareScope === "string" && v.shareScope ? v.shareScope : null,
    pendingWithdrawals: Array.isArray(v.pendingWithdrawals)
      ? v.pendingWithdrawals.filter((w) => typeof w?.scope === "string" && typeof w?.deviceId === "string")
      : [],
    deviceId: v.deviceId,
    deviceName: cleanName(v.deviceName) || defaultName(v.deviceId, ""),
    remoteDevice: typeof v.remoteDevice === "string" && v.remoteDevice ? v.remoteDevice : null,
  };
}

export function loadPrefs(storage) {
  try {
    return parsePrefs(storage.getItem(PREFS_KEY));
  } catch {
    return null;
  }
}

/** Whether the write landed; a full or unavailable storage throws. */
export function savePrefs(storage, prefs) {
  try {
    storage.setItem(PREFS_KEY, JSON.stringify(prefs));
    return true;
  } catch {
    return false;
  }
}
