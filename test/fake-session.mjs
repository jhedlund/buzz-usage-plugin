import { tag } from "../src/share.js";

export const VIEWER = "a".repeat(64);

// A relay session enforcing what the Threads plugin was bitten by: every
// revision needs a nonblank title, a delete must not carry one, and `prev`
// must name the current head.
export function fakeSession({ conflictOnce = false } = {}) {
  const created = [];
  const events = [];
  let conflicts = conflictOnce ? 1 : 0;
  let n = 0;
  const session = {
    events,
    created,
    viewer: VIEWER,
    channelCreation: {
      async create(input) {
        const id = `0000000${created.length + 1}-0000-4000-8000-000000000000`;
        created.push({ id, channelType: input.system ? "system" : "stream", creator: VIEWER, labels: input.labels, visibility: input.visibility });
        return id;
      },
    },
    channels: {
      async findLabeled({ creator, label }) {
        return created.filter((c) => c.creator === creator && c.labels?.includes(label));
      },
    },
    async snapshotRead(filters) {
      const f = filters[0];
      const match = events
        .filter((e) => e.kind === f.kinds[0] && f["#h"].includes(tag(e, "h")) && (!f["#d"] || f["#d"].includes(tag(e, "d"))))
        .sort((a, b) => b.created_at - a.created_at || b.seq - a.seq);
      return match.slice(0, f.limit);
    },
    configArtifactWriter: {
      async sign(template) {
        return { ...template, id: `ev${++n}`, pubkey: VIEWER, seq: n, created_at: template.created_at };
      },
      async publish(event) {
        const op = tag(event, "op");
        const title = tag(event, "title");
        if (op === "delete" ? title !== undefined : !title?.trim()) throw new Error("invalid: title rule");
        const d = tag(event, "d");
        const head = events.filter((e) => tag(e, "d") === d).sort((a, b) => b.seq - a.seq)[0];
        if ((head?.id ?? undefined) !== tag(event, "prev")) throw new Error("conflict: artifact head changed");
        if (conflicts > 0) {
          conflicts--;
          // Another device wrote first.
          events.push({ ...event, id: `other${n}`, seq: ++n, tags: event.tags.filter((t) => t[0] !== "prev").concat(head ? [["prev", head.id]] : []) });
          throw new Error("conflict: artifact head changed");
        }
        events.push(event);
      },
    },
  };
  return session;
}

