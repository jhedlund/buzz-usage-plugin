// AI Usage: a Buzz sidebar card for the ai-usage-hud tray app.
//
// The card is a second view onto the tray app, not a second poller. It only
// reads the cache files usage-hud.ps1 writes. The Claude usage endpoint allows
// about one call per 141s, shared with the tray and with every Claude Code
// session on this machine, so a plugin polling it too would starve /usage.
// Codex comes from codex.json, which the tray derives from its rollout logs,
// rather than re-parsing those logs here.

export const inject = ["react", "host"];

const DIR = "~/AppData/Local/ClaudeUsageHud/";
const FILES = {
  limits: DIR + "limits.json",
  schedule: DIR + "claude-schedule.json",
  codex: DIR + "codex.json",
};
const READ_MS = 20_000; // the tray's own UI tick
const TICK_MS = 60_000; // countdowns move by the minute
// The tray's hollow-bar rule measures age against its nominal -RefreshSeconds,
// not the live backoff interval (README, FINDINGS #11). The tray publishes it
// as `refresh` in claude-schedule.json; files from before that get the default.
const DEFAULT_REFRESH_S = 180;
// The tray re-checks every 20s, so a nextPoll this far in the past means
// nothing is polling: the tray has exited, or the screen is locked.
const IDLE_GRACE_MS = 120_000;

// Same colours as the tray and panel (usage-hud.ps1 $okCol/$warnCol/$critCol),
// so the card and the taskbar icon read the same at a glance.
const OK = "rgb(122, 190, 240)";
const WARN = "rgb(224, 168, 68)";
const CRIT = "rgb(219, 88, 74)";

export function pctColor(pct) {
  if (pct >= 90) return CRIT;
  if (pct >= 70) return WARN;
  return OK;
}

// The cache files are written by Windows PowerShell 5.1 and start with a
// UTF-8 BOM. TextDecoder drops it; JSON.parse on the raw text would throw.
export function parseJson(bytes) {
  return JSON.parse(new TextDecoder().decode(bytes));
}

function time(ms) {
  return Number.isFinite(ms) ? ms : null;
}

// Each file is validated on its own; one that is missing, torn or malformed
// leaves the last good value for that file in place.
export function readLimits(obj) {
  const at = time(Date.parse(obj?.fetchedAt));
  if (!Array.isArray(obj?.limits) || at === null) return null;
  return { limits: obj.limits, at };
}

export function readSchedule(obj) {
  const nextPoll = time(Date.parse(obj?.nextPoll));
  const interval = Number(obj?.interval);
  if (nextPoll === null || !(interval > 0)) return null;
  const refresh = Number(obj?.refresh);
  return { nextPoll, interval, refresh: refresh > 0 ? refresh : DEFAULT_REFRESH_S };
}

export function readCodex(obj) {
  const at = time(Date.parse(obj?.readAt));
  if (!Array.isArray(obj?.windows) || at === null) return null;
  return { plan: typeof obj.plan === "string" ? obj.plan : "", windows: obj.windows, at };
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
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export function hhmm(ms) {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function monthDayTime(ms) {
  const d = new Date(ms);
  return `${MONTHS[d.getMonth()]} ${d.getDate()} ${hhmm(ms)}`;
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

// Everything the card draws, from the cached files and a clock. Pure, so the
// rules can be checked without a host.
export function deriveView(state, now) {
  const view = { claude: null, codex: null, bars: [], idleSince: null, empty: false };

  if (state.limits) {
    const { limits, at } = state.limits;
    const age = now - at;
    // Panel rule (Update-Claude): only say "as of" once the figure has
    // outlived the live poll cycle, so a backoff doesn't flag fresh data.
    const interval = state.schedule?.interval ?? DEFAULT_REFRESH_S;
    const refresh = state.schedule?.refresh ?? DEFAULT_REFRESH_S;
    const staleNote = age > interval * 1.5 * 1000 ? "as of " + hhmm(at) : "";
    const rows = limits.filter(Boolean).map((limit, i) => {
      const reset = time(Date.parse(limit.resets_at));
      const notes = [];
      if (reset !== null) notes.push("resets in " + span(reset - now));
      if (i === 0 && staleNote) notes.push(staleNote);
      return { name: claudeName(limit), pct: clampPct(limit.percent), note: notes.join("  -  ") };
    });
    view.claude = { rows };
    if (rows.length) {
      view.bars.push({
        name: "Claude",
        pct: Math.max(...rows.map((r) => r.pct)),
        // Tray rule (Get-TrayState): hollow once older than 2 x nominal refresh.
        stale: age > 2 * refresh * 1000,
      });
    }
  }

  if (state.codex) {
    const { windows, at, plan } = state.codex;
    const rows = windows.filter(Boolean).map((w, i) => {
      const reset = time(Date.parse(w.resets_at));
      // Get-CodexWindows: past resets_at the window has rolled over, so the
      // logged figure describes a window that no longer exists. Judged on this
      // clock, so it holds even when the tray hasn't rewritten the file.
      const expired = reset !== null && reset <= now;
      const notes = [];
      if (reset !== null)
        notes.push(expired ? "reset " + span(now - reset) + " ago" : "resets in " + span(reset - now));
      if (i === 0) notes.push("as of " + monthDayTime(at));
      return {
        name: String(w.name ?? "window"),
        pct: expired ? 0 : clampPct(w.used_percent),
        note: notes.join("  -  "),
      };
    });
    view.codex = { rows, plan };
    if (rows.length)
      view.bars.push({ name: "Codex", pct: Math.max(...rows.map((r) => r.pct)), stale: false });
  }

  if (state.schedule && now - state.schedule.nextPoll > IDLE_GRACE_MS)
    view.idleSince = state.schedule.nextPoll;
  view.empty = !state.limits && !state.codex;
  return view;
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

export function isMissing(error) {
  return /: No such file$/.test(String(error?.message ?? error));
}

// One store per plugin revision, outside React: a sidebar card body is not a
// lifetime to hang polling on, and the icon needs the same data as the body.
function createStore(host) {
  let state = { limits: null, schedule: null, codex: null };
  let snapshot = { state, now: Date.now() };
  const listeners = new Set();
  const texts = {};
  let reading = false;

  const publish = () => {
    snapshot = { state, now: Date.now() };
    for (const listener of listeners) listener();
  };

  async function readOne(key, validate) {
    let text;
    try {
      text = new TextDecoder().decode(await host.readFile(FILES[key]));
    } catch (error) {
      // The tray swaps files in atomically, so "No such file" (the host's
      // NotFound text) means the file is really gone: draw nothing for it.
      // Any other failure is transient: keep the last good value.
      if (!isMissing(error) || state[key] === null) return false;
      delete texts[key];
      state = { ...state, [key]: null };
      return true;
    }
    if (text === texts[key]) return false;
    let value = null;
    try {
      value = validate(JSON.parse(text));
    } catch {
      value = null;
    }
    if (!value) return false; // torn or malformed: keep the last good value
    texts[key] = text;
    state = { ...state, [key]: value };
    return true;
  }

  async function read() {
    if (reading) return;
    reading = true;
    try {
      const changed = await Promise.all([
        readOne("limits", readLimits),
        readOne("schedule", readSchedule),
        readOne("codex", readCodex),
      ]);
      if (changed.some(Boolean)) publish();
    } finally {
      reading = false;
    }
  }

  function start() {
    const visible = () => document.visibilityState !== "hidden";
    const onVisibility = () => {
      if (visible()) {
        void read();
        publish(); // countdowns may be minutes behind after a hidden spell
      }
    };
    void read();
    const reader = setInterval(() => visible() && void read(), READ_MS);
    const ticker = setInterval(() => visible() && publish(), TICK_MS);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(reader);
      clearInterval(ticker);
      document.removeEventListener("visibilitychange", onVisibility);
      listeners.clear();
    };
  }

  return {
    start,
    snapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export function apply(ctx) {
  const sections = ctx.reflect.get("sidebarSections");
  // Preview API: without registerCard there is nowhere to draw, so do nothing.
  if (!sections?.registerCard || !ctx.host?.readFile) return;

  const React = ctx.react;
  const h = React.createElement;
  const store = createStore(ctx.host);
  ctx.effect(() => store.start());

  // Memoised on the snapshot, so every subscriber shares one derivation and
  // React sees a stable value between publishes.
  let lastSnapshot = null;
  let lastView = null;
  const currentView = () => {
    const snap = store.snapshot();
    if (snap !== lastSnapshot) {
      lastSnapshot = snap;
      lastView = deriveView(snap.state, snap.now);
    }
    return lastView;
  };
  const useView = () => React.useSyncExternalStore(store.subscribe, currentView);

  // The tray glyph: one bar per vendor, Claude on top, filled to that vendor's
  // worst limit. A stale bar keeps its colour and length and goes hollow, the
  // tray's encoding, because dimming would read as a milder severity.
  function Bars() {
    const view = useView();
    const W = 22;
    const T = 4;
    const GAP = 3;
    const bars = view.bars.length ? view.bars : [null];
    const H = bars.length * T + (bars.length - 1) * GAP;
    const label = view.bars.map((b) => `${b.name} ${Math.round(b.pct)}%`).join(", ") || "No usage data";
    return h(
      "svg",
      {
        width: W,
        height: H,
        viewBox: `0 0 ${W} ${H}`,
        role: "img",
        "aria-label": label,
        style: { flex: "none", display: "block", overflow: "visible", marginRight: 6 },
      },
      h("title", null, label),
      bars.flatMap((bar, i) => {
        const y = i * (T + GAP);
        const track = h("rect", {
          key: `t${i}`,
          x: 0,
          y,
          width: W,
          height: T,
          rx: 1,
          fill: "currentColor",
          opacity: 0.22,
        });
        const geo = bar && barFill(bar.pct, bar.stale, W);
        if (!geo) return [track];
        const color = pctColor(bar.pct);
        const fill = geo.outline
          ? h("rect", {
              key: `f${i}`,
              x: 0.5,
              y: y + 0.5,
              width: geo.width,
              height: T - 1,
              rx: 1,
              fill: "none",
              stroke: color,
              strokeWidth: 1,
            })
          : h("rect", { key: `f${i}`, x: 0, y, width: geo.width, height: T, rx: 1, fill: color });
        return [track, fill];
      }),
    );
  }

  const text = (size, color, extra) => ({
    fontSize: size,
    color: `var(${color})`,
    lineHeight: 1.35,
    ...extra,
  });

  function Row({ row }) {
    const color = pctColor(row.pct);
    return h(
      "div",
      { style: { display: "flex", flexDirection: "column", gap: 2, padding: "3px 0" } },
      h(
        "div",
        { style: { display: "flex", justifyContent: "space-between", gap: 8 } },
        h("span", { style: text(12, "--text-primary", { minWidth: 0 }) }, row.name),
        h(
          "span",
          { style: text(12, "--text-primary", { color, fontVariantNumeric: "tabular-nums", flex: "none" }) },
          `${Math.round(row.pct)}%`,
        ),
      ),
      h(
        "div",
        { style: { height: 4, borderRadius: 2, background: "var(--surface-inset)", overflow: "hidden" } },
        h("div", {
          style: { width: `${Math.min(100, row.pct)}%`, height: "100%", background: color },
        }),
      ),
      row.note && h("span", { style: text(11, "--text-tertiary") }, row.note),
    );
  }

  function Group({ title, plan, rows }) {
    return h(
      "div",
      { style: { display: "flex", flexDirection: "column" } },
      h(
        "div",
        {
          style: text(10, "--text-secondary", {
            display: "flex",
            justifyContent: "space-between",
            letterSpacing: "0.06em",
            textTransform: "uppercase",
            fontWeight: 600,
          }),
        },
        h("span", null, title),
        plan && h("span", { style: { textTransform: "none", fontWeight: 400 } }, plan),
      ),
      rows.length
        ? rows.map((row, i) => h(Row, { key: i, row }))
        : h("span", { style: text(11, "--text-tertiary") }, "no limits reported"),
    );
  }

  function Body() {
    const view = useView();
    if (view.empty)
      return h(
        "p",
        { style: text(12, "--text-secondary", { margin: 0 }) },
        "No usage data yet. Is the ai-usage-hud tray app running?",
      );
    return h(
      "div",
      { style: { display: "flex", flexDirection: "column", gap: "var(--space-2)" } },
      view.idleSince !== null &&
        h(
          "span",
          { role: "status", style: text(11, "--text-warning") },
          `Tray HUD not polling since ${hhmm(view.idleSince)}. Is it running?`,
        ),
      view.claude && h(Group, { title: "Claude", rows: view.claude.rows }),
      view.codex && h(Group, { title: "Codex", plan: view.codex.plan, rows: view.codex.rows }),
    );
  }

  const card = { id: "usage", title: "AI usage", icon: h(Bars), component: Body };
  // Percentages beside the title, so a collapsed card still says the numbers.
  if (sections.cardLifecycle === true) {
    card.state = {
      snapshot: () => ({ metadata: headerMetadata(currentView()) }),
      subscribe: store.subscribe,
    };
  }
  sections.registerCard(card);
}
