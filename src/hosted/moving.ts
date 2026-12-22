// Moving things by hand in the web app (spec §4.7.4, §8.1 "A move made by hand"): what each space would mean for them,
// and the move itself, proposed and confirmed in one step. The person's click counts as the confirmation because the
// page named who would see them; `seen` ties the click to exactly that, so when more people joined or something changed
// since, nothing moves and the page asks again. src/policy.ts decides everything here; this file only describes it.
// Reached from the web app's own session, never over MCP.
import { createHash } from "node:crypto";
import { Access } from "../access.js";
import type { CF } from "../cf.js";
import { Policy } from "../policy.js";
import { CFError, isConfirmedRule, type AnyRecord, type Connection, type Entity, type Link, type Memory, type Space } from "../types.js";
import { byPlace } from "../names.js";
import { isCurrent } from "../util.js";
import { pendingSpaceInvites } from "./accounts.js";
import { webConnection } from "./review.js";
import { primaryEmail } from "./signin.js";

/** A connected AI tool: its name for people, and the spaces it was given. */
export interface Tool { name: string; granted: string[] }
/** Some people: how many, and their names (the first hundred). */
interface People { count: number; names: string[] }
interface Stay { id: string; text: string; why: string }

export interface Destination {
  path: string;
  /** Its name as people typed it. */
  name: string;
  /** How many would move there, and how many are there already; `memories` and `memories_here` are the memories among them. */
  moves: number; here: number; memories: number; memories_here: number;
  /** The people and projects that would move there. */
  subjects: string[];
  /** Everyone else who sees this space; `more` of them don't see all of these yet; `fewer` stop seeing some. */
  sees: People; more: People; fewer: People;
  /** Those of `fewer` who wrote some of them. */
  writers: People;
  /** Invited to the space, not joined yet, and not invited to where these are now. */
  invited: number;
  /** Rules among them that a shared space's tools follow at once, or that wait for an owner (named). */
  rules: { in_force: number; wait: number; owners: string[]; yours: boolean };
  /** The person's AI tools that would stop seeing some of them. */
  tools_lose: string[];
  /** How many this person couldn't take back out by themselves. */
  one_way: number;
  /** What can't move there and why: how many, and the first ones. */
  stay: number; stays: Stay[];
  /** What the person is looking at, to send back with the move. */
  seen: string;
}
export interface Offer { ids: string[]; what: "subject" | "memories"; label: string; type: string; texts: string[]; ticked: boolean }
/** One thing with everything others would read with it that lists don't show: a longer note, a project's details, sources. */
export interface MoveItem { id: string; what: "memory" | "subject" | "link"; text: string; detail: string | null; aliases: string[]; saved: { name: string; value: string }[] }
export interface MoveLook { ids: string[]; memories: number; others: number; items: MoveItem[]; from: { path: string; others: number }[]; offers: Offer[]; spaces: Destination[] }

const NAMES = 100, STAYS = 20, TEXTS = 50, OFFERS = 20;
/** Ticked from the start when a memory is about it. A person, an organisation or an event can be private: only offered. */
const COMES_ALONG = new Set(["project", "repo"]);
const isMemory = (r: AnyRecord): r is Memory => r.id.startsWith("mem_");
const isEntity = (r: AnyRecord): r is Entity => r.id.startsWith("ent_");
const text = (r: AnyRecord) => (isMemory(r) ? r.text : isEntity(r) ? r.label : (r as Link).label || `a link (${(r as Link).type})`);
const sha = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("base64url");
const plain = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));

/** What a new reader's AI tool gets with a record besides the words people see: identifiers and checksums aside, all of it. */
function alsoSaved(r: AnyRecord): MoveItem["saved"] {
  const out: MoveItem["saved"] = [], add = (name: string, v: unknown) => { if (v !== undefined && v !== null && v !== "") out.push({ name, value: plain(v) }); };
  if (isEntity(r)) for (const [k, v] of Object.entries(r.attributes ?? {})) add(k.replace(/_/g, " "), v);
  if (isMemory(r)) add("key", r.key);
  for (const s of r.provenance?.sources ?? []) {
    const { kind: _k, id: _i, chunk: _c, hash: _h, ...rest } = s as unknown as Record<string, unknown>;
    add("source", Object.values(rest).filter((v) => v !== null && v !== undefined && v !== "").map(plain).join(", "));
  }
  for (const [k, v] of Object.entries(r.extensions ?? {})) if (!k.startsWith("dev.contextfederation/")) add(k, v);
  return out;
}

const describe = (r: AnyRecord): MoveItem => ({ id: r.id, what: isMemory(r) ? "memory" : isEntity(r) ? "subject" : "link", text: text(r),
  detail: (isMemory(r) ? r.detail : isEntity(r) ? r.description : null) ?? null, aliases: isEntity(r) ? r.aliases ?? [] : [], saved: alsoSaved(r) });

/** One person's view of their spaces and tools at one moment. */
class View {
  readonly access: Access;
  readonly policy: Policy;
  private readonly users;
  private readonly userIds: string[];
  private readonly labels: Map<string, string>;
  private readonly tools: { name: string; sees: Set<string> }[];
  private readonly digests = new Map<string, string>();
  private readonly invites = new Map<string, string[]>();
  private readonly emails = new Map<string, string | undefined>();

  constructor(private readonly cf: CF, private readonly user: string, tools: Tool[] = []) {
    this.access = new Access(cf.store, webConnection(cf, user));
    this.users = cf.store.users();
    this.userIds = this.users.map((u) => u.id);
    this.labels = new Map(this.users.map((u) => [u.id, u.label]));
    this.policy = new Policy(cf.store, this.access, { user, person: true }, this.userIds);
    this.tools = tools.map((t) => ({ name: t.name, sees: new Access(cf.store, { ...this.access.conn, granted: t.granted }).readable }));
  }

  read(ids: string[]): AnyRecord[] {
    // Yourself stays where you are: nothing to ask about.
    return [...new Set(ids)].filter((id) => /^(ent|mem|lnk)_/.test(id) && !this.policy.isSelf(id)).map((id) => this.cf.store.get(id))
      .filter((r): r is AnyRecord => !!r && this.access.readable.has(r.space) && isCurrent(r as Memory));
  }

  personal = (space: string) => this.access.root(space).kind === "personal";
  people(set: Iterable<string>): People {
    const names = [...set].filter((u) => u !== this.user).map((u) => this.labels.get(u) ?? u).sort((a, b) => a.localeCompare(b));
    return { count: names.length, names: names.slice(0, NAMES) };
  }
  audience = (space: string) => this.access.audience(space, this.userIds);

  /** Emails invited to a space and not in it yet, counting the spaces above whose members it takes. */
  private invitedTo(space: string): string[] {
    const known = this.invites.get(space);
    if (known) return known;
    const out = new Set<string>();
    if (!this.personal(space)) for (let s = this.access.byId.get(space); s; s = s.inherit_members && s.parent ? this.access.byId.get(s.parent) : undefined)
      for (const i of pendingSpaceInvites(this.cf, this.access.path(s.id))) out.add(i.email.toLowerCase());
    if (out.size) for (const u of this.audience(space)) {
      if (!this.emails.has(u)) this.emails.set(u, primaryEmail(this.cf, u)?.toLowerCase());
      out.delete(this.emails.get(u) ?? "");
    }
    const list = [...out].sort();
    this.invites.set(space, list);
    return list;
  }

  /** Everything about a record that a move would show others, or that decides what happens to it; not how often it helped. */
  private digest(r: AnyRecord): string {
    let d = this.digests.get(r.id);
    if (!d) { const { usage: _u, updated_at: _a, ...rest } = r as Memory; this.digests.set(r.id, d = sha(rest)); }
    return d;
  }

  /** Why not, naming the owners who could. */
  private why(refuse: string, space: string): string {
    const path = this.access.path(space), owners = this.people([...this.audience(space)].filter((u) => this.access.role(u, space) === "owner")).names;
    return owners.length && owners.length <= 3 ? refuse.replace(`owner of ${path}`, `owner of ${path} (${owners.join(", ")})`) : refuse;
  }

  /** What moving these to one space would mean. `stuck`: the ids that can't go there. */
  destination(to: Space, records: AnyRecord[]): { dest: Destination; stuck: Set<string> } {
    const { access, policy } = this;
    const after = this.audience(to.id), invited = this.invitedTo(to.id), newlyInvited = new Set<string>();
    const more = new Set<string>(), fewer = new Set<string>(), writers = new Set<string>(), stays: Stay[] = [], stuck = new Set<string>(), lose = new Set<string>(), facts: unknown[] = [];
    const sources = new Set<string>(), subjects: string[] = [];
    let moves = 0, here = 0, memories = 0, memories_here = 0, in_force = 0, wait = 0, one_way = 0;
    for (const rec of records) {
      if (rec.space === to.id) { here++; if (isMemory(rec)) memories_here++; continue; }
      const plan = access.writable.has(rec.space) ? policy.planMove(rec, to) : { refuse: `You can read ${access.path(rec.space)}, but not change what is in it.` };
      if (plan.refuse !== undefined) {
        stuck.add(rec.id); facts.push([rec.id, this.digest(rec), "stays"]);
        if (stays.length < STAYS) stays.push({ id: rec.id, text: text(rec), why: this.why(plan.refuse, rec.space) });
        continue;
      }
      moves++;
      if (isMemory(rec)) memories++; else if (isEntity(rec)) subjects.push(rec.id);
      sources.add(rec.space);
      const before = this.audience(rec.space), author = rec.provenance?.actor?.user, arrived = policy.arriving(rec, to);
      if (author && author !== this.user && before.has(author) && !after.has(author)) writers.add(author);
      if (isMemory(rec) && rec.kind === "rule" && to.kind === "shared") { if ((arrived as Memory).state === "confirmed") in_force++; else wait++; }
      if (policy.planMove(arrived, access.byId.get(rec.space)!).refuse !== undefined) one_way++;
      facts.push([rec.id, this.digest(rec), (arrived as Memory).state ?? ""]);
    }
    for (const s of sources) {
      const before = this.audience(s), had = new Set(this.invitedTo(s));
      for (const u of after) if (!before.has(u)) more.add(u);
      for (const u of before) if (!after.has(u)) fewer.add(u);
      for (const e of invited) if (!had.has(e)) newlyInvited.add(e);
      for (const t of this.tools) if (t.sees.has(s) && !t.sees.has(to.id)) lose.add(t.name);
    }
    const owners = wait ? [...after].filter((u) => access.role(u, to.id) === "owner") : [];
    return { stuck, dest: { path: access.path(to.id), name: access.called(to.id), moves, here, memories, memories_here, subjects, sees: this.people(after), more: this.people(more), fewer: this.people(fewer), writers: this.people(writers),
      invited: newlyInvited.size, rules: { in_force, wait, owners: this.people(owners).names, yours: owners.includes(this.user) }, tools_lose: [...lose].sort(), one_way, stay: stuck.size, stays,
      seen: sha([this.user, to.id, [...after].sort(), invited, facts]) } };
  }

  /** What belongs with the picked records and would stay behind: what personal memories are about, and what is known about a
   *  picked person or project. */
  offers(records: AnyRecord[]): Offer[] {
    const { access, cf } = this, picked = new Set(records.map((r) => r.id)), meId = cf.store.user(this.user)!.me, out = new Map<string, Offer>();
    const own = new Set([...access.writable].filter((s) => this.personal(s))), free = (r: AnyRecord | undefined): r is AnyRecord => !!r && !picked.has(r.id) && isCurrent(r as Memory) && own.has(r.space);
    for (const id of new Set(records.filter(isMemory).filter((m) => this.personal(m.space)).flatMap((m) => m.about))) {
      const e = id === meId ? undefined : cf.store.get(id) as Entity | undefined;
      if (free(e)) out.set(id, { ids: [id], what: "subject", label: e.label, type: e.type, texts: [], ticked: COMES_ALONG.has(e.type) });
      if (out.size === OFFERS) return [...out.values()];
    }
    const subjects = new Map(records.filter(isEntity).filter((e) => this.personal(e.space)).map((e) => [e.id, [] as Memory[]]));
    if (subjects.size) for (const m of cf.store.memories(own)) if (m.about[0] !== meId && free(m)) for (const id of new Set(m.about)) subjects.get(id)?.push(m);
    for (const e of records) {
      const about = subjects.get(e.id);
      if (about?.length) out.set(e.id, { ids: about.map((m) => m.id), what: "memories", label: (e as Entity).label, type: (e as Entity).type, texts: about.slice(0, TEXTS).map((m) => m.text), ticked: false });
      if (out.size === OFFERS) break;
    }
    return [...out.values()];
  }
}

/**
 * Every space this person can move these to, and what would happen there. `offer`: also what belongs with them, with what
 * is ticked from the start already counted in.
 */
export function lookAtMove(cf: CF, user: string, ids: string[], opts: { offer?: boolean; tools?: Tool[] } = {}): MoveLook {
  const view = new View(cf, user, opts.tools), { access } = view;
  let records = view.read(ids);
  const offers = opts.offer ? view.offers(records) : [];
  if (offers.length) records = [...records, ...view.read(offers.filter((o) => o.ticked).flatMap((o) => o.ids))];
  const spaces = [...access.writable].map((id) => view.destination(access.byId.get(id)!, records).dest)
    .sort((a, b) => Number(a.path.startsWith("~")) - Number(b.path.startsWith("~")) || byPlace(a.path, b.path));
  const memories = records.filter(isMemory).length;
  return { ids: records.map((r) => r.id), memories, others: records.length - memories,
           items: records.map(describe),
           from: [...new Set(records.map((r) => r.space))].map((s) => ({ path: access.path(s), others: view.people(view.audience(s)).count })).sort((a, b) => a.path.localeCompare(b.path)),
           offers, spaces };
}

/** What moving each of these to its space would mean, for the answers to moves that already wait (§8.1). Its `seen` binds
 *  an answer to what the page showed, and here also to who stops seeing them: an AI tool asked, not the person. */
export function moveOutcomes(cf: CF, user: string, moves: { ids: string[]; to: string }[], tools: Tool[] = []): { dest: Destination; items: MoveItem[] }[] {
  const view = new View(cf, user, tools);
  return moves.map(({ ids, to }) => {
    const records = view.read(ids), { dest } = view.destination(view.access.byPath(to)!, records);
    const now = [...new Set(records.map((r) => r.space))].sort().map((s) => [s, [...view.audience(s)].sort()]);
    return { dest: { ...dest, seen: sha([dest.seen, now]) }, items: records.map(describe) };
  });
}

/** One way back: what to send to POST /bulk to undo a move. `restore`: rules that were in force before it. */
export interface Undo { ids: string[]; move_to: string; seen: string; restore: string[] }
/**
 * Why nothing moved. `changed`: not what the page showed any more. `already`: they are there. `gone`: deleted or ended.
 * `accepted`: rules an owner (`by`) put in force there meanwhile. `refused`: not theirs to move.
 */
export interface NotMoved { changed: true; reason: "changed" | "already" | "gone" | "accepted" | "refused"; by: string[]; message: string }
export type MoveResult = NotMoved
  | { changed?: undefined; to: string; moved: number; memories: number; names: string[]; wait: number; owners: string[]; yours: boolean; stay: number; stays: Stay[]; undo: Undo[] };

/**
 * Moves records at once for the person who clicked. The ordinary `remember` call proposes, so a product's limits and every
 * rule of the tool apply; the moves that need a confirmation are then confirmed as this person, through the same path as
 * the review. All in one step: nothing changes unless `seen` still matches what the page showed.
 */
export async function moveNow(cf: CF, conn: Connection, b: { ids: string[]; move_to: string; seen: string; restore?: string[] }, tools: Tool[] = []): Promise<MoveResult> {
  const { user } = conn;
  const no = (reason: NotMoved["reason"], message: string, by: string[] = []): NotMoved => ({ changed: true, reason, by, message });
  const check = () => {
    const view = new View(cf, user, tools), records = view.read(b.ids), to = view.access.byPath(b.move_to);
    if (!records.length) return no("gone", "Those memories are gone.");
    if (to && records.every((r) => r.space === to.id)) return no("already", `Already in ${b.move_to}.`);
    const dest = to && view.access.writable.has(to.id) ? view.destination(to, records).dest : undefined;
    if (dest && !dest.moves && dest.stays.length) {
      const by = new Set(records.filter((r) => isConfirmedRule(r)).map((r) => r.provenance.confirmed_by?.user).filter((u): u is string => !!u && u !== user));
      return no(by.size && records.every((r) => isConfirmedRule(r)) ? "accepted" : "refused", `Nothing was moved. ${dest.stays[0].why}`, view.people(by).names);
    }
    return dest?.moves && dest.seen === b.seen ? { records, to: to!, dest } : no("changed", "Something changed since you looked, so nothing was moved. Check who will see it, then move it again.");
  };
  const early = check();
  if ("changed" in early) return early;
  return cf.decideNow(conn, { bulk: [{ select: { ids: b.ids }, max: b.ids.length, move_to: b.move_to }] }, (write): MoveResult => {
    // Again, now that nothing can happen in between: someone may have joined while a product's hook ran.
    const now = check();
    if ("changed" in now) return now;
    const { records, to, dest } = now, was = new Map(records.map((r) => [r.id, r]));
    const r = write(), group = (r as { bulk?: { review_group?: string }[] }).bulk?.[0]?.review_group;
    if (r.skipped.length) throw new CFError("invalid_input", String((r.skipped[0] as { message?: unknown }).message));
    if (group && !cf.confirm(user, group)) throw new CFError("conflict", "Nothing was moved. Reload the page and try again.");
    const moved = records.filter((x) => x.space !== to.id).map((x) => cf.store.get(x.id)!).filter((x) => x.space === to.id), ids = new Set(moved.map((x) => x.id));
    // Moving them by hand answers whatever this person's AI tools had asked about them: an old request must not take them
    // somewhere else later.
    for (const m of cf.store.pendingMoves()) if (m.by_user === user && ids.has(m.record)) cf.store.deletePendingMove(m.id);
    // Taking a move back also puts the person's own rules back in force: they were before, and it is their click again.
    if (to.kind === "personal") for (const id of new Set(b.restore)) if (ids.has(id) && (cf.store.get(id) as Memory).kind === "rule") cf.confirmMemory(user, id);

    return whatMoved(cf, user, [...was.values()], dest);
  });
}

/** What happened to these records (as they were before) and the way back, for the message after a move. */
function whatMoved(cf: CF, user: string, before: AnyRecord[], dest: Destination): Extract<MoveResult, { moved: number }> {
  const view = new View(cf, user), to = view.access.byPath(dest.path)!, was = new Map(before.filter((r) => r.space !== to.id).map((r) => [r.id, r]));
  const moved = [...was.keys()].map((id) => cf.store.get(id)).filter((x): x is AnyRecord => x?.space === to.id), origins = new Map<string, AnyRecord[]>();
  for (const x of moved) { const s = was.get(x.id)!.space; origins.set(s, [...(origins.get(s) ?? []), x]); }
  const undo = [...origins].flatMap(([space, recs]): Undo[] => {
    const from = view.access.byId.get(space)!, all = view.destination(from, recs), back = recs.filter((x) => !all.stuck.has(x.id));
    return back.length ? [{ ids: back.map((x) => x.id), move_to: all.dest.path, seen: all.stuck.size ? view.destination(from, back).dest.seen : all.dest.seen,
                            restore: back.filter((x) => isConfirmedRule(was.get(x.id)!) && (x as Memory).state === "proposed").map((x) => x.id) }] : [];
  });
  return { to: dest.path, moved: moved.length, memories: moved.filter(isMemory).length, names: moved.filter(isEntity).map((e) => e.label),
           wait: moved.filter((x) => isMemory(x) && x.kind === "rule" && to.kind === "shared" && x.state === "proposed").length,
           owners: dest.rules.owners, yours: dest.rules.yours, stay: dest.stay, stays: dest.stays, undo };
}

/** Confirms a waiting move, or those of a group except the ones the person unticked, which stay: only what the page listed
 *  (`shown`, by the ids of the moves and their records). Undefined when nothing moved. */
export function confirmMoves(cf: CF, user: string, id: string, shown: { move: string; id: string }[], except: string[], to: string): MoveResult | undefined {
  const kept = shown.filter((x) => except.includes(x.move) || except.includes(x.id)), going = shown.filter((x) => !kept.includes(x));
  const view = new View(cf, user), before = view.read(going.map((x) => x.id)), { dest } = view.destination(view.access.byPath(to)!, before);
  if (!cf.confirm(user, id, kept.map((x) => x.move), shown.map((x) => x.move))) return undefined;
  const stays = view.read(kept.map((x) => x.id)).map((r) => ({ id: r.id, text: text(r), why: "" }));
  return whatMoved(cf, user, before, { ...dest, stay: stays.length, stays: stays.slice(0, STAYS) });
}
