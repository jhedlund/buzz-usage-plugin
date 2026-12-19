// Codex's ChatGPT-plan limits, from the endpoint the Codex CLI itself reads.
// Buzz runs Codex agents with their own CODEX_HOME, so its sign-in is tried
// first (Windows, then Linux), then the standalone CLI's.

export const codex = {
  key: "codex",
  app: "Codex",
  paths: [
    "~/AppData/Local/Buzz/codex-home/auth.json",
    "~/.local/share/Buzz/codex-home/auth.json",
    "~/.codex/auth.json",
  ],

  credentials(obj) {
    const token = obj?.tokens?.access_token;
    const account = obj?.tokens?.account_id;
    if (typeof token !== "string" || !token || typeof account !== "string" || !account) return null;
    return { token, account };
  },

  request(cred) {
    return {
      url: "https://chatgpt.com/backend-api/wham/usage",
      headers: { Authorization: "Bearer " + cred.token, "chatgpt-account-id": cred.account },
    };
  },

  // The answer must carry a rate_limit key, null included (a plan without
  // limits). Anything else, such as {"error": ...}, is not a reading.
  parse(body) {
    if (!body || typeof body !== "object" || !Object.hasOwn(body, "rate_limit")) return null;
    const rate = body.rate_limit;
    if (rate !== null && typeof rate !== "object") return null;
    const windows = [rate?.primary_window, rate?.secondary_window]
      .filter((w) => w && typeof w === "object")
      .map(codexWindow);
    return { plan: typeof body.plan_type === "string" ? body.plan_type : "", windows };
  },

  // A stored reading, keeping only the fields this build writes.
  restore(data) {
    if (!Array.isArray(data?.windows)) return null;
    return {
      plan: typeof data.plan === "string" ? data.plan : "",
      windows: data.windows
        .filter((w) => w && typeof w === "object")
        .map((w) => ({ name: w.name, used_percent: w.used_percent, resets_at: w.resets_at })),
    };
  },
};

// The tray's names (Get-CodexWindows), from the window's length.
export function codexWindowName(seconds) {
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
    resets_at: Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000).toISOString() : null,
  };
}
