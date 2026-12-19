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
var defaultLocks$1 = () => globalThis.navigator?.locks ?? null;
function createCollector({ host, storage, source, clock = Date.now, locks = defaultLocks$1() }) {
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
// src/prefs.js
var PREFS_KEY = "jhedlund.usage-hud.prefs.v1";
var MAX_NAME = 60;
function cleanName(name) {
	return String(name ?? "").replace(/[\p{Cc}\u2028\u2029]/gu, " ").replace(/\s+/g, " ").trim().slice(0, MAX_NAME);
}
function defaultName(id, platform) {
	return `${/win/i.test(platform) ? "Windows" : /mac/i.test(platform) ? "Mac" : /linux/i.test(platform) ? "Linux" : "Device"} ${id.slice(0, 4)}`;
}
/** First run: collect here when a sign-in file exists, else show another device. */
function initialPrefs(probe, id, platform = "") {
	return {
		source: probe.claude || probe.codex ? "builtin" : "remote",
		share: false,
		shareScope: null,
		pendingWithdrawals: [],
		deviceId: id,
		deviceName: defaultName(id, platform),
		remoteDevice: null
	};
}
/** Saved prefs, or null when there are none or they can't be used. */
function parsePrefs(text) {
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
		pendingWithdrawals: Array.isArray(v.pendingWithdrawals) ? v.pendingWithdrawals.filter((w) => typeof w?.scope === "string" && typeof w?.deviceId === "string") : [],
		deviceId: v.deviceId,
		deviceName: cleanName(v.deviceName) || defaultName(v.deviceId, ""),
		remoteDevice: typeof v.remoteDevice === "string" && v.remoteDevice ? v.remoteDevice : null
	};
}
function loadPrefs(storage) {
	try {
		return parsePrefs(storage.getItem(PREFS_KEY));
	} catch {
		return null;
	}
}
/** Whether the write landed; a full or unavailable storage throws. */
function savePrefs(storage, prefs) {
	try {
		storage.setItem(PREFS_KEY, JSON.stringify(prefs));
		return true;
	} catch {
		return false;
	}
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
// src/share.js
var STORE_LABEL = "jhedlund.usage-hud";
var STORE_NAME = "AI usage";
var SNAPSHOT_TYPE = "jhedlund.usage-snapshot";
var SNAPSHOT_TITLE = "AI usage snapshot";
var ARTIFACT_KIND = 45010;
var WRITE_ATTEMPTS = 3;
/** A snapshot older than this is shown as not live. */
var LIVE_MS = 18e5;
var encoder = new TextEncoder();
var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** RFC 4122 UUIDv5 of `name` in `namespace`. */
async function uuidv5(namespace, name) {
	if (!UUID.test(namespace)) throw new Error("Invalid UUID namespace");
	const ns = Uint8Array.from(namespace.replace(/-/g, "").match(/../g), (h) => parseInt(h, 16));
	const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", new Uint8Array([...ns, ...encoder.encode(name)])));
	hash[6] = hash[6] & 15 | 80;
	hash[8] = hash[8] & 63 | 128;
	const hex = [...hash.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
var tag = (event, name) => event.tags.find((t) => t[0] === name)?.[1];
var snapshotId = (channel, deviceId) => uuidv5(channel, `${SNAPSHOT_TYPE}:${deviceId}`);
var finite = (n) => typeof n === "number" && Number.isFinite(n);
/**
* The snapshot to publish, from the collectors' records and what the view
* says about staleness. A vendor without a reading is null.
*/
function buildSnapshot(device, records, view, now) {
	const stale = (name) => Boolean(view.bars.find((b) => b.name === name)?.stale);
	const c = records.claude;
	const x = records.codex;
	return {
		version: 1,
		device: {
			id: device.id,
			name: device.name
		},
		publishedAt: now,
		claude: c?.data && !c.absent ? {
			limits: claude.restore(c.data).limits,
			fetchedAt: c.at,
			stale: stale("Claude")
		} : null,
		codex: x?.data && !x.absent ? {
			...codex.restore(x.data),
			readAt: x.at,
			stale: stale("Codex")
		} : null
	};
}
/** A snapshot's content, validated. Unknown versions and bad JSON are unreadable. */
function parseSnapshot(content) {
	let value;
	try {
		value = JSON.parse(content);
	} catch {
		return {
			status: "unreadable",
			reason: "not JSON"
		};
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) return {
		status: "unreadable",
		reason: "not a record"
	};
	if (value.version !== 1) return {
		status: "unreadable",
		reason: `version ${String(value.version)}`
	};
	const device = value.device;
	if (!device || typeof device.id !== "string" || !finite(value.publishedAt)) return {
		status: "unreadable",
		reason: "no device or time"
	};
	const vendor = (raw, restore, at) => {
		if (!raw || typeof raw !== "object" || !finite(raw[at])) return null;
		const data = restore(raw);
		return data ? {
			data,
			at: raw[at],
			stale: raw.stale === true
		} : null;
	};
	return {
		status: "ok",
		snapshot: {
			device: {
				id: device.id,
				name: typeof device.name === "string" ? device.name : ""
			},
			publishedAt: value.publishedAt,
			claude: vendor(value.claude, claude.restore, "fetchedAt"),
			codex: vendor(value.codex, codex.restore, "readAt")
		}
	};
}
/** What a remote viewer sees: whole percentages, reset times and staleness. */
function snapshotKey(snapshot) {
	const pct = (n) => finite(Number(n)) ? Math.round(Number(n)) : null;
	return JSON.stringify([
		snapshot.claude && [snapshot.claude.stale, snapshot.claude.limits.map((l) => [
			l.kind,
			pct(l.percent),
			l.resets_at
		])],
		snapshot.codex && [
			snapshot.codex.stale,
			snapshot.codex.plan,
			snapshot.codex.windows.map((w) => [
				w.name,
				pct(w.used_percent),
				w.resets_at
			])
		],
		snapshot.device.name
	]);
}
/**
* Whether to publish `next`, given the last publish `{ key, at }`: when what
* a viewer sees changed, at most once per MIN_PUBLISH_MS, and otherwise a
* heartbeat every HEARTBEAT_MS so a viewer can tell the device is still live.
*/
function shouldPublish(last, next, now) {
	if (!last || !finite(last.at)) return true;
	const since = now - last.at;
	if (since >= 9e5) return true;
	return since >= 18e4 && last.key !== snapshotKey(next);
}
/**
* A community's name for display, from a share scope key: "<partition>|<viewer>",
* where Buzz's partition is "<relay origin>:<viewer>" (relay/partition.ts).
* Origins may contain ":" (a port); the viewer suffix is stripped, not split.
*/
function communityLabel(key) {
	const text = String(key ?? "");
	const bar = text.lastIndexOf("|");
	const partition = bar < 0 ? text : text.slice(0, bar);
	const viewer = bar < 0 ? "" : text.slice(bar + 1);
	const origin = viewer && partition.endsWith(`:${viewer}`) ? partition.slice(0, -(viewer.length + 1)) : partition;
	try {
		return new URL(origin).host || origin;
	} catch {
		return origin || "another community";
	}
}
var isConflict = (message) => /^conflict:|artifact head changed|artifact identity is taken/.test(message);
var reason = (error) => error?.reason?.toString() ?? (error instanceof Error ? error.message : String(error));
/** The newest revision per `d` among `events`, which are snapshot revisions. */
function heads(events) {
	const out = /* @__PURE__ */ new Map();
	for (const e of events) {
		if (tag(e, "type") !== "jhedlund.usage-snapshot") continue;
		const d = tag(e, "d");
		if (!d) continue;
		const seen = out.get(d);
		if (!seen || e.created_at > seen.created_at) out.set(d, e);
	}
	return [...out.values()];
}
/** Reads and writes snapshots for one relay session. */
function shareStore(session, viewer) {
	let channel;
	async function find(signal) {
		const lookup = session.channels?.findLabeled;
		if (!lookup) throw new Error("This community can't store shared usage.");
		return (await lookup({
			creator: viewer,
			label: STORE_LABEL
		}, {
			consistency: "strong",
			signal
		})).find((c) => c.channelType === "system" && c.creator === viewer && !c.archived && c.labels?.includes("jhedlund.usage-hud"))?.id;
	}
	async function headOf(d, signal) {
		const events = await session.snapshotRead([{
			kinds: [ARTIFACT_KIND],
			"#h": [channel],
			"#d": [d],
			limit: 1,
			consistency: "strong"
		}], { signal });
		return events.length === 1 && tag(events[0], "d") === d ? events[0] : void 0;
	}
	async function write(deviceId, content, signal) {
		const writer = session.configArtifactWriter;
		if (!writer || !session.snapshotRead) throw new Error("This community can't store shared usage.");
		const remove = content === null;
		channel ??= await find(signal);
		if (!channel) {
			if (remove) return;
			await session.channelCreation.create({
				name: STORE_NAME,
				visibility: "private",
				labels: [STORE_LABEL],
				system: true
			});
			channel = await find(signal);
			if (!channel) throw new Error("The new shared-usage channel isn't readable yet.");
		}
		const d = await snapshotId(channel, deviceId);
		for (let attempt = 1;; attempt++) {
			const head = await headOf(d, signal);
			const deleted = head && tag(head, "op") === "delete";
			if (remove && (!head || deleted)) return;
			const op = remove ? "delete" : !head ? "create" : deleted ? "restore" : "update";
			const signed = await writer.sign({
				kind: ARTIFACT_KIND,
				created_at: Math.floor(Date.now() / 1e3),
				content: remove ? "" : content,
				tags: [
					["ar", "1"],
					["d", d],
					["h", channel],
					["type", SNAPSHOT_TYPE],
					["op", op],
					...head ? [["prev", head.id]] : [],
					...remove ? [] : [["title", SNAPSHOT_TITLE]]
				]
			}, signal);
			try {
				await writer.publish(signed, signal);
				return;
			} catch (error) {
				const message = reason(error);
				if (/^duplicate:/.test(message)) return;
				if (!isConflict(message) || attempt >= WRITE_ATTEMPTS) throw new Error(message);
			}
		}
	}
	/** Every live snapshot in the channel, newest first; none before the first
	* publish. For choosing a device, not for polling: it reads up to 500
	* revisions, which covers about a day of every sharing device. */
	async function list(signal) {
		if (!session.snapshotRead) throw new Error("This community can't read shared usage.");
		channel ??= await find(signal);
		if (!channel) return [];
		return heads(await session.snapshotRead([{
			kinds: [ARTIFACT_KIND],
			"#h": [channel],
			limit: 500,
			consistency: "strong"
		}], { signal })).filter((e) => tag(e, "op") !== "delete").map((e) => parseSnapshot(e.content)).filter((p) => p.status === "ok").map((p) => p.snapshot).sort((a, b) => b.publishedAt - a.publishedAt);
	}
	/** One device's snapshot: null when it isn't shared here, or was turned off. */
	async function read(deviceId, signal) {
		if (!session.snapshotRead) throw new Error("This community can't read shared usage.");
		channel ??= await find(signal);
		if (!channel) return null;
		const head = await headOf(await snapshotId(channel, deviceId), signal);
		if (!head || tag(head, "op") === "delete") return null;
		const parsed = parseSnapshot(head.content);
		return parsed.status === "ok" ? parsed.snapshot : null;
	}
	return {
		read,
		publish: (snapshot, signal) => write(snapshot.device.id, JSON.stringify(snapshot), signal),
		remove: (deviceId, signal) => write(deviceId, null, signal),
		list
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
	const remote = record.remote === true;
	const failure = remote ? "" : failureNote(record, app, now);
	if (!record.data) return {
		plan: "",
		rows: [],
		message: failure || "checking…",
		bar: null
	};
	const age = now - record.at;
	const stale = !remote && age > record.interval * 1.5 * 1e3;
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
			stale: remote ? record.stale : age > 36e4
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
function remoteRecords(snapshot, live) {
	const record = (vendor) => vendor ? {
		remote: true,
		absent: false,
		data: vendor.data,
		at: vendor.at,
		stale: vendor.stale || !live,
		failure: null
	} : {
		remote: true,
		absent: true
	};
	return {
		claude: record(snapshot.claude),
		codex: record(snapshot.codex)
	};
}
function deriveView(state, now) {
	let records = state;
	let remote = null;
	if (state.remote) {
		const { status, snapshot } = state.remote;
		if (status === "ok" && snapshot) {
			const live = now - snapshot.publishedAt < LIVE_MS;
			remote = {
				status,
				name: snapshot.device.name,
				publishedAt: snapshot.publishedAt,
				live
			};
			records = remoteRecords(snapshot, live);
		} else {
			remote = { status };
			records = {};
		}
	}
	const claude = group(records.claude, "Claude Code", now, claudeRows);
	const codex = group(records.codex, "Codex", now, codexRows);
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
		remote,
		empty: !claude && !codex
	};
}
function remoteNote(remote, now) {
	if (!remote) return "";
	switch (remote.status) {
		case "ok": return `from ${remote.name} - ${remote.live ? "as of" : "not live since"} ${hhmm(remote.publishedAt)}` + (remote.live ? "" : ` (${span(now - remote.publishedAt)} ago)`);
		case "loading": return "Looking for a shared device…";
		case "none": return "No shared device in this community. Turn on sharing in Settings on a device that runs Claude Code or Codex, with this community selected.";
		default: return "Couldn't read shared usage. Retrying.";
	}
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
// src/store.js
var CHECK_MS = 2e4;
var TICK_MS = 6e4;
var REMOTE_MS = 6e4;
var RELIST_MS = 9e5;
var RETRY_MS = 6e4;
var CACHE_KEY = "jhedlund.usage-hud.published.v1";
var WRITE_MS = 2e4;
var defaultLocks = () => globalThis.navigator?.locks ?? null;
function readCache(storage, scope) {
	try {
		const v = JSON.parse(storage.getItem(CACHE_KEY) ?? "null");
		return v && v.scope === scope && typeof v.at === "number" ? v : null;
	} catch {
		return null;
	}
}
var clearCache = (storage) => {
	try {
		storage.removeItem(CACHE_KEY);
	} catch {}
};
/** Pinning sharing to `scope`: a pin and a pending withdrawal never name the same scope. */
function pinTo(prefs, scope) {
	const pending = prefs.pendingWithdrawals.filter((w) => w.scope !== scope);
	if (prefs.shareScope && prefs.shareScope !== scope) pending.push({
		scope: prefs.shareScope,
		deviceId: prefs.deviceId
	});
	return {
		...prefs,
		share: true,
		shareScope: scope,
		pendingWithdrawals: pending
	};
}
/** Stopping sharing: the pinned scope's snapshot is owed a withdrawal. */
function unpin(prefs) {
	const pending = prefs.pendingWithdrawals.filter((w) => w.scope !== prefs.shareScope);
	if (prefs.shareScope) pending.push({
		scope: prefs.shareScope,
		deviceId: prefs.deviceId
	});
	return {
		...prefs,
		share: false,
		shareScope: null,
		pendingWithdrawals: pending
	};
}
function createStore({ host, storage, relay, clock = Date.now, locks = defaultLocks(), newId = () => crypto.randomUUID(), platform = globalThis.navigator?.userAgentData?.platform ?? globalThis.navigator?.platform ?? "" }) {
	const sources = [claude, codex];
	const collectors = sources.map((source) => ({
		key: source.key,
		storageKey: storageKey(source),
		collector: createCollector({
			host,
			storage,
			source,
			clock,
			locks
		})
	}));
	let prefs = loadPrefs(storage);
	let unsaved = false;
	let remote = {
		status: "loading",
		snapshot: null
	};
	let picked = null;
	const failedAt = {};
	let stores = /* @__PURE__ */ new WeakMap();
	const records = () => Object.fromEntries(collectors.map((c) => [c.key, c.collector.record()]));
	const state = () => prefs?.source === "remote" ? { remote } : records();
	const currentScope = () => share()?.key ?? null;
	let snapshot = {
		state: state(),
		now: clock(),
		prefs,
		scope: null,
		unsaved
	};
	const listeners = /* @__PURE__ */ new Set();
	const publish = () => {
		snapshot = {
			state: state(),
			now: clock(),
			prefs,
			scope: currentScope(),
			unsaved
		};
		for (const listener of listeners) listener();
	};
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
		return {
			store,
			key: `${snap.scope ?? ""}|${viewer}`
		};
	}
	async function ensurePrefs() {
		if (prefs) return;
		const found = await Promise.all(sources.map((s) => findCredentials(host, s)));
		const probe = Object.fromEntries(sources.map((s, i) => [s.key, !found[i].absent]));
		setSaved(loadPrefs(storage) ?? initialPrefs(probe, newId(), platform));
		publish();
	}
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
		if (!prefs) return;
		let stored = loadPrefs(storage);
		if (!unsaved && stored) prefs = stored;
		if (!unsaved && stored?.source === "builtin" && stored.share && !stored.shareScope) {
			setSaved(pinTo(stored, scope));
			stored = unsaved ? null : prefs;
		}
		const sharesHere = (p) => !!p && p.source === "builtin" && p.share && p.shareScope === scope;
		const publishing = sharesHere(stored) && sharesHere(prefs) && stored.deviceId === prefs.deviceId;
		const signal = AbortSignal.timeout(WRITE_MS);
		const owed = [...prefs.pendingWithdrawals, ...stored?.pendingWithdrawals ?? []].find((w) => w.scope === scope);
		if (owed && !publishing) {
			try {
				await target.store.remove(owed.deviceId, signal);
				const base = unsaved ? prefs : loadPrefs(storage) ?? prefs;
				setSaved({
					...base,
					pendingWithdrawals: base.pendingWithdrawals.filter((w) => w.scope !== scope)
				});
				if (readCache(storage, scope)) clearCache(storage);
			} catch {
				failedAt[scope] = now;
			}
			return;
		}
		if (!publishing) return;
		const next = buildSnapshot({
			id: stored.deviceId,
			name: stored.deviceName
		}, records(), deriveView(records(), now), now);
		if (!shouldPublish(readCache(storage, scope), next, now)) return;
		try {
			await target.store.publish(next, signal);
			storage.setItem(CACHE_KEY, JSON.stringify({
				scope,
				at: now,
				key: snapshotKey(next)
			}));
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
	let readSeq = 0;
	function resetRemote() {
		readSeq++;
		picked = null;
		remote = {
			status: "loading",
			snapshot: null
		};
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
			if (pinned) found = await target.store.read(pinned, signal);
			else {
				if (picked && (force || now - picked.at < RELIST_MS)) found = await target.store.read(picked.id, signal);
				if (!found) {
					found = (await target.store.list(signal)).filter((d) => d.device.id !== prefs.deviceId)[0] ?? null;
					nextPicked = found ? {
						id: found.device.id,
						at: now
					} : null;
				}
			}
			next = found ? {
				status: "ok",
				snapshot: found
			} : {
				status: "none",
				snapshot: null
			};
		} catch {
			next = {
				status: remote.snapshot ? "ok" : "error",
				snapshot: remote.snapshot
			};
		}
		if (mine !== readSeq) return;
		picked = nextPicked;
		remote = next;
		publish();
	}
	async function check() {
		await ensurePrefs();
		if (prefs.source === "builtin") {
			if ((await Promise.all(collectors.map((c) => c.collector.poll().catch(() => false)))).some(Boolean)) publish();
		}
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
		let next = {
			...before,
			...rest
		};
		const scope = currentScope();
		if (shareOn === true || shareHere === true) {
			if (!scope) throw new Error("Connect to a community to share from it.");
			next = pinTo(next, scope);
			clearCache(storage);
		} else if (shareOn === false || next.source === "remote" && before.share) next = unpin(next);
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
		return target.store.list(AbortSignal.timeout(2e4));
	}
	function start() {
		const visible = () => document.visibilityState !== "hidden";
		const onVisibility = () => {
			if (!visible()) return;
			publish();
			readRemote();
		};
		const onStorage = (event) => {
			if (event.key === "jhedlund.usage-hud.prefs.v1") {
				if (!unsaved) prefs = loadPrefs(storage) ?? prefs;
				publish();
				return;
			}
			const c = collectors.find((c) => c.storageKey === event.key);
			if (c && c.collector.refresh()) publish();
		};
		let relayKey = "";
		const offRelay = relay?.subscribe?.(() => {
			const snap = relay.snapshot();
			const key = `${snap.status}|${snap.scope ?? ""}|${snap.generation ?? ""}`;
			if (key === relayKey) return;
			relayKey = key;
			if (prefs?.source === "remote") resetRemote();
			readRemote(true);
			sync();
		}) ?? (() => {});
		check().then(() => readRemote());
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
			stores = /* @__PURE__ */ new WeakMap();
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
		}
	};
}
// src/ui.js
function createComponents(React, useView, store) {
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
		const now = store.snapshot().now;
		const from = view.remote && remoteNote(view.remote, now);
		const warn = view.remote && (view.remote.status !== "ok" || !view.remote.live);
		const fromLine = from && h("span", {
			role: "status",
			style: text(11, warn ? "--text-warning" : "--text-tertiary")
		}, from);
		if (view.empty) return h("div", { style: {
			display: "flex",
			flexDirection: "column",
			gap: "var(--space-2)"
		} }, fromLine || h("p", { style: text(12, "--text-secondary", { margin: 0 }) }, "No Claude Code or Codex sign-in found on this device. To show another device's usage, choose it in Settings → AI usage."));
		return h("div", { style: {
			display: "flex",
			flexDirection: "column",
			gap: "var(--space-2)"
		} }, fromLine, view.claude && h(Group, {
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
	const field = {
		display: "flex",
		flexDirection: "column",
		gap: 6
	};
	const note = (children) => h("p", { style: text(12, "--text-tertiary", { margin: 0 }) }, children);
	const label = (children) => h("span", { style: text(13, "--text-primary", { fontWeight: 600 }) }, children);
	function Choice({ checked, onChange, children, type = "radio", name }) {
		return h("label", { style: {
			display: "flex",
			alignItems: "center",
			gap: 8,
			cursor: "pointer",
			...text(13, "--text-primary")
		} }, h("input", {
			type,
			name,
			checked,
			onChange: (e) => onChange(e.target.checked)
		}), children);
	}
	function DeviceName({ value }) {
		const [draft, setDraft] = React.useState(value);
		React.useEffect(() => setDraft(value), [value]);
		const save = () => {
			const name = draft.trim();
			if (name && name !== value) store.setPrefs({ deviceName: name });
			else setDraft(value);
		};
		return h("input", {
			type: "text",
			value: draft,
			maxLength: 60,
			"aria-label": "This device's name",
			onChange: (e) => setDraft(e.target.value),
			onBlur: save,
			onKeyDown: (e) => e.key === "Enter" && save(),
			style: {
				maxWidth: 280,
				padding: "4px 8px",
				...text(13, "--text-primary")
			}
		});
	}
	function DevicePicker({ prefs }) {
		const [devices, setDevices] = React.useState(null);
		React.useEffect(() => {
			let live = true;
			store.devices().then((list) => live && setDevices(list.filter((d) => d.device.id !== prefs.deviceId)), () => live && setDevices([]));
			return () => {
				live = false;
			};
		}, [prefs.deviceId]);
		const options = devices ?? [];
		const pinned = prefs.remoteDevice;
		return h("select", {
			value: pinned ?? "",
			"aria-label": "Device to show",
			onChange: (e) => void store.setPrefs({ remoteDevice: e.target.value || null }),
			style: {
				maxWidth: 280,
				padding: "4px 8px",
				...text(13, "--text-primary")
			}
		}, h("option", { value: "" }, "Newest shared device"), ...options.map((d) => h("option", {
			key: d.device.id,
			value: d.device.id
		}, d.device.name || d.device.id.slice(0, 8))), pinned && !options.some((d) => d.device.id === pinned) && h("option", { value: pinned }, "Chosen device (not shared now)"));
	}
	const community = communityLabel;
	function Settings() {
		const snap = React.useSyncExternalStore(store.subscribe, store.snapshot);
		const prefs = snap.prefs;
		const [error, setError] = React.useState("");
		if (!prefs) return note("Loading…");
		const builtin = prefs.source === "builtin";
		const act = (change) => {
			setError("");
			store.setPrefs(change).catch((e) => setError(e instanceof Error ? e.message : String(e)));
		};
		const elsewhere = prefs.share && prefs.shareScope && snap.scope && prefs.shareScope !== snap.scope;
		const pending = prefs.pendingWithdrawals.map((w) => note(`Removal pending in ${community(w.scope)}: finishes the next time that community is selected.`));
		return h("div", { style: {
			display: "flex",
			flexDirection: "column",
			gap: 18
		} }, h("div", { style: field }, label("Show usage from"), h(Choice, {
			name: "usage-source",
			checked: builtin,
			onChange: () => act({ source: "builtin" })
		}, "This device"), h(Choice, {
			name: "usage-source",
			checked: !builtin,
			onChange: () => act({ source: "remote" })
		}, "Another of my devices"), note(builtin ? "This device reads the Claude Code and Codex sign-ins here and checks their usage every 3 minutes. Collect on one device per account: the Claude usage endpoint allows about one check per 2½ minutes, shared with Claude Code's /usage." : "Shows the usage another device shares. Nothing is checked from this device.")), builtin && h("div", { style: field }, h(Choice, {
			type: "checkbox",
			checked: prefs.share,
			onChange: (on) => act({ share: on })
		}, prefs.share && prefs.shareScope ? `Share with my other devices, in ${community(prefs.shareScope)}` : "Share with my other devices"), note("Publishes this device's percentages and reset times, never a sign-in, to a private channel only you are in, in the community selected when you turn it on. It shares only while that community is selected, and a device showing it needs it selected too."), elsewhere && h("div", { style: {
			display: "flex",
			alignItems: "center",
			gap: 8
		} }, note(`You're in ${community(snap.scope)} now, so nothing is shared.`), h("button", {
			type: "button",
			onClick: () => act({ shareHere: true })
		}, "Share here instead"))), ...pending, snap.unsaved && h("div", {
			role: "alert",
			style: {
				display: "flex",
				alignItems: "center",
				gap: 8
			}
		}, h("span", { style: text(12, "--text-warning") }, "Couldn't save this setting. This window follows it, and stops sharing if that is what you chose; other Buzz windows keep the old setting until it saves."), h("button", {
			type: "button",
			onClick: () => store.retrySave()
		}, "Retry")), error && h("span", {
			role: "alert",
			style: text(12, "--text-warning")
		}, error), !builtin && h("div", { style: field }, label("Device"), h(DevicePicker, { prefs })), h("div", { style: field }, label("This device's name"), h(DeviceName, { value: prefs.deviceName }), note("Shown on your other devices.")));
	}
	return {
		Bars,
		Body,
		Settings
	};
}
// src/index.js
var inject = [
	"react",
	"host",
	"relay",
	"settingsCards"
];
function apply(ctx) {
	const sections = ctx.reflect.get("sidebarSections");
	if (!sections?.registerCard || !ctx.host?.readFile || !ctx.host?.request) return;
	const React = ctx.react;
	const store = createStore({
		host: ctx.host,
		storage: window.localStorage,
		relay: ctx.relay
	});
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
	const { Bars, Body, Settings } = createComponents(React, useView, store);
	ctx.settingsCards?.register({
		id: "usage",
		title: "AI usage",
		component: Settings
	});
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
