// The card's React parts. React comes from the host, so these are made per
// plugin revision rather than imported.

import { barFill, pctColor } from "./view.js";

export function createComponents(React, useView) {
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
    if (view.empty)
      return h(
        "p",
        { style: text(12, "--text-secondary", { margin: 0 }) },
        "No Claude Code or Codex sign-in found on this device.",
      );
    return h(
      "div",
      { style: { display: "flex", flexDirection: "column", gap: "var(--space-2)" } },
      view.claude && h(Group, { title: "Claude", plan: view.claude.plan, rows: view.claude.rows, message: view.claude.message }),
      view.codex && h(Group, { title: "Codex", plan: view.codex.plan, rows: view.codex.rows, message: view.codex.message }),
    );
  }

  return { Bars, Body };
}
