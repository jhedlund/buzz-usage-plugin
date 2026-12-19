# AI Usage for Buzz

A [Buzz](https://github.com/block/buzz-app) desktop plugin that shows your
Claude Code and Codex usage limits in a collapsible sidebar card.

The card's icon has one bar per vendor, Claude on top, filled to that vendor's
most-used limit: blue, then amber from 70%, red from 90%. A bar goes hollow
when its figure is stale. The header shows each bar's percentage, so a
collapsed card still gives the overview; expand it for every limit with its
reset countdown.

> **Current state:** this release reads the cache files written by the
> Windows ai-usage-hud tray
> app (`%LOCALAPPDATA%\ClaudeUsageHud\`), so the tray must be running. Built-in
> collection (no tray) and showing another device's usage are in progress.

## Install

In Buzz, open **Settings → Plugins → Manage plugins → Add**, choose a Git
repository and enter `https://github.com/jhedlund/buzz-usage-plugin` with
reference `release`. That branch holds the built plugin, published by CI on
every change to `main`. Buzz checks it hourly and shows **Update** when there's
a new build.

To run a local build instead, `npm install && npm run build`, then **Add →
Browse** and pick the `dist` folder.

## Develop

```sh
npm test         # node --test on the card's pure rules (src/plugin.js)
npm run build    # dist/: one self-contained plugin.js and manifest.json
```

The store and React parts need a Buzz host, so check those by loading the
`dist` folder in Buzz and using **Reload** after each build.
