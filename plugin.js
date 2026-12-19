// src/plugin.js
var inject = ["react", "host"];
var DIR = "~/AppData/Local/ClaudeUsageHud/";
var FILES = {
	limits: DIR + "limits.json",
	schedule: DIR + "claude-schedule.json",
	codex: DIR + "codex.json"
};
var READ_MS = 2e4;
var TICK_MS = 6e4;
var DEFAULT_REFRESH_S = 180;
var IDLE_GRACE_MS = 12e4;
var OK = "rgb(122, 190, 240)";
var WARN = "rgb(224, 168, 68)";
var CRIT = "rgb(219, 88, 74)";
function pctColor(pct) {
	if (pct >= 90) return CRIT;
	if (pct >= 70) return WARN;
	return OK;
}
function parseJson(bytes) {
	return JSON.parse(new TextDecoder().decode(bytes));
}
function time(ms) {
	return Number.isFinite(ms) ? ms : null;
}
function readLimits(obj) {
	const at = time(Date.parse(obj?.fetchedAt));
	if (!Array.isArray(obj?.limits) || at === null) return null;
	return {
		limits: obj.limits,
		at
	};
}
function readSchedule(obj) {
	const nextPoll = time(Date.parse(obj?.nextPoll));
	const interval = Number(obj?.interval);
	if (nextPoll === null || !(interval > 0)) return null;
	const refresh = Number(obj?.refresh);
	return {
		nextPoll,
		interval,
		refresh: refresh > 0 ? refresh : DEFAULT_REFRESH_S
	};
}
function readCodex(obj) {
	const at = time(Date.parse(obj?.readAt));
	if (!Array.isArray(obj?.windows) || at === null) return null;
	return {
		plan: typeof obj.plan === "string" ? obj.plan : "",
		windows: obj.windows,
		at
	};
}
function span(ms) {
	if (!(ms > 0)) return "now";
	const minutes = Math.floor(ms / 6e4);
	const hours = Math.floor(minutes / 60);
	const days = Math.floor(hours / 24);
	if (days >= 1) return `${days}d ${hours % 24}h`;
	if (hours >= 1) return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
	return `${minutes}m`;
}
var pad = (n) => String(n).padStart(2, "0");
var MONTHS = [
	"Jan",
	"Feb",
	"Mar",
	"Apr",
	"May",
	"Jun",
	"Jul",
	"Aug",
	"Sep",
	"Oct",
	"Nov",
	"Dec"
];
function hhmm(ms) {
	const d = new Date(ms);
	return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function monthDayTime(ms) {
	const d = new Date(ms);
	return `${MONTHS[d.getMonth()]} ${d.getDate()} ${hhmm(ms)}`;
}
function claudeName(limit) {
	switch (limit?.kind) {
		case "session": return "Session (5h)";
		case "weekly_all": return "Week (all models)";
		case "weekly_scoped": return "Week - " + (limit.scope?.model?.display_name ?? "scoped");
		default: return String(limit?.kind ?? "limit");
	}
}
function clampPct(value) {
	const n = Number(value);
	return Number.isFinite(n) ? Math.max(0, n) : 0;
}
function deriveView(state, now) {
	const view = {
		claude: null,
		codex: null,
		bars: [],
		idleSince: null,
		empty: false
	};
	if (state.limits) {
		const { limits, at } = state.limits;
		const age = now - at;
		const interval = state.schedule?.interval ?? DEFAULT_REFRESH_S;
		const refresh = state.schedule?.refresh ?? DEFAULT_REFRESH_S;
		const staleNote = age > interval * 1.5 * 1e3 ? "as of " + hhmm(at) : "";
		const rows = limits.filter(Boolean).map((limit, i) => {
			const reset = time(Date.parse(limit.resets_at));
			const notes = [];
			if (reset !== null) notes.push("resets in " + span(reset - now));
			if (i === 0 && staleNote) notes.push(staleNote);
			return {
				name: claudeName(limit),
				pct: clampPct(limit.percent),
				note: notes.join("  -  ")
			};
		});
		view.claude = { rows };
		if (rows.length) view.bars.push({
			name: "Claude",
			pct: Math.max(...rows.map((r) => r.pct)),
			stale: age > 2 * refresh * 1e3
		});
	}
	if (state.codex) {
		const { windows, at, plan } = state.codex;
		const rows = windows.filter(Boolean).map((w, i) => {
			const reset = time(Date.parse(w.resets_at));
			const expired = reset !== null && reset <= now;
			const notes = [];
			if (reset !== null) notes.push(expired ? "reset " + span(now - reset) + " ago" : "resets in " + span(reset - now));
			if (i === 0) notes.push("as of " + monthDayTime(at));
			return {
				name: String(w.name ?? "window"),
				pct: expired ? 0 : clampPct(w.used_percent),
				note: notes.join("  -  ")
			};
		});
		view.codex = {
			rows,
			plan
		};
		if (rows.length) view.bars.push({
			name: "Codex",
			pct: Math.max(...rows.map((r) => r.pct)),
			stale: false
		});
	}
	if (state.schedule && now - state.schedule.nextPoll > IDLE_GRACE_MS) view.idleSince = state.schedule.nextPoll;
	view.empty = !state.limits && !state.codex;
	return view;
}
function barFill(pct, stale, width) {
	if (!(pct > 0)) return null;
	const len = Math.min(width, Math.max(stale ? 3 : 1, Math.ceil(width * Math.min(100, pct) / 100)));
	return stale ? {
		outline: true,
		width: len - 1
	} : {
		outline: false,
		width: len
	};
}
function headerMetadata(view) {
	return view.bars.map((b) => `${Math.round(b.pct)}%`).join(" · ");
}
function isMissing(error) {
	return /: No such file$/.test(String(error?.message ?? error));
}
function createStore(host) {
	let state = {
		limits: null,
		schedule: null,
		codex: null
	};
	let snapshot = {
		state,
		now: Date.now()
	};
	const listeners = /* @__PURE__ */ new Set();
	const texts = {};
	let reading = false;
	const publish = () => {
		snapshot = {
			state,
			now: Date.now()
		};
		for (const listener of listeners) listener();
	};
	async function readOne(key, validate) {
		let text;
		try {
			text = new TextDecoder().decode(await host.readFile(FILES[key]));
		} catch (error) {
			if (!isMissing(error) || state[key] === null) return false;
			delete texts[key];
			state = {
				...state,
				[key]: null
			};
			return true;
		}
		if (text === texts[key]) return false;
		let value = null;
		try {
			value = validate(JSON.parse(text));
		} catch {
			value = null;
		}
		if (!value) return false;
		texts[key] = text;
		state = {
			...state,
			[key]: value
		};
		return true;
	}
	async function read() {
		if (reading) return;
		reading = true;
		try {
			if ((await Promise.all([
				readOne("limits", readLimits),
				readOne("schedule", readSchedule),
				readOne("codex", readCodex)
			])).some(Boolean)) publish();
		} finally {
			reading = false;
		}
	}
	function start() {
		const visible = () => document.visibilityState !== "hidden";
		const onVisibility = () => {
			if (visible()) {
				read();
				publish();
			}
		};
		read();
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
		}
	};
}
function apply(ctx) {
	const sections = ctx.reflect.get("sidebarSections");
	if (!sections?.registerCard || !ctx.host?.readFile) return;
	const React = ctx.react;
	const h = React.createElement;
	const store = createStore(ctx.host);
	ctx.effect(() => store.start());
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
	function Bars() {
		const view = useView();
		const W = 22;
		const T = 4;
		const GAP = 3;
		const bars = view.bars.length ? view.bars : [null];
		const H = bars.length * T + (bars.length - 1) * GAP;
		const label = view.bars.map((b) => `${b.name} ${Math.round(b.pct)}%`).join(", ") || "No usage data";
		return h("svg", {
			width: W,
			height: H,
			viewBox: `0 0 ${W} ${H}`,
			role: "img",
			"aria-label": label,
			style: {
				flex: "none",
				display: "block",
				overflow: "visible",
				marginRight: 6
			}
		}, h("title", null, label), bars.flatMap((bar, i) => {
			const y = i * 7;
			const track = h("rect", {
				key: `t${i}`,
				x: 0,
				y,
				width: W,
				height: T,
				rx: 1,
				fill: "currentColor",
				opacity: .22
			});
			const geo = bar && barFill(bar.pct, bar.stale, W);
			if (!geo) return [track];
			const color = pctColor(bar.pct);
			return [track, geo.outline ? h("rect", {
				key: `f${i}`,
				x: .5,
				y: y + .5,
				width: geo.width,
				height: 3,
				rx: 1,
				fill: "none",
				stroke: color,
				strokeWidth: 1
			}) : h("rect", {
				key: `f${i}`,
				x: 0,
				y,
				width: geo.width,
				height: T,
				rx: 1,
				fill: color
			})];
		}));
	}
	const text = (size, color, extra) => ({
		fontSize: size,
		color: `var(${color})`,
		lineHeight: 1.35,
		...extra
	});
	function Row({ row }) {
		const color = pctColor(row.pct);
		return h("div", { style: {
			display: "flex",
			flexDirection: "column",
			gap: 2,
			padding: "3px 0"
		} }, h("div", { style: {
			display: "flex",
			justifyContent: "space-between",
			gap: 8
		} }, h("span", { style: text(12, "--text-primary", { minWidth: 0 }) }, row.name), h("span", { style: text(12, "--text-primary", {
			color,
			fontVariantNumeric: "tabular-nums",
			flex: "none"
		}) }, `${Math.round(row.pct)}%`)), h("div", { style: {
			height: 4,
			borderRadius: 2,
			background: "var(--surface-inset)",
			overflow: "hidden"
		} }, h("div", { style: {
			width: `${Math.min(100, row.pct)}%`,
			height: "100%",
			background: color
		} })), row.note && h("span", { style: text(11, "--text-tertiary") }, row.note));
	}
	function Group({ title, plan, rows }) {
		return h("div", { style: {
			display: "flex",
			flexDirection: "column"
		} }, h("div", { style: text(10, "--text-secondary", {
			display: "flex",
			justifyContent: "space-between",
			letterSpacing: "0.06em",
			textTransform: "uppercase",
			fontWeight: 600
		}) }, h("span", null, title), plan && h("span", { style: {
			textTransform: "none",
			fontWeight: 400
		} }, plan)), rows.length ? rows.map((row, i) => h(Row, {
			key: i,
			row
		})) : h("span", { style: text(11, "--text-tertiary") }, "no limits reported"));
	}
	function Body() {
		const view = useView();
		if (view.empty) return h("p", { style: text(12, "--text-secondary", { margin: 0 }) }, "No usage data yet. Is the ai-usage-hud tray app running?");
		return h("div", { style: {
			display: "flex",
			flexDirection: "column",
			gap: "var(--space-2)"
		} }, view.idleSince !== null && h("span", {
			role: "status",
			style: text(11, "--text-warning")
		}, `Tray HUD not polling since ${hhmm(view.idleSince)}. Is it running?`), view.claude && h(Group, {
			title: "Claude",
			rows: view.claude.rows
		}), view.codex && h(Group, {
			title: "Codex",
			plan: view.codex.plan,
			rows: view.codex.rows
		}));
	}
	const card = {
		id: "usage",
		title: "AI usage",
		icon: h(Bars),
		component: Body
	};
	if (sections.cardLifecycle === true) card.state = {
		snapshot: () => ({ metadata: headerMetadata(currentView()) }),
		subscribe: store.subscribe
	};
	sections.registerCard(card);
}
export { apply, barFill, deriveView, headerMetadata, hhmm, inject, isMissing, parseJson, pctColor, readCodex, readLimits, readSchedule, span };
