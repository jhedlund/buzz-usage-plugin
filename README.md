# AI Usage for Buzz

A [Buzz](https://github.com/block/buzz-app) desktop plugin that shows your
Claude Code and Codex usage limits in a collapsible sidebar card.

The card's icon has one bar per vendor, Claude on top, filled to that vendor's
most-used limit: blue, then amber from 70%, red from 90%. A bar goes hollow
when its figure is stale. The header shows each bar's percentage, so a
collapsed card still gives the overview; expand it for every limit with its
reset countdown.

## Where the numbers come from

The card asks the same endpoints the CLIs use, with the sign-in each CLI
already keeps on this device:

| Vendor | Sign-in read | Endpoint |
|---|---|---|
| Claude Code | `~/.claude/.credentials.json` | `api.anthropic.com/api/oauth/usage` |
| Codex | Buzz's own Codex home, then `~/.codex/auth.json` | `chatgpt.com/backend-api/wham/usage` |

The token is read fresh for each request and sent only in that request's
`Authorization` header. It is never stored, logged or shown. The card keeps
only the percentages and reset times, in this Buzz's local storage.

A vendor with no sign-in on this device is left out. Each CLI refreshes its own
token, so after a long spell without Claude Code or Codex running the card
says the sign-in expired and keeps the last figures with their time.

**Polling.** Every 3 minutes per vendor, doubling up to 30 minutes after a
rate-limit answer and stepping back down after each success. The Claude
endpoint allows about one successful call per 141 s per account, shared with
every Claude Code session, including `/usage`. So don't run anything else
that polls it, such as the ai-usage-hud tray app, beside this card.

**Platforms.** Windows and Linux. On macOS Claude Code keeps its token in the
Keychain, so only Codex shows there.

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
npm test         # node --test: schedule, sources, collector (fake host) and view rules
npm run build    # dist/: one self-contained plugin.js and manifest.json
```

The store and React parts need a Buzz host, so check those by loading the
`dist` folder in Buzz and using **Reload** after each build.
