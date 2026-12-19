var CAP_S = 1800;
function nextSchedule(prev, outcome, now) {
	let interval = clampInterval(prev?.interval);
	if (outcome === "ok") interval = Math.max(180, interval - 180);
	else if (outcome === "rate") interval = Math.min(CAP_S, Math.max(360, interval * 2));
	return {
		interval,
		nextPoll: now + interval * 1e3
	};
}
function restoreSchedule(saved, now) {
	const interval = clampInterval(saved?.interval);
	const next = Number(saved?.nextPoll);
	if (!Number.isFinite(next)) return {
		interval,
		nextPoll: 0
	};
	return {
		interval,
		nextPoll: Math.min(next, now + CAP_S * 1e3)
	};
}
function clampInterval(value) {
	const n = Number(value);
	return Number.isFinite(n) ? Math.min(CAP_S, Math.max(180, n)) : 180;
}
// src/collector.js
var storageKey = (source) => `jhedlund.usage-hud.${source.key}.v1`;
var REQUEST_MS = 15e3;
function isMissing(error) {
	return /: No such file$/.test(String(error?.message ?? error));
}
function readRecord(storage, source, now) {
	let saved = null;
	try {
		saved = JSON.parse(storage.getItem(storageKey(source)) ?? "null");
	} catch {
		saved = null;
	}
	const schedule = restoreSchedule(saved, now);
	const at = Number(saved?.at);
	const good = Number.isFinite(at) && saved?.data && typeof saved.data === "object";
	const failure = [
		"rate",
		"auth",
		"error"
	].includes(saved?.failure) ? saved.failure : null;
	const data = good ? source.restore(saved.data) : null;
	return {
		...schedule,
		at: data ? at : null,
		data,
		failure
	};
}
function writeRecord(storage, source, record) {
	const { interval, nextPoll, at, data, failure } = record;
	try {
		storage.setItem(storageKey(source), JSON.stringify({
			interval,
			nextPoll,
			at,
			data,
			failure
		}));
	} catch {}
}
function outcomeOf(status) {
	if (status === 429) return "rate";
	if (status === 401 || status === 403) return "auth";
	return "error";
}
var decode = (bytes) => JSON.parse(new TextDecoder().decode(bytes));
async function findCredentials(host, source) {
	let unreadable = false;
	for (const path of source.paths) {
		let obj;
		try {
			obj = decode(await host.readFile(path));
		} catch (error) {
			if (!isMissing(error)) unreadable = true;
			continue;
		}
		const cred = source.credentials(obj);
		if (cred) return { cred };
		unreadable = true;
	}
	return unreadable ? { error: true } : { absent: true };
}
var defaultLocks = () => globalThis.navigator?.locks ?? null;
function createCollector({ host, storage, source, clock = Date.now, locks = defaultLocks() }) {
	let record = {
		...readRecord(storage, source, clock()),
		absent: false
	};
	let busy = false;
	const lockName = `jhedlund.usage-hud.poll.${source.key}`;
	function adopt(now) {
		const saved = readRecord(storage, source, now);
		const newerReading = (saved.at ?? 0) > (record.at ?? 0);
		if (saved.nextPoll > record.nextPoll || newerReading) {
			record = {
				...saved,
				absent: newerReading ? false : record.absent
			};
			return true;
		}
		return false;
	}
	async function poll() {
		if (busy) return false;
		busy = true;
		try {
			if (!locks) return await pollLocked();
			return await locks.request(lockName, { ifAvailable: true }, (lock) => lock ? pollLocked() : adopt(clock()));
		} finally {
			busy = false;
		}
	}
	async function pollLocked() {
		let now = clock();
		const adopted = adopt(now);
		if (now < record.nextPoll) return adopted;
		const found = await findCredentials(host, source);
		if (found.absent) {
			const changed = !record.absent;
			record = {
				...record,
				absent: true,
				nextPoll: now + 18e4
			};
			return changed || adopted;
		}
		if (found.error) {
			const changed = record.absent || record.failure !== "error";
			record = {
				...record,
				absent: false,
				failure: "error",
				nextPoll: now + 18e4
			};
			return changed || adopted;
		}
		now = clock();
		if (adopt(now) && now < record.nextPoll) return true;
		record = {
			...record,
			absent: false,
			nextPoll: now + record.interval * 1e3
		};
		writeRecord(storage, source, record);
		const { url, headers } = source.request(found.cred);
		let outcome = "error";
		let data = null;
		try {
			const response = await host.request({
				url,
				headers,
				timeoutMs: REQUEST_MS
			});
			if (response.status === 200) {
				data = source.parse(JSON.parse(response.body));
				outcome = data ? "ok" : "error";
			} else outcome = outcomeOf(response.status);
		} catch {
			outcome = "error";
		}
		const done = clock();
		record = {
			...record,
			...nextSchedule(record, outcome, done),
			...outcome === "ok" ? {
				at: done,
				data,
				failure: null
			} : { failure: outcome }
		};
		writeRecord(storage, source, record);
		return true;
	}
	return {
		poll,
		record: () => record,
		refresh: () => adopt(clock())
	};
}
// src/sources/claude.js
var claude = {
	key: "claude",
	app: "Claude Code",
	paths: ["~/.claude/.credentials.json"],
	credentials(obj) {
		const token = (obj?.claudeAiOauth)?.accessToken;
		if (typeof token !== "string" || !token) return null;
		return { token };
	},
	request(cred) {
		return {
			url: "https://api.anthropic.com/api/oauth/usage",
			headers: {
				Authorization: "Bearer " + cred.token,
				"anthropic-beta": "oauth-2025-04-20",
				"anthropic-version": "2023-06-01"
			}
		};
	},
	parse(body) {
		if (!Array.isArray(body?.limits)) return null;
		return { limits: limitsOf(body.limits) };
	},
	restore(data) {
		return Array.isArray(data?.limits) ? { limits: limitsOf(data.limits) } : null;
	}
};
function limitsOf(list) {
	return list.filter((l) => l && typeof l === "object").map((l) => ({
		kind: l.kind,
		percent: l.percent,
		resets_at: l.resets_at,
		...l.scope?.model?.display_name ? { scope: { model: { display_name: l.scope.model.display_name } } } : {}
	}));
}
// src/sources/codex.js
var codex = {
	key: "codex",
	app: "Codex",
	paths: [
		"~/AppData/Local/Buzz/codex-home/auth.json",
		"~/.local/share/Buzz/codex-home/auth.json",
		"~/.codex/auth.json"
	],
	credentials(obj) {
		const token = obj?.tokens?.access_token;
		const account = obj?.tokens?.account_id;
		if (typeof token !== "string" || !token || typeof account !== "string" || !account) return null;
		return {
			token,
			account
		};
	},
	request(cred) {
		return {
			url: "https://chatgpt.com/backend-api/wham/usage",
			headers: {
				Authorization: "Bearer " + cred.token,
				"chatgpt-account-id": cred.account
			}
		};
	},
	parse(body) {
		if (!body || typeof body !== "object" || !Object.hasOwn(body, "rate_limit")) return null;
		const rate = body.rate_limit;
		if (rate !== null && typeof rate !== "object") return null;
		const windows = [rate?.primary_window, rate?.secondary_window].filter((w) => w && typeof w === "object").map(codexWindow);
		return {
			plan: typeof body.plan_type === "string" ? body.plan_type : "",
			windows
		};
	},
	restore(data) {
		if (!Array.isArray(data?.windows)) return null;
		return {
			plan: typeof data.plan === "string" ? data.plan : "",
			windows: data.windows.filter((w) => w && typeof w === "object").map((w) => ({
				name: w.name,
				used_percent: w.used_percent,
				resets_at: w.resets_at
			}))
		};
	}
};
function codexWindowName(seconds) {
	const minutes = Math.round(Number(seconds) / 60);
	if (!(minutes > 0)) return "window";
	if (minutes >= 10080) return "Week";
	if (minutes >= 60) return `${Math.round(minutes / 60)}h window`;
	return `${minutes}m window`;
}
function codexWindow(w) {
	const reset = Number(w.reset_at);
	return {
		name: codexWindowName(w.limit_window_seconds),
		used_percent: w.used_percent,
		resets_at: Number.isFinite(reset) && reset > 0 ? (/* @__PURE__ */ new Date(reset * 1e3)).toISOString() : null
	};
}
// src/store.js
var CHECK_MS = 2e4;
var TICK_MS = 6e4;
function createStore(host, storage) {
	const collectors = [claude, codex].map((source) => ({
		key: source.key,
		storageKey: storageKey(source),
		collector: createCollector({
			host,
			storage,
			source
		})
	}));
	const current = () => Object.fromEntries(collectors.map((c) => [c.key, c.collector.record()]));
	let snapshot = {
		state: current(),
		now: Date.now()
	};
	const listeners = /* @__PURE__ */ new Set();
	const publish = () => {
		snapshot = {
			state: current(),
			now: Date.now()
		};
		for (const listener of listeners) listener();
	};
	async function check() {
		if ((await Promise.all(collectors.map((c) => c.collector.poll().catch(() => false)))).some(Boolean)) publish();
	}
	function start() {
		const visible = () => document.visibilityState !== "hidden";
		const onVisibility = () => visible() && publish();
		const onStorage = (event) => {
			const c = collectors.find((c) => c.storageKey === event.key);
			if (c && c.collector.refresh()) publish();
		};
		check();
		const checker = setInterval(() => void check(), CHECK_MS);
		const ticker = setInterval(() => visible() && publish(), TICK_MS);
		document.addEventListener("visibilitychange", onVisibility);
		window.addEventListener("storage", onStorage);
		return () => {
			clearInterval(checker);
			clearInterval(ticker);
			document.removeEventListener("visibilitychange", onVisibility);
			window.removeEventListener("storage", onStorage);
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
// src/view.js
var OK = "rgb(122, 190, 240)";
var WARN = "rgb(224, 168, 68)";
var CRIT = "rgb(219, 88, 74)";
function pctColor(pct) {
	if (pct >= 90) return CRIT;
	if (pct >= 70) return WARN;
	return OK;
}
function time(ms) {
	return Number.isFinite(ms) ? ms : null;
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
function hhmm(ms) {
	const d = new Date(ms);
	return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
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
function failureNote(record, app, now) {
	const retry = "retry in " + span(record.nextPoll - now);
	switch (record.failure) {
		case "rate": return "rate limited - " + retry;
		case "auth": return `sign-in expired - open ${app}`;
		case "error": return "couldn't check - " + retry;
		default: return "";
	}
}
function group(record, app, now, rowsOf) {
	if (!record || record.absent) return null;
	const failure = failureNote(record, app, now);
	if (!record.data) return {
		plan: "",
		rows: [],
		message: failure || "checking…",
		bar: null
	};
	const age = now - record.at;
	const stale = age > record.interval * 1.5 * 1e3;
	const rows = rowsOf(record.data, now).map((row, i) => {
		const notes = [];
		if (row.reset !== null) notes.push(row.expired ? "reset " + span(now - row.reset) + " ago" : "resets in " + span(row.reset - now));
		if (i === 0 && failure) notes.push(failure);
		if (i === 0 && (stale || failure)) notes.push("as of " + hhmm(record.at));
		return {
			name: row.name,
			pct: row.pct,
			note: notes.join("  -  ")
		};
	});
	return {
		plan: typeof record.data.plan === "string" ? record.data.plan : "",
		rows,
		message: rows.length ? "" : failure || "no limits reported",
		bar: rows.length ? {
			pct: Math.max(...rows.map((r) => r.pct)),
			stale: age > 36e4
		} : null
	};
}
function claudeRows(data) {
	return (Array.isArray(data.limits) ? data.limits : []).filter(Boolean).map((limit) => ({
		name: claudeName(limit),
		pct: clampPct(limit.percent),
		reset: time(Date.parse(limit.resets_at)),
		expired: false
	}));
}
function codexRows(data, now) {
	return (Array.isArray(data.windows) ? data.windows : []).filter(Boolean).map((w) => {
		const reset = time(Date.parse(w.resets_at));
		const expired = reset !== null && reset <= now;
		return {
			name: String(w.name ?? "window"),
			pct: expired ? 0 : clampPct(w.used_percent),
			reset,
			expired
		};
	});
}
function deriveView(state, now) {
	const claude = group(state.claude, "Claude Code", now, claudeRows);
	const codex = group(state.codex, "Codex", now, codexRows);
	const bars = [];
	if (claude?.bar) bars.push({
		name: "Claude",
		...claude.bar
	});
	if (codex?.bar) bars.push({
		name: "Codex",
		...codex.bar
	});
	return {
		claude,
		codex,
		bars,
		empty: !claude && !codex
	};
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
// src/ui.js
function createComponents(React, useView) {
	const h = React.createElement;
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
	function Group({ title, plan, rows, message }) {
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
		} }, plan)), rows.map((row, i) => h(Row, {
			key: i,
			row
		})), message && h("span", { style: text(11, "--text-tertiary") }, message));
	}
	function Body() {
		const view = useView();
		if (view.empty) return h("p", { style: text(12, "--text-secondary", { margin: 0 }) }, "No Claude Code or Codex sign-in found on this device.");
		return h("div", { style: {
			display: "flex",
			flexDirection: "column",
			gap: "var(--space-2)"
		} }, view.claude && h(Group, {
			title: "Claude",
			plan: view.claude.plan,
			rows: view.claude.rows,
			message: view.claude.message
		}), view.codex && h(Group, {
			title: "Codex",
			plan: view.codex.plan,
			rows: view.codex.rows,
			message: view.codex.message
		}));
	}
	return {
		Bars,
		Body
	};
}
// src/index.js
var inject = ["react", "host"];
function apply(ctx) {
	const sections = ctx.reflect.get("sidebarSections");
	if (!sections?.registerCard || !ctx.host?.readFile || !ctx.host?.request) return;
	const React = ctx.react;
	const store = createStore(ctx.host, window.localStorage);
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
	const { Bars, Body } = createComponents(React, useView);
	const card = {
		id: "usage",
		title: "AI usage",
		icon: React.createElement(Bars),
		component: Body
	};
	if (sections.cardLifecycle === true) card.state = {
		snapshot: () => ({ metadata: headerMetadata(currentView()) }),
		subscribe: store.subscribe
	};
	sections.registerCard(card);
}
export { apply, inject };
