// AI Usage: Claude Code and Codex usage limits in a Buzz sidebar card.
//
// On a device with the CLIs, the card collects them itself: each source reads
// its CLI's sign-in file and asks the vendor's usage endpoint, on the schedule
// in sources/schedule.js. It can share that reading through the relay
// (share.js), and a device without them can show another device's.

import { createStore } from "./store.js";
import { createComponents } from "./ui.js";
import { deriveView, headerMetadata } from "./view.js";

export const inject = ["react", "host", "relay", "settingsCards"];

export function apply(ctx) {
  const sections = ctx.reflect.get("sidebarSections");
  // Preview API: without registerCard there is nowhere to draw, so do nothing.
  if (!sections?.registerCard || !ctx.host?.readFile || !ctx.host?.request) return;

  const React = ctx.react;
  const store = createStore({ host: ctx.host, storage: window.localStorage, relay: ctx.relay });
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
  const { Bars, Body, Settings } = createComponents(React, useView, store);
  ctx.settingsCards?.register({ id: "usage", title: "AI usage", component: Settings });

  const card = { id: "usage", title: "AI usage", icon: React.createElement(Bars), component: Body };
  // Percentages beside the title, so a collapsed card still says the numbers.
  if (sections.cardLifecycle === true) {
    card.state = {
      snapshot: () => ({ metadata: headerMetadata(currentView()) }),
      subscribe: store.subscribe,
    };
  }
  sections.registerCard(card);
}
