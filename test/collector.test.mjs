// The poll loop against a fake host and storage: what it reads, what it
// sends, what it keeps, and when it stays quiet.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCollector, isMissing, storageKey } from "../src/collector.js";
import { claude } from "../src/sources/claude.js";
import { codex } from "../src/sources/codex.js";

const TOKEN = "sk-ant-oat01-SECRET-TOKEN-VALUE";
const T0 = 1_800_000_000_000;
const enc = (obj, bom = false) =>
  new Uint8Array([...(bom ? [0xef, 0xbb, 0xbf] : []), ...new TextEncoder().encode(JSON.stringify(obj))]);
const CLAUDE_CRED = {
  claudeAiOauth: { accessToken: TOKEN, refreshToken: "refresh-SECRET", subscriptionType: "PLAN-MARKER" },
};
const CLAUDE_BODY = { limits: [{ kind: "session", percent: 16, resets_at: "2027-01-15T08:00:00Z" }] };

function fakeHost({ files = {}, respond = () => ({ status: 200, body: JSON.stringify(CLAUDE_BODY) }) } = {}) {
  const requests = [];
  const reads = [];
  return {
    requests,
    reads,
    async readFile(path) {
      reads.push(path);
      const f = files[path];
      if (f === undefined) throw new Error(`${path}: No such file`);
      if (f instanceof Error) throw f;
      return f;
    },
    async request(req) {
      requests.push(req);
      const r = respond(req);
      if (r instanceof Error) throw r;
      return { headers: {}, ...r };
    },
  };
}

function fakeStorage() {
  const map = new Map();
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
  };
}

const clockAt = (t) => {
  const c = () => c.now;
  c.now = t;
  return c;
};

const claudeFiles = (bom = true) => ({ "~/.claude/.credentials.json": enc(CLAUDE_CRED, bom) });

test("a success stores the reading and schedules the next poll, never the token", async () => {
  const host = fakeHost({ files: claudeFiles() });
  const storage = fakeStorage();
  const c = createCollector({ host, storage, source: claude, clock: clockAt(T0) });
  assert.equal(await c.poll(), true);

  assert.equal(host.requests.length, 1);
  const [req] = host.requests;
  assert.equal(req.url, "https://api.anthropic.com/api/oauth/usage");
  assert.equal(req.headers.Authorization, "Bearer " + TOKEN);
  assert.equal(req.body, undefined);

  const rec = c.record();
  assert.equal(rec.failure, null);
  assert.equal(rec.at, T0);
  assert.equal(rec.nextPoll, T0 + 180_000);
  assert.deepEqual(rec.data, { limits: CLAUDE_BODY.limits });

  // No field of the credentials file reaches storage or the record.
  const stored = storage.map.get(storageKey(claude));
  assert.ok(stored);
  for (const marker of ["SECRET", "PLAN-MARKER"]) {
    assert.equal(stored.includes(marker), false, marker);
    assert.equal(JSON.stringify(rec).includes(marker), false, marker);
  }
});

test("not due: no file read and no request", async () => {
  const host = fakeHost({ files: claudeFiles() });
  const clock = clockAt(T0);
  const c = createCollector({ host, storage: fakeStorage(), source: claude, clock });
  await c.poll();
  clock.now = T0 + 170_000;
  assert.equal(await c.poll(), false);
  assert.equal(host.requests.length, 1);
  clock.now = T0 + 181_000;
  await c.poll();
  assert.equal(host.requests.length, 2);
});

test("a 429 keeps the last reading and doubles the interval", async () => {
  let status = 200;
  const host = fakeHost({ files: claudeFiles(), respond: () => ({ status, body: JSON.stringify(CLAUDE_BODY) }) });
  const clock = clockAt(T0);
  const c = createCollector({ host, storage: fakeStorage(), source: claude, clock });
  await c.poll();
  status = 429;
  clock.now = T0 + 200_000;
  await c.poll();
  const rec = c.record();
  assert.equal(rec.failure, "rate");
  assert.equal(rec.at, T0);
  assert.equal(rec.data.limits[0].percent, 16);
  assert.equal(rec.interval, 360);
  assert.equal(rec.nextPoll, clock.now + 360_000);
});

test("a 401 is an expired sign-in; a thrown request is an error", async () => {
  const host401 = fakeHost({ files: claudeFiles(), respond: () => ({ status: 401, body: "{}" }) });
  const a = createCollector({ host: host401, storage: fakeStorage(), source: claude, clock: clockAt(T0) });
  await a.poll();
  assert.equal(a.record().failure, "auth");
  assert.equal(a.record().data, null);

  const hostDown = fakeHost({ files: claudeFiles(), respond: () => new Error("Host request failed") });
  const b = createCollector({ host: hostDown, storage: fakeStorage(), source: claude, clock: clockAt(T0) });
  await b.poll();
  assert.equal(b.record().failure, "error");
  assert.equal(b.record().interval, 180);
});

test("a 200 that isn't the expected shape counts as an error", async () => {
  const host = fakeHost({ files: claudeFiles(), respond: () => ({ status: 200, body: "<html>challenge</html>" }) });
  const c = createCollector({ host, storage: fakeStorage(), source: claude, clock: clockAt(T0) });
  await c.poll();
  assert.equal(c.record().failure, "error");
});

test("no sign-in file: absent, and nothing is requested", async () => {
  const host = fakeHost();
  const c = createCollector({ host, storage: fakeStorage(), source: codex, clock: clockAt(T0) });
  assert.equal(await c.poll(), true);
  assert.equal(c.record().absent, true);
  assert.equal(host.requests.length, 0);
});

test("an unreadable sign-in file is retried, not reported as signed out", async () => {
  const host = fakeHost({
    files: { "~/.claude/.credentials.json": new Error("Could not read: Access is denied. (os error 5)") },
  });
  const c = createCollector({ host, storage: fakeStorage(), source: claude, clock: clockAt(T0) });
  assert.equal(await c.poll(), true); // subscribers hear about it
  assert.equal(c.record().absent, false);
  assert.equal(c.record().failure, "error");
  assert.equal(host.requests.length, 0);
  // A torn file (Claude Code mid-rewrite) is the same.
  const torn = fakeHost({ files: { "~/.claude/.credentials.json": new TextEncoder().encode('{"claudeAi') } });
  const d = createCollector({ host: torn, storage: fakeStorage(), source: claude, clock: clockAt(T0) });
  await d.poll();
  assert.equal(d.record().absent, false);
  assert.equal(torn.requests.length, 0);
});

test("Codex falls back to the standalone CLI's auth.json", async () => {
  const body = {
    plan_type: "plus",
    rate_limit: { primary_window: { used_percent: 14, limit_window_seconds: 18000, reset_at: 1797646853 } },
  };
  const host = fakeHost({
    files: { "~/.codex/auth.json": enc({ tokens: { access_token: TOKEN, account_id: "acc-1" } }) },
    respond: () => ({ status: 200, body: JSON.stringify(body) }),
  });
  const storage = fakeStorage();
  const c = createCollector({ host, storage, source: codex, clock: clockAt(T0) });
  await c.poll();
  assert.equal(host.requests.length, 1);
  assert.equal(host.requests[0].headers["chatgpt-account-id"], "acc-1");
  assert.equal(c.record().data.windows[0].name, "5h window");
  assert.equal(storage.map.get(storageKey(codex)).includes("SECRET"), false);
});

test("a second window sharing storage waits for the first window's poll", async () => {
  const host = fakeHost({ files: claudeFiles() });
  const storage = fakeStorage();
  const clock = clockAt(T0);
  const one = createCollector({ host, storage, source: claude, clock });
  const two = createCollector({ host, storage, source: claude, clock });
  await one.poll();
  clock.now = T0 + 5_000;
  assert.equal(await two.poll(), true); // adopted the first window's reading
  assert.equal(host.requests.length, 1);
  assert.equal(two.record().at, T0);
});

test("a reload restores the reading and the backoff", async () => {
  const host = fakeHost({ files: claudeFiles(), respond: () => ({ status: 429, body: "{}" }) });
  const storage = fakeStorage();
  const clock = clockAt(T0);
  await createCollector({ host, storage, source: claude, clock }).poll();
  clock.now = T0 + 60_000;
  const again = createCollector({ host, storage, source: claude, clock });
  assert.equal(again.record().interval, 360);
  assert.equal(again.record().failure, "rate");
  await again.poll();
  assert.equal(host.requests.length, 1);
});

test("corrupt storage is a fresh start", async () => {
  const storage = fakeStorage();
  storage.setItem(storageKey(claude), "{not json");
  const host = fakeHost({ files: claudeFiles() });
  const c = createCollector({ host, storage, source: claude, clock: clockAt(T0) });
  assert.equal(c.record().data, null);
  await c.poll();
  assert.equal(host.requests.length, 1);
});

test("only the host's NotFound text counts as a missing file", () => {
  assert.equal(isMissing(new Error("~/.codex/auth.json: No such file")), true);
  assert.equal(isMissing("~/x.json: No such file"), true);
  assert.equal(isMissing(new Error("Could not read ~/x.json: Access is denied. (os error 5)")), false);
  assert.equal(isMissing(new Error("Too many file operations are under way; try again soon")), false);
});

test("a window that looks while another's request is in flight does not send its own", async () => {
  let release;
  const pending = new Promise((r) => (release = r));
  const host = fakeHost({ files: claudeFiles() });
  const slow = { ...host, request: async (req) => (host.requests.push(req), await pending) };
  const storage = fakeStorage();
  const clock = clockAt(T0);
  const one = createCollector({ host: slow, storage, source: claude, clock });
  const two = createCollector({ host: slow, storage, source: claude, clock });
  const first = one.poll();
  await new Promise((r) => setTimeout(r, 0));
  await two.poll();
  assert.equal(host.requests.length, 1);
  release({ status: 200, headers: {}, body: JSON.stringify(CLAUDE_BODY) });
  await first;
});

// Web Locks with ifAvailable, as navigator.locks behaves for one name.
function fakeLocks() {
  const held = new Set();
  return {
    async request(name, options, callback) {
      if (held.has(name)) return callback(null);
      held.add(name);
      try {
        return await callback({ name });
      } finally {
        held.delete(name);
      }
    },
  };
}

test("two windows starting at once send one request, with Web Locks", async () => {
  const host = fakeHost({ files: claudeFiles() });
  const storage = fakeStorage();
  const clock = clockAt(T0);
  const locks = fakeLocks();
  const one = createCollector({ host, storage, source: claude, clock, locks });
  const two = createCollector({ host, storage, source: claude, clock, locks });
  await Promise.all([one.poll(), two.poll()]);
  assert.equal(host.requests.length, 1);
  assert.equal(host.reads.length, 1); // the second window didn't even read the sign-in
  assert.equal(two.refresh(), true); // the skipped window adopts the result
  assert.equal(two.record().at, T0);
});

test("two windows starting at once send one request, without Web Locks", async () => {
  const host = fakeHost({ files: claudeFiles() });
  const storage = fakeStorage();
  const clock = clockAt(T0);
  const one = createCollector({ host, storage, source: claude, clock, locks: null });
  const two = createCollector({ host, storage, source: claude, clock, locks: null });
  await Promise.all([one.poll(), two.poll()]);
  assert.equal(host.requests.length, 1);
});

test("a plan an older build stored is dropped on restore", () => {
  const storage = fakeStorage();
  storage.setItem(
    storageKey(claude),
    JSON.stringify({ interval: 180, nextPoll: T0, at: T0, failure: null, data: { plan: "PLAN-MARKER", limits: [] } }),
  );
  const c = createCollector({ host: fakeHost(), storage, source: claude, clock: clockAt(T0) });
  assert.deepEqual(c.record().data, { limits: [] });
});

test("an unexpected Codex 200 keeps the prior reading and reports failure", async () => {
  const good = {
    plan_type: "plus",
    rate_limit: { primary_window: { used_percent: 40, limit_window_seconds: 18000, reset_at: 1797646853 } },
  };
  let body = good;
  const host = fakeHost({
    files: { "~/.codex/auth.json": enc({ tokens: { access_token: TOKEN, account_id: "acc-1" } }) },
    respond: () => ({ status: 200, body: JSON.stringify(body) }),
  });
  const clock = clockAt(T0);
  const c = createCollector({ host, storage: fakeStorage(), source: codex, clock, locks: null });
  await c.poll();
  body = { error: "oops" };
  clock.now = T0 + 200_000;
  await c.poll();
  const rec = c.record();
  assert.equal(rec.failure, "error");
  assert.equal(rec.at, T0);
  assert.equal(rec.data.windows[0].used_percent, 40);
  assert.equal(rec.interval, 180);
});

test("a signed-out window shows another window's newer reading without asking", async () => {
  const files = {};
  const host = fakeHost({ files });
  const storage = fakeStorage();
  const clock = clockAt(T0);
  const a = createCollector({ host, storage, source: claude, clock, locks: null });
  const b = createCollector({ host, storage, source: claude, clock, locks: null });
  await a.poll();
  await b.poll();
  assert.equal(b.record().absent, true);

  Object.assign(files, claudeFiles()); // signed in
  clock.now = T0 + 181_000;
  await a.poll();
  assert.equal(host.requests.length, 1);
  assert.equal(b.refresh(), true);
  assert.equal(b.record().absent, false);
  assert.equal(b.record().data.limits[0].percent, 16);
  assert.equal(host.requests.length, 1);
});
