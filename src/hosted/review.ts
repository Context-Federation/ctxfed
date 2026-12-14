// What waits for a person's review (spec §8.1, §9.4), for the web app's Review page and the brief.
// - Rules written by an agent start as proposed and are not obeyed until confirmed.
// - Moves that widen who can see a record wait for an editor of both spaces.
import { Access } from "../access.js";
import type { CF } from "../cf.js";
import type { Connection, Memory } from "../types.js";
import { spacesForUser } from "./accounts.js";
import { displayName } from "./signin.js";

/** What the sign-out button calls the signed-in person: their email, or their name. */
export function whoAmI(cf: CF, user: string): string {
  const d = displayName(cf, user);
  return d.email ?? d.name;
}

export function webConnection(cf: CF, user: string): Connection {
  return { user, granted: spacesForUser(cf, user).map((s) => s.path), default_write_space: "~", elicitation: false,
           trusted_for_rules: false, client: "review_ui" };
}

/** A readable name for the tool that wrote something: the name it gave when connecting, else the URL's host. */
export function clientLabel(cf: CF, client: string): string {
  if (client === "web" || client === "review_ui") return "you";
  try {
    const row = cf.store.db.prepare("SELECT json FROM oauth_connections WHERE json_extract(json, '$.client_id') = ? ORDER BY created_at DESC LIMIT 1").get(client) as { json: string } | undefined;
    const name = row && (JSON.parse(row.json) as { client_name?: string }).client_name;
    if (name && name !== client) return name;
  } catch { /* no OAuth on this server */ }
  try { return /^https?:\/\//.test(client) ? new URL(client).host : client; } catch { return client; }
}

export function pendingFor(cf: CF, user: string) {
  const conn = webConnection(cf, user);
  const access = new Access(cf.store, conn);
  const canConfirm = (space: string) => ["editor", "owner"].includes(access.role(user, space) ?? "");
  const proposed = cf.store.memories(access.readable)
    .filter((m: Memory) => m.state === "proposed" && !m.valid_to && (m.kind === "rule" ? access.role(user, m.space) === "owner" : canConfirm(m.space)))
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .map((m) => ({ id: m.id, kind: m.kind, text: m.text, space: access.path(m.space), by: clientLabel(cf, m.provenance.actor.client ?? m.provenance.actor.kind), at: m.created_at }));
  const moves = cf.store.pendingMoves().flatMap((mv) => {
    const rec = cf.store.get(mv.record);
    if (!rec || !canConfirm(rec.space) || !canConfirm(mv.to_space)) return [];
    const r = rec as { id: string; text?: string; label?: string };
    const label = r.text ?? r.label ?? r.id;
    return [{ id: mv.id, record: rec.id, label, from: access.path(rec.space), to: access.path(mv.to_space), by: mv.by_user,
              ...(mv.review_group ? { group: mv.review_group } : {}) }];
  });
  return { proposed, moves, conn };
}
