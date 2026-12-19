// One store per plugin revision, outside React: a sidebar card body is not a
// lifetime to hang polling on, and the icon needs the same data as the body.

import { createCollector, storageKey } from "./collector.js";
import { claude } from "./sources/claude.js";
import { codex } from "./sources/codex.js";

const CHECK_MS = 20_000; // how often to see whether a poll is due
const TICK_MS = 60_000; // countdowns move by the minute

export function createStore(host, storage) {
  const collectors = [claude, codex].map((source) => ({
    key: source.key,
    storageKey: storageKey(source),
    collector: createCollector({ host, storage, source }),
  }));
  const current = () => Object.fromEntries(collectors.map((c) => [c.key, c.collector.record()]));
  let snapshot = { state: current(), now: Date.now() };
  const listeners = new Set();

  const publish = () => {
    snapshot = { state: current(), now: Date.now() };
    for (const listener of listeners) listener();
  };

  async function check() {
    const changed = await Promise.all(collectors.map((c) => c.collector.poll().catch(() => false)));
    if (changed.some(Boolean)) publish();
  }

  function start() {
    const visible = () => document.visibilityState !== "hidden";
    // Polls carry on while Buzz is hidden, as the tray's did while its panel
    // was: the numbers are for whoever looks next. Only redraws wait.
    const onVisibility = () => visible() && publish();
    const onStorage = (event) => {
      const c = collectors.find((c) => c.storageKey === event.key);
      if (c && c.collector.refresh()) publish();
    };
    void check();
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
    },
  };
}
