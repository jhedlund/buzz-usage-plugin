// Claude Code's subscription limits, from the same endpoint `/usage` uses.
// Claude Code refreshes its OAuth token about hourly and rewrites the
// credentials file, so the token is read fresh for every request and never
// kept. On macOS the token is in the Keychain, so this source finds nothing
// there.

export const claude = {
  key: "claude",
  app: "Claude Code",
  paths: ["~/.claude/.credentials.json"],

  credentials(obj) {
    const oauth = obj?.claudeAiOauth;
    const token = oauth?.accessToken;
    if (typeof token !== "string" || !token) return null;
    return { token, plan: typeof oauth.subscriptionType === "string" ? oauth.subscriptionType : "" };
  },

  request(cred) {
    return {
      url: "https://api.anthropic.com/api/oauth/usage",
      headers: {
        Authorization: "Bearer " + cred.token,
        "anthropic-beta": "oauth-2025-04-20",
        "anthropic-version": "2023-06-01",
      },
    };
  },

  // Keeps only what the card draws, so nothing else the endpoint adds is stored.
  parse(body, cred) {
    if (!Array.isArray(body?.limits)) return null;
    const limits = body.limits.filter(Boolean).map((l) => ({
      kind: l.kind,
      percent: l.percent,
      resets_at: l.resets_at,
      ...(l.scope?.model?.display_name ? { scope: { model: { display_name: l.scope.model.display_name } } } : {}),
    }));
    return { plan: cred.plan, limits };
  },
};
