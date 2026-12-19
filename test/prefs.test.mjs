import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanName, initialPrefs, parsePrefs } from "../src/prefs.js";

const ID = "abcd1234-2222-4333-8444-555555555555";

test("first run collects here when either sign-in exists, else shows another device", () => {
  assert.equal(initialPrefs({ claude: true, codex: false }, ID).source, "builtin");
  assert.equal(initialPrefs({ claude: false, codex: true }, ID).source, "builtin");
  assert.equal(initialPrefs({ claude: false, codex: false }, ID).source, "remote");
});

test("first run shares nothing and names the device by platform", () => {
  const p = initialPrefs({ claude: true }, ID, "Win32");
  assert.equal(p.share, false);
  assert.equal(p.deviceId, ID);
  assert.equal(p.deviceName, "Windows abcd");
  assert.equal(initialPrefs({}, ID, "").deviceName, "Device abcd");
});

test("saved prefs are validated", () => {
  assert.equal(parsePrefs(null), null);
  assert.equal(parsePrefs("{bad"), null);
  assert.equal(parsePrefs(JSON.stringify({ source: "remote" })), null); // no device id
  assert.deepEqual(parsePrefs(JSON.stringify({ source: "x", share: "yes", deviceId: ID, deviceName: " Desk\ntop ", remoteDevice: "" })), {
    source: "builtin",
    share: false,
    shareScope: null,
    pendingWithdrawals: [],
    deviceId: ID,
    deviceName: "Desk top",
    remoteDevice: null,
  });
});

test("device names are one short line", () => {
  assert.equal(cleanName("a\u2028b\tc"), "a b c");
  assert.equal(cleanName("x".repeat(100)).length, 60);
});
