// What waits for a person's review (spec §8.1, §9.4), for the app's Home and Needs you, and the brief.
// - Rules written by an agent start as proposed and are not obeyed until confirmed.
// - Moves that widen who can see a record wait for an editor of both spaces.
import { createHash } from "node:crypto";
import { Access } from "../access.js";
import type { CF } from "../cf.js";
import { Policy } from "../policy.js";
import { isConfirmedRule, type AnyRecord, type Connection, type Memory } from "../types.js";
import { spacesForUser } from "./accounts.js";
import { displayName } from "./signin.js";
import { resolveCitation } from "../knowledge/tools.js";
import { similarity } from "../text.js";
import { NEAR_DUPLICATE } from "../write.js";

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

/** Who wrote something, for the person looking: the server's own name for its drafts (Knowledge Library §9.1), somebody
 *  else's name when they wrote it in the web app, else the tool. */
export function writerLabel(cf: CF, access: Access, r: Pick<AnyRecord, "provenance" | "space">): string {
  const a = r.provenance.actor;
  if (a.kind === "system") return a.name ?? "this server";
  const by = clientLabel(cf, a.client ?? a.kind);
  if (by !== "you" || a.user === access.conn.user || access.byId.get(r.space)?.kind !== "shared") return by;
  return (a.user && cf.store.user(a.user)?.label) || "someone";
}

const PASSAGE_CHARS = 1500;

/**
 * What the review shows next to a proposal drafted from a document (Knowledge Library §9.4, §9.5): the cited passage as
 * it is now (and whether it changed since), a confirmed memory it may duplicate, and whether confirming it lets more
 * people see what the document says.
 */
function proposalContext(cf: CF, access: Access, m: Memory) {
  const src = m.provenance.sources.find((x) => x.kind === "document" && typeof x.id === "string") as
    (Memory["provenance"]["sources"][number] & { chunk?: string; hash?: string; quote?: string }) | undefined;
  const out: Record<string, unknown> = {};
  if (src) {
    const [docId, anchorFromId] = src.id!.split("#");
    const doc = cf.knowledge.document(docId);
    const anchor = src.chunk ?? anchorFromId ?? null;
    if (!doc) out.citation = { document: null, anchor, passage: typeof src.quote === "string" ? src.quote : null, heading_path: [], status: "deleted" };
    else {
      const chunks = cf.knowledge.chunks(doc.id);
      const r = anchor ? resolveCitation(chunks, anchor, src.hash) : { status: "current" as const, chunk: undefined };
      const text = r.chunk?.text ?? (typeof src.quote === "string" ? src.quote : null);
      out.citation = { document: { id: doc.id, title: doc.title, url: doc.source.url ?? null, space: access.path(doc.space), source_kind: doc.source.kind },
        anchor: r.chunk?.anchor ?? anchor, passage: text && text.length > PASSAGE_CHARS ? `${text.slice(0, PASSAGE_CHARS)}…` : text,
        heading_path: r.chunk?.heading_path ?? [], status: r.status };
      const users = cf.store.users().map((u) => u.id);
      const readers = access.audience(doc.space, users);
      out.widening = [...access.audience(m.space, users)].some((u) => !readers.has(u));
    }
  }
  const near = cf.store.memories([m.space]).find((o) => o.id !== m.id && o.state === "confirmed" && !o.valid_to && o.kind === m.kind &&
    o.about[0] === m.about[0] && similarity(o.text, m.text) >= NEAR_DUPLICATE);
  out.possible_duplicate = near ? { id: near.id, text: near.text } : null;
  out.about = m.about[0] === cf.store.user(access.conn.user)?.me ? null : access.label(m.about[0]);   // about the reader: nothing to say
  return out;
}

/** What an answer in the app is bound to: everything about a suggestion that the page shows or that decides what accepting
 *  it does. Different when any of it changed since. */
const seenOf = (m: Memory, shown: unknown[]) => createHash("sha256").update(JSON.stringify([m.id, m.kind, m.text, m.detail ?? null, m.space, m.about, m.scope, m.key ?? null, shown])).digest("base64url");

export function pendingFor(cf: CF, user: string) {
  const conn = webConnection(cf, user);
  const access = new Access(cf.store, conn);
  const policy = new Policy(cf.store, access, { user, person: true });
  const proposed = cf.store.memories(access.readable)
    .filter((m: Memory) => m.state === "proposed" && !m.valid_to && cf.mayDecide(user, m))
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .map((m) => {
      // What accepting it ends: the memory it would replace.
      const replaces = policy.replaces(m).filter((o) => o.state === "confirmed").map((o) => ({ id: o.id, text: o.text }));
      const context = proposalContext(cf, access, m);
      return { id: m.id, kind: m.kind, text: m.text, detail: m.detail, space: access.path(m.space), by: writerLabel(cf, access, m), at: m.created_at,
               replaces, ...context, seen: seenOf(m, [replaces, context.widening ?? null]) };
    });
  const moves = cf.store.pendingMoves().flatMap((mv) => {
    const rec = cf.store.get(mv.record);
    if (!rec || !policy.mayConfirmMove(rec, mv.to_space)) return [];
    const plan = policy.planMove(rec, access.byId.get(mv.to_space)!);
    if (plan.refuse !== undefined) return [];
    const r = rec as { id: string; text?: string; label?: string };
    const label = r.text ?? r.label ?? r.id;
    return [{ id: mv.id, record: rec.id, label, from: access.path(rec.space), to: access.path(mv.to_space), by: mv.by_user,
              widens: plan.widens, takes: plan.takes,
              // A rule moved by someone who doesn't own the space arrives there as a proposal for its owners (spec §4.7.4).
              ...(isConfirmedRule(rec) && access.byId.get(mv.to_space)?.kind === "shared" && access.role(user, mv.to_space) !== "owner" ? { then_owner: true } : {}),
              ...(mv.review_group ? { group: mv.review_group } : {}) }];
  });
  return { proposed, moves, conn };
}
