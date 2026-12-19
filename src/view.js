// Everything the card draws, worked out from the collectors' records and a
// clock. Pure, so the rules can be checked without a host.

import { REFRESH_S } from "./sources/schedule.js";
import { LIVE_MS } from "./share.js";

// Same colours as the ai-usage-hud tray, so the card reads the same at a glance.
const OK = "rgb(122, 190, 240)";
const WARN = "rgb(224, 168, 68)";
const CRIT = "rgb(219, 88, 74)";

export function pctColor(pct) {
  if (pct >= 90) return CRIT;
  if (pct >= 70) return WARN;
  return OK;
}

function time(ms) {
  return Number.isFinite(ms) ? ms : null;
}

// usage-hud.ps1 Format-Span, with whole units truncated rather than rounded.
export function span(ms) {
  if (!(ms > 0)) return "now";
  const minutes = Math.floor(ms / 60_000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days >= 1) return `${days}d ${hours % 24}h`;
  if (hours >= 1) return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
  return `${minutes}m`;
}

const pad = (n) => String(n).padStart(2, "0");
export function hhmm(ms) {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function claudeName(limit) {
  switch (limit?.kind) {
    case "session":
      return "Session (5h)";
    case "weekly_all":
      return "Week (all models)";
    case "weekly_scoped":
      return "Week - " + (limit.scope?.model?.display_name ?? "scoped");
    default:
      return String(limit?.kind ?? "limit");
  }
}

function clampPct(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, n) : 0;
}

// Why the latest poll failed, as the tray words it.
export function failureNote(record, app, now) {
  const retry = "retry in " + span(record.nextPoll - now);
  switch (record.failure) {
    case "rate":
      return "rate limited - " + retry;
    case "auth":
      return `sign-in expired - open ${app}`;
    case "error":
      return "couldn't check - " + retry;
    default:
      return "";
  }
}

// One vendor's group, or null when this device has no sign-in for it.
// rowsOf(data, now) gives { name, pct, reset } per limit.
// A record from another device's snapshot carries that device's own `stale`
// verdict and no failure: the header line says where and when it is from.
function group(record, app, now, rowsOf) {
  if (!record || record.absent) return null;
  const remote = record.remote === true;
  const failure = remote ? "" : failureNote(record, app, now);
  if (!record.data) {
    return { plan: "", rows: [], message: failure || "checking…", bar: null };
  }
  const age = now - record.at;
  // Panel rule (Update-Claude): only say "as of" once the figure has outlived
  // the live poll cycle, so a backoff doesn't flag fresh data.
  const stale = !remote && age > record.interval * 1.5 * 1000;
  const rows = rowsOf(record.data, now).map((row, i) => {
    const notes = [];
    if (row.reset !== null)
      notes.push(row.expired ? "reset " + span(now - row.reset) + " ago" : "resets in " + span(row.reset - now));
    if (i === 0 && failure) notes.push(failure);
    if (i === 0 && (stale || failure)) notes.push("as of " + hhmm(record.at));
    return { name: row.name, pct: row.pct, note: notes.join("  -  ") };
  });
  return {
    plan: typeof record.data.plan === "string" ? record.data.plan : "",
    rows,
    message: rows.length ? "" : failure || "no limits reported",
    // Tray rule (Get-TrayState): hollow once older than 2 x nominal refresh.
    bar: rows.length
      ? { pct: Math.max(...rows.map((r) => r.pct)), stale: remote ? record.stale : age > 2 * REFRESH_S * 1000 }
      : null,
  };
}

function claudeRows(data) {
  return (Array.isArray(data.limits) ? data.limits : []).filter(Boolean).map((limit) => ({
    name: claudeName(limit),
    pct: clampPct(limit.percent),
    reset: time(Date.parse(limit.resets_at)),
    expired: false,
  }));
}

function codexRows(data, now) {
  return (Array.isArray(data.windows) ? data.windows : []).filter(Boolean).map((w) => {
    const reset = time(Date.parse(w.resets_at));
    // Get-CodexWindows: past resets_at the window has rolled over, so the
    // figure describes a window that no longer exists.
    const expired = reset !== null && reset <= now;
    return { name: String(w.name ?? "window"), pct: expired ? 0 : clampPct(w.used_percent), reset, expired };
  });
}

// A snapshot from another device as collector-shaped records.
export function remoteRecords(snapshot, live) {
  const record = (vendor) =>
    vendor
      ? { remote: true, absent: false, data: vendor.data, at: vendor.at, stale: vendor.stale || !live, failure: null }
      : { remote: true, absent: true };
  return { claude: record(snapshot.claude), codex: record(snapshot.codex) };
}

// state: { claude, codex } as the collectors keep them; or, showing another
// device, { remote: { status, snapshot? } } where status is "loading",
// "ok", "none" (nothing shared in this community) or "error".
export function deriveView(state, now) {
  let records = state;
  let remote = null;
  if (state.remote) {
    const { status, snapshot } = state.remote;
    if (status === "ok" && snapshot) {
      const live = now - snapshot.publishedAt < LIVE_MS;
      remote = { status, name: snapshot.device.name, publishedAt: snapshot.publishedAt, live };
      records = remoteRecords(snapshot, live);
    } else {
      remote = { status };
      records = {};
    }
  }
  const claude = group(records.claude, "Claude Code", now, claudeRows);
  const codex = group(records.codex, "Codex", now, codexRows);
  const bars = [];
  if (claude?.bar) bars.push({ name: "Claude", ...claude.bar });
  if (codex?.bar) bars.push({ name: "Codex", ...codex.bar });
  return { claude, codex, bars, remote, empty: !claude && !codex };
}

// The remote header line, or the reason there is nothing to show.
export function remoteNote(remote, now) {
  if (!remote) return "";
  switch (remote.status) {
    case "ok":
      return `from ${remote.name} - ${remote.live ? "as of" : "not live since"} ${hhmm(remote.publishedAt)}` +
        (remote.live ? "" : ` (${span(now - remote.publishedAt)} ago)`);
    case "loading":
      return "Looking for a shared device…";
    case "none":
      return "No shared device in this community. Turn on sharing in Settings on a device that runs Claude Code or Codex, with this community selected.";
    default:
      return "Couldn't read shared usage. Retrying.";
  }
}

// One bar's fill in the icon. Rounds up like the tray, so any usage shows. A
// stale bar is an inset 1px outline, which needs 3px of length to leave a
// visible slit; shorter, it would draw as nothing or as a solid block.
export function barFill(pct, stale, width) {
  if (!(pct > 0)) return null;
  const len = Math.min(width, Math.max(stale ? 3 : 1, Math.ceil((width * Math.min(100, pct)) / 100)));
  return stale ? { outline: true, width: len - 1 } : { outline: false, width: len };
}

// Header text when collapsed: each bar's percentage, in bar order.
export function headerMetadata(view) {
  return view.bars.map((b) => `${Math.round(b.pct)}%`).join(" · ");
}
