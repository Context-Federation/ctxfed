// What waits for a person's review (spec §8.1, §9.4), for the app's Home and Needs you, and the brief.
// - Rules written by an agent start as proposed and are not obeyed until confirmed.
// - Moves that widen who can see a record wait for an editor of both spaces.
import { createHash } from "node:crypto";
import { Access } from "../access.js";
import type { CF } from "../cf.js";
import { Policy } from "../policy.js";
import { isConfirmedRule, type AnyRecord, type Connection, type Memory } from "../types.js";
import { spacesForUser } from "./accounts.js";
import { cleanName } from "./oauth.js";
import { displayName } from "./signin.js";
import { resolveCitation } from "../knowledge/tools.js";
import { overlap, tokens } from "../text.js";
import { isCurrent, sameWords } from "../util.js";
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

const IMPORT = /^((paste|web|cli)-)?import$/;

/** A readable name for the tool that wrote something: the name it gave when connecting, else the URL's host. */
export function clientLabel(cf: CF, client: string): string {
  if (client === "web" || client === "review_ui" || client === "cli") return "you";
  if (IMPORT.test(client)) return "what you brought in";
  try {
    const row = cf.store.db.prepare("SELECT json FROM oauth_connections WHERE json_extract(json, '$.client_id') = ? ORDER BY created_at DESC LIMIT 1").get(client) as { json: string } | undefined;
    const name = row && (JSON.parse(row.json) as { client_name?: string }).client_name;
    if (name && name !== client) return name;
  } catch { /* no OAuth on this server */ }
  try { return /^https?:\/\//.test(client) ? new URL(client).host : client; } catch { return client; }
}

/** Who wrote something, for the person looking: the server's own name for its drafts (Knowledge Library §9.1), the tool,
 *  and in a shared space whose tool it was when it isn't theirs: "Rob Diaz, with Claude". What the person looking didn't
 *  write, or what nobody knows the writer of, is never called theirs there. */
export function writerLabel(cf: CF, access: Access, r: Pick<AnyRecord, "provenance" | "space">): string {
  const a = r.provenance.actor;
  if (a.kind === "system") return a.name ?? "this server";
  // A key's name is whatever its owner typed: said as that, never as who wrote it.
  const client = a.client ?? a.kind, key = /^device:(.*)$/s.exec(client)?.[1], by = key !== undefined ? `your computer (${cleanName(key)})` : clientLabel(cf, client);
  if (a.user === access.conn.user || access.byId.get(r.space)?.kind !== "shared") return by;
  const name = (a.user && cf.store.user(a.user)?.label) || "someone";
  if (IMPORT.test(client) || a.kind === "import") return `${name}'s import`;
  if (!a.user && by !== "you" && key === undefined) return by;
  return by === "you" || a.kind !== "agent" ? name : `${name}, with ${by}`;
}

/** The day it came to this server: a file says when it was first written, wherever that was. */
const arrivedAt = (m: Memory): string => { const at = (m.provenance.sources.findLast((s) => s.kind === "bundle") as { at?: unknown } | undefined)?.at; return typeof at === "string" ? at : m.created_at; };

const PASSAGE_CHARS = 1500;

/**
 * What the review shows next to a proposal drafted from a document (Knowledge Library §9.4, §9.5): the cited passage as
 * it is now (and whether it changed since), a confirmed memory it may duplicate, and whether confirming it lets more
 * people see what the document says.
 */
function proposalContext(cf: CF, access: Access, m: Memory, users: string[], alike: (m: Memory) => Memory | undefined) {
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
      const readers = access.audience(doc.space, users);
      out.widening = [...access.audience(m.space, users)].some((u) => !readers.has(u));
    }
  }
  const near = alike(m);
  out.possible_duplicate = near ? { id: near.id, text: near.text } : null;
  // About the reader, or about its writer, who is named already: nothing to say.
  const writer = m.provenance.actor.user;
  out.about = [access.conn.user, ...(writer ? [writer] : [])].some((u) => cf.store.user(u)?.me === m.about[0]) ? null : access.label(m.about[0]);
  return out;
}

/** What an answer in the app is bound to: everything about a suggestion that the page shows or that decides what accepting
 *  it does. Different when any of it changed since. */
const seenOf = (m: Memory, shown: unknown[]) => createHash("sha256").update(JSON.stringify([m.id, m.kind, m.text, m.detail ?? null, m.space, m.about, m.scope, m.key ?? null, shown])).digest("base64url");

/** One person's view of their spaces at one moment, to ask several of the questions below with. */
export function reviewer(cf: CF, user: string) {
  const conn = webConnection(cf, user), access = new Access(cf.store, conn), users = cf.store.userIds();
  return { user, conn, access, users, policy: new Policy(cf.store, access, { user, person: true }, users) };
}
type Reviewer = ReturnType<typeof reviewer>;

/** The suggestions this person can accept, the oldest first: a new one never pushes in front of the one being read. */
export const waitingMemories = (cf: CF, v: Reviewer): Memory[] => cf.store.current(v.access.readable)
  .filter((m) => m.state === "proposed" && cf.mayDecide(v.user, m, v.access))
  .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));

/** The moves this person can confirm. */
export function waitingMoves(cf: CF, { user, access, policy }: Reviewer) {
  return cf.store.pendingMoves().flatMap((mv) => {
    const rec = cf.store.get(mv.record);
    if (!rec || !policy.mayConfirmMove(rec, mv.to_space)) return [];
    const plan = policy.planMove(rec, access.byId.get(mv.to_space)!);
    if (plan.refuse !== undefined) return [];
    const r = rec as { id: string; text?: string; label?: string };
    const label = r.text ?? r.label ?? r.id;
    return [{ id: mv.id, record: rec.id, label, from: access.path(rec.space), to: access.path(mv.to_space), by: mv.by_user, tool: mv.client ? clientLabel(cf, mv.client) : null,
              widens: plan.widens, takes: plan.takes,
              // A rule moved by someone who doesn't own the space arrives there as a proposal for its owners (spec §4.7.4).
              ...(isConfirmedRule(rec) && access.byId.get(mv.to_space)?.kind === "shared" && access.role(user, mv.to_space) !== "owner" ? { then_owner: true } : {}),
              ...(mv.review_group ? { group: mv.review_group } : {}) }];
  });
}

/** The rules this person suggested that wait for somebody else, and for whom. */
export function suggestedBy(cf: CF, { user, access, users }: Reviewer) {
  const mine = cf.store.memories(access.readable).filter((m) => m.kind === "rule" && m.state === "proposed" && isCurrent(m) && m.provenance.actor.user === user && !cf.mayDecide(user, m, access));
  const owners = (space: string) => [...access.audience(space, users)].filter((u) => access.role(u, space) === "owner").map((u) => cf.store.user(u)?.label ?? u).sort((a, b) => a.localeCompare(b));
  return { count: mine.length, text: mine.length === 1 ? mine[0].text : null, space: new Set(mine.map((m) => m.space)).size === 1 ? access.path(mine[0].space) : null, owners: [...new Set(mine.flatMap((m) => owners(m.space)))] };
}
/** What others answered to what this person suggested, while they can still see where it was. */
export const answersFor = (cf: CF, access: Access) => cf.store.answers(access.conn.user).filter((a) => access.readable.has(a.space))
  .map((a) => ({ id: a.memory, by: cf.store.user(a.by_user)?.label ?? "Somebody", said: a.said, kind: a.kind, text: a.text, detail: a.detail, space: access.path(a.space) }));

/** Everything that waits, with what the page shows next to it. `only`: one suggestion by its id. For how many there are,
 *  the two above are enough and much quicker. */
export function pendingFor(cf: CF, user: string, only?: string) {
  const v = reviewer(cf, user), { access, policy } = v;
  const inSpace = new Map<string, Memory[]>(), words = new Map<string, Set<string>>();
  const there = (space: string) => { let ms = inSpace.get(space); if (!ms) inSpace.set(space, ms = cf.store.memories([space])); return ms; };
  const wordsOf = (m: Memory) => { let w = words.get(m.id); if (!w) words.set(m.id, w = new Set(tokens(m.text))); return w; };
  const alike = (m: Memory) => there(m.space).find((o) => o.id !== m.id && o.state === "confirmed" && !o.valid_to && o.kind === m.kind && o.about[0] === m.about[0] && overlap(wordsOf(o), wordsOf(m)) >= NEAR_DUPLICATE);
  // Words that were in force before: whoever answers may have ended them.
  const past = new Map<string, ReturnType<typeof sameWords<Memory>>>();
  const before = (m: Memory, replaces: { id: string }[]) => {
    let find = past.get(m.space); if (!find) past.set(m.space, find = sameWords(there(m.space).filter((o) => o.state === "confirmed" && o.valid_to && !isCurrent(o))));
    const last = find(m).sort((a, b) => b.valid_to!.localeCompare(a.valid_to!))[0];
    if (!last) return null;
    const chain = new Set<string>();
    for (let id = m.supersedes; id && !chain.has(id); id = (cf.store.get(id) as Memory | undefined)?.supersedes ?? null) chain.add(id);
    return { ended_at: last.valid_to!, version: replaces.some((o) => chain.has(o.id)) && chain.has(last.id) };
  };
  const proposed = waitingMemories(cf, v).filter((m) => !only || m.id === only).map((m) => {
    // What accepting it ends: what it would replace, and what holds its place now.
    const replaces = policy.ends(m, there(m.space)).map((o) => ({ id: o.id, text: o.text }));
    const context = proposalContext(cf, access, m, v.users, alike), earlier = before(m, replaces);
    return { id: m.id, kind: m.kind, text: m.text, detail: m.detail, space: access.path(m.space), by: writerLabel(cf, access, m), theirs: !!m.provenance.actor.user && m.provenance.actor.user !== user && !!cf.store.user(m.provenance.actor.user), at: arrivedAt(m), until: m.valid_to ?? null,
             replaces, before: earlier, ...context, seen: seenOf(m, [m.valid_to ?? null, replaces, context.widening ?? null, earlier]) };
  });
  return { proposed, moves: only ? [] : waitingMoves(cf, v), conn: v.conn };
}
