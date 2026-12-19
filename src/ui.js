// The card's React parts. React comes from the host, so these are made per
// plugin revision rather than imported.

import { communityLabel } from "./share.js";
import { barFill, pctColor, remoteNote } from "./view.js";

export function createComponents(React, useView, store) {
  const h = React.createElement;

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

  function Group({ title, plan, rows, message }) {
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
      rows.map((row, i) => h(Row, { key: i, row })),
      message && h("span", { style: text(11, "--text-tertiary") }, message),
    );
  }

  function Body() {
    const view = useView();
    const now = store.snapshot().now;
    const from = view.remote && remoteNote(view.remote, now);
    const warn = view.remote && (view.remote.status !== "ok" || !view.remote.live);
    const fromLine = from && h("span", { role: "status", style: text(11, warn ? "--text-warning" : "--text-tertiary") }, from);
    if (view.empty)
      return h(
        "div",
        { style: { display: "flex", flexDirection: "column", gap: "var(--space-2)" } },
        fromLine ||
          h(
            "p",
            { style: text(12, "--text-secondary", { margin: 0 }) },
            "No Claude Code or Codex sign-in found on this device. To show another device's usage, choose it in Settings → AI usage.",
          ),
      );
    return h(
      "div",
      { style: { display: "flex", flexDirection: "column", gap: "var(--space-2)" } },
      fromLine,
      view.claude && h(Group, { title: "Claude", plan: view.claude.plan, rows: view.claude.rows, message: view.claude.message }),
      view.codex && h(Group, { title: "Codex", plan: view.codex.plan, rows: view.codex.rows, message: view.codex.message }),
    );
  }

  const field = { display: "flex", flexDirection: "column", gap: 6 };
  const note = (children) => h("p", { style: text(12, "--text-tertiary", { margin: 0 }) }, children);
  const label = (children) => h("span", { style: text(13, "--text-primary", { fontWeight: 600 }) }, children);

  function Choice({ checked, onChange, children, type = "radio", name }) {
    return h(
      "label",
      { style: { display: "flex", alignItems: "center", gap: 8, cursor: "pointer", ...text(13, "--text-primary") } },
      h("input", { type, name, checked, onChange: (e) => onChange(e.target.checked) }),
      children,
    );
  }

  function DeviceName({ value }) {
    const [draft, setDraft] = React.useState(value);
    React.useEffect(() => setDraft(value), [value]);
    const save = () => {
      const name = draft.trim();
      if (name && name !== value) void store.setPrefs({ deviceName: name });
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
      style: { maxWidth: 280, padding: "4px 8px", ...text(13, "--text-primary") },
    });
  }

  function DevicePicker({ prefs }) {
    const [devices, setDevices] = React.useState(null);
    React.useEffect(() => {
      let live = true;
      store.devices().then(
        (list) => live && setDevices(list.filter((d) => d.device.id !== prefs.deviceId)),
        () => live && setDevices([]),
      );
      return () => {
        live = false;
      };
    }, [prefs.deviceId]);
    const options = devices ?? [];
    const pinned = prefs.remoteDevice;
    return h(
      "select",
      {
        value: pinned ?? "",
        "aria-label": "Device to show",
        onChange: (e) => void store.setPrefs({ remoteDevice: e.target.value || null }),
        style: { maxWidth: 280, padding: "4px 8px", ...text(13, "--text-primary") },
      },
      h("option", { value: "" }, "Newest shared device"),
      ...options.map((d) => h("option", { key: d.device.id, value: d.device.id }, d.device.name || d.device.id.slice(0, 8))),
      pinned && !options.some((d) => d.device.id === pinned) && h("option", { value: pinned }, "Chosen device (not shared now)"),
    );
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
    const pending = prefs.pendingWithdrawals.map((w) =>
      note(`Removal pending in ${community(w.scope)}: finishes the next time that community is selected.`),
    );
    return h(
      "div",
      { style: { display: "flex", flexDirection: "column", gap: 18 } },
      h(
        "div",
        { style: field },
        label("Show usage from"),
        h(Choice, { name: "usage-source", checked: builtin, onChange: () => act({ source: "builtin" }) }, "This device"),
        h(Choice, { name: "usage-source", checked: !builtin, onChange: () => act({ source: "remote" }) }, "Another of my devices"),
        note(
          builtin
            ? "This device reads the Claude Code and Codex sign-ins here and checks their usage every 3 minutes. Collect on one device per account: the Claude usage endpoint allows about one check per 2½ minutes, shared with Claude Code's /usage."
            : "Shows the usage another device shares. Nothing is checked from this device.",
        ),
      ),
      builtin &&
        h(
          "div",
          { style: field },
          h(
            Choice,
            { type: "checkbox", checked: prefs.share, onChange: (on) => act({ share: on }) },
            prefs.share && prefs.shareScope ? `Share with my other devices, in ${community(prefs.shareScope)}` : "Share with my other devices",
          ),
          note(
            "Publishes this device's percentages and reset times, never a sign-in, to a private channel only you are in, in the community selected when you turn it on. It shares only while that community is selected, and a device showing it needs it selected too.",
          ),
          elsewhere &&
            h(
              "div",
              { style: { display: "flex", alignItems: "center", gap: 8 } },
              note(`You're in ${community(snap.scope)} now, so nothing is shared.`),
              h("button", { type: "button", onClick: () => act({ shareHere: true }) }, "Share here instead"),
            ),
        ),
      ...pending,
      snap.unsaved &&
        h(
          "div",
          { role: "alert", style: { display: "flex", alignItems: "center", gap: 8 } },
          h(
            "span",
            { style: text(12, "--text-warning") },
            "Couldn't save this setting. This window follows it, and stops sharing if that is what you chose; other Buzz windows keep the old setting until it saves.",
          ),
          h("button", { type: "button", onClick: () => store.retrySave() }, "Retry"),
        ),
      error && h("span", { role: "alert", style: text(12, "--text-warning") }, error),
      !builtin && h("div", { style: field }, label("Device"), h(DevicePicker, { prefs })),
      h("div", { style: field }, label("This device's name"), h(DeviceName, { value: prefs.deviceName }), note("Shown on your other devices.")),
    );
  }

  return { Bars, Body, Settings };
}
