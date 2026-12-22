// Moving things by hand in the web app (spec §4.7.4, §8.1 "A move made by hand"): what each space would mean for them,
// and the move itself, proposed and confirmed in one request. The person's click counts as the confirmation because the
// page named who would see them; `seen` ties the click to exactly that, so when more people joined or something changed
// since, nothing moves and the page asks again. src/policy.ts decides everything here; this file only describes it.
// Reached from the web app's own session, never over MCP.
import { createHash } from "node:crypto";
import { Access } from "../access.js";
import type { CF } from "../cf.js";
import { Policy } from "../policy.js";
import type { AnyRecord, Entity, Memory } from "../types.js";
import { isConfirmedRule } from "../types.js";
import { isCurrent } from "../util.js";
import { pendingSpaceInvites } from "./accounts.js";
import { webConnection } from "./review.js";
import { primaryEmail } from "./signin.js";

/** A connected AI tool: its name for people, and the spaces it was given. */
export interface Tool { name: string; granted: string[] }
/** Some people: how many, and the first few by name. */
interface People { count: number; names: string[] }

export interface Destination {
  path: string;
  /** How many would move there, and how many are there already. */
  moves: number; here: number;
  /** Everyone else who sees this space; `more` of them don't see all of these yet; `fewer` stop seeing some. */
  sees: People; more: People; fewer: People;
  /** Invited to the space and not joined yet. */
  invited: number;
  /** Rules among them that a shared space's tools follow at once, or that wait for an owner (named). */
  rules: { in_force: number; wait: number; owners: string[]; yours: boolean };
  /** The person's AI tools that would stop seeing some of them. */
  tools_lose: string[];
  /** How many this person couldn't take back out by themselves. */
  one_way: number;
  /** What can't move there, and why. */
  stays: { id: string; text: string; why: string }[];
  /** What the person is looking at, to send back with the move. */
  seen: string;
}
export interface Offer { ids: string[]; what: "subject" | "memories"; label: string; type: string; texts: string[]; ticked: boolean }
/** `subjects`: the people and projects among them, with everything about them that others would read;
 *  `notes`: the longer text some memories carry, which the lists don't show; `from`: the spaces they are in now. */
export interface MoveLook { ids: string[]; memories: number; others: number; subjects: { id: string; label: string; description: string | null; aliases: string[] }[]; notes: { text: string; detail: string }[]; from: string[]; offers: Offer[]; spaces: Destination[] }

const NAMES = 3, STAYS = 20, TEXTS = 50;
const text = (r: AnyRecord) => ("text" in r ? r.text : "label" in r && r.label ? r.label : "a link");
const isRule = (r: AnyRecord) => r.id.startsWith("mem_") && (r as Memory).kind === "rule";
const personal = (access: Access, space: string) => access.root(space).kind === "personal";

/** Emails invited to a space and not in it yet, counting the spaces above whose members it takes. */
function invitedTo(cf: CF, access: Access, space: string, audience: Set<string>): string[] {
  if (personal(access, space)) return [];
  const known = new Set([...audience].map((u) => primaryEmail(cf, u)?.toLowerCase()));
  const out = new Set<string>();
  for (let s = access.byId.get(space); s; s = s.inherit_members && s.parent ? access.byId.get(s.parent) : undefined)
    for (const i of pendingSpaceInvites(cf, access.path(s.id))) if (!known.has(i.email.toLowerCase())) out.add(i.email.toLowerCase());
  return [...out].sort();
}

/** What belongs with the picked records and would stay behind: what personal memories are about, and what is known about a
 *  picked person or project. People and memories are never picked for the person, only offered. */
function offersFor(cf: CF, user: string, access: Access, records: AnyRecord[]): Offer[] {
  const picked = new Set(records.map((r) => r.id)), meId = cf.store.user(user)!.me, out = new Map<string, Offer>();
  const free = (r: AnyRecord | undefined): r is AnyRecord => !!r && !picked.has(r.id) && isCurrent(r as Memory) && access.writable.has(r.space) && personal(access, r.space);
  for (const m of records as Memory[]) {
    if (!m.id.startsWith("mem_") || !personal(access, m.space)) continue;
    for (const id of m.about) {
      const e = cf.store.get(id) as Entity | undefined;
      if (id === meId || out.has(id) || !free(e as AnyRecord | undefined)) continue;
      out.set(id, { ids: [id], what: "subject", label: e!.label, type: e!.type, texts: [], ticked: e!.type !== "person" });
    }
  }
  for (const e of records as Entity[]) {
    if (!e.id.startsWith("ent_") || !personal(access, e.space)) continue;
    const about = (cf.store.memories(access.writable) as Memory[]).filter((m) => m.about.includes(e.id) && m.about[0] !== meId && free(m));
    if (about.length) out.set(e.id, { ids: about.map((m) => m.id), what: "memories", label: e.label, type: e.type, texts: about.slice(0, TEXTS).map((m) => m.text), ticked: false });
  }
  return [...out.values()].slice(0, 20);
}

/**
 * Every space this person can move these to, and what would happen there. `offer`: also what belongs with them, with what
 * is ticked from the start already counted in.
 */
export function lookAtMove(cf: CF, user: string, ids: string[], opts: { offer?: boolean; tools?: Tool[] } = {}): MoveLook {
  const access = new Access(cf.store, webConnection(cf, user));
  const users = cf.store.users(), userIds = users.map((u) => u.id);
  const policy = new Policy(cf.store, access, { user, person: true }, userIds);
  const read = (list: string[]) => [...new Set(list)].filter((id) => /^(ent|mem|lnk)_/.test(id)).map((id) => cf.store.get(id))
    .filter((r): r is AnyRecord => !!r && access.readable.has(r.space) && isCurrent(r as Memory));
  let records = read(ids);
  const offers = opts.offer ? offersFor(cf, user, access, records) : [];
  if (offers.length) records = read([...records.map((r) => r.id), ...offers.filter((o) => o.ticked).flatMap((o) => o.ids)]);

  const label = new Map(users.map((u) => [u.id, u.label]));
  const people = (set: Iterable<string>): People => {
    const names = [...set].filter((u) => u !== user).map((u) => label.get(u) ?? u).sort((a, b) => a.localeCompare(b));
    return { count: names.length, names: names.slice(0, NAMES) };
  };
  const tools = (opts.tools ?? []).map((t) => ({ name: t.name, sees: new Access(cf.store, { ...access.conn, granted: t.granted }).readable }));

  const spaces = [...access.writable].map((spaceId): Destination => {
    const to = access.byId.get(spaceId)!, after = access.audience(to.id, userIds), invited = invitedTo(cf, access, to.id, after);
    const more = new Set<string>(), fewer = new Set<string>(), stays: Destination["stays"] = [], lose = new Set<string>(), facts: unknown[] = [];
    let moves = 0, here = 0, in_force = 0, wait = 0, one_way = 0;
    for (const rec of records) {
      const fact = [rec.id, rec.space, createHash("sha256").update(JSON.stringify([text(rec), (rec as Memory).detail, (rec as Entity).description, (rec as Entity).aliases])).digest("base64url")];
      if (rec.space === to.id) { here++; continue; }
      const plan = access.writable.has(rec.space) ? policy.planMove(rec, to) : { refuse: `You can read ${access.path(rec.space)}, but not change what is in it.` };
      if (plan.refuse !== undefined) { stays.push({ id: rec.id, text: text(rec), why: plan.refuse }); facts.push([...fact, "stays"]); continue; }
      moves++;
      const before = access.audience(rec.space, userIds), arrived = policy.arriving(rec, to);
      for (const u of after) if (!before.has(u)) more.add(u);
      for (const u of before) if (!after.has(u)) fewer.add(u);
      if (isRule(rec) && to.kind === "shared") { if ((arrived as Memory).state === "confirmed") in_force++; else wait++; }
      if (policy.planMove(arrived, access.byId.get(rec.space)!).refuse !== undefined) one_way++;
      for (const t of tools) if (t.sees.has(rec.space) && !t.sees.has(to.id)) lose.add(t.name);
      facts.push([...fact, (arrived as Memory).state ?? ""]);
    }
    const owners = wait ? [...after].filter((u) => access.role(u, to.id) === "owner") : [];
    return { path: access.path(to.id), moves, here, sees: people(after), more: people(more), fewer: people(fewer), invited: invited.length,
             rules: { in_force, wait, owners: people(owners).names, yours: owners.includes(user) }, tools_lose: [...lose].sort(), one_way, stays: stays.slice(0, STAYS),
             seen: createHash("sha256").update(JSON.stringify([user, to.id, [...after].sort(), invited, facts])).digest("base64url") };
  }).sort((a, b) => Number(a.path.startsWith("~")) - Number(b.path.startsWith("~")) || a.path.localeCompare(b.path));
  return { ids: records.map((r) => r.id), memories: records.filter((r) => r.id.startsWith("mem_")).length, others: records.filter((r) => !r.id.startsWith("mem_")).length,
           subjects: (records as Entity[]).filter((r) => r.id.startsWith("ent_")).map((e) => ({ id: e.id, label: e.label, description: e.description ?? null, aliases: e.aliases ?? [] })),
           notes: (records as Memory[]).filter((r) => r.id.startsWith("mem_") && r.detail).map((m) => ({ text: m.text, detail: m.detail! })), from: [...new Set(records.map((r) => access.path(r.space)))].sort(), offers, spaces };
}

/** One way back: what to send to POST /bulk to undo a move. `restore`: rules that were in force before it. */
export interface Undo { ids: string[]; move_to: string; seen: string; restore: string[] }
export type MoveResult =
  | { changed: true; message: string }
  | { changed?: undefined; to: string; moved: number; memories: number; names: string[]; wait: number; owners: string[]; yours: boolean; stays: Destination["stays"]; undo: Undo[] };

/**
 * Moves records at once for the person who clicked. `run` is the ordinary `remember` call, so a product's limits and every
 * rule of the tool apply; the moves that need a confirmation are then confirmed as this person, through the same path as
 * the review. Nothing changes unless `seen` still matches what the page showed.
 */
export async function moveNow(cf: CF, user: string, b: { ids: string[]; move_to: string; seen: string; restore?: string[] }, tools: Tool[],
                              run: () => Promise<{ review_group?: string }>): Promise<MoveResult> {
  const changed: MoveResult = { changed: true, message: "Something changed since you looked, so nothing was moved. Check who will see it, then move it again." };
  const before = lookAtMove(cf, user, b.ids, { tools }), dest = before.spaces.find((s) => s.path === b.move_to);
  if (dest && !dest.moves && dest.stays.length) return { ...changed, message: `Nothing was moved. ${dest.stays[0].why}` };
  if (!dest || dest.seen !== b.seen || !dest.moves) return changed;
  const access = new Access(cf.store, webConnection(cf, user)), to = access.byPath(b.move_to)!;
  const was = new Map(before.ids.map((id) => [id, cf.store.get(id)!]));
  const { review_group: group } = await run();
  if (group) {
    // The tool call may have taken a moment: someone could have joined meanwhile.
    const now = new Access(cf.store, webConnection(cf, user)), users = cf.store.users().map((u) => u.id);
    const same = (a: Iterable<string>, c: Iterable<string>) => JSON.stringify([...a].sort()) === JSON.stringify([...c].sort());
    const then = access.audience(to.id, users), late = now.byId.has(to.id) ? now.audience(to.id, users) : new Set<string>();
    if (!same(then, late) || invitedTo(cf, now, to.id, late).length !== dest.invited) { cf.rejectMove(user, group); return changed; }
    if (!cf.confirm(user, group)) cf.rejectMove(user, group);
  }
  const moved = [...was.values()].filter((r) => r.space !== to.id && cf.store.get(r.id)?.space === to.id).map((r) => r.id);
  // Taking a move back also puts the person's own rules back in force: they were before, and it is their click again.
  if (to.kind === "personal") for (const id of b.restore ?? []) if (moved.includes(id)) cf.confirm(user, id);

  const origins = new Map<string, string[]>();
  for (const id of moved) { const s = access.path(was.get(id)!.space); origins.set(s, [...(origins.get(s) ?? []), id]); }
  const undo = [...origins].flatMap(([path, ids]): Undo[] => {
    const can = (l: string[]) => lookAtMove(cf, user, l).spaces.find((s) => s.path === path)!;
    const stuck = new Set(can(ids).stays.map((x) => x.id)), back = ids.filter((id) => !stuck.has(id));
    return back.length ? [{ ids: back, move_to: path, seen: can(back).seen,
                            restore: back.filter((id) => isConfirmedRule(was.get(id)!) && (cf.store.get(id) as Memory).state === "proposed") }] : [];
  });
  return { to: b.move_to, moved: moved.length, memories: moved.filter((id) => id.startsWith("mem_")).length,
           names: moved.filter((id) => id.startsWith("ent_")).map((id) => (cf.store.get(id) as Entity).label),
           wait: moved.filter((id) => { const r = cf.store.get(id)!; return isRule(r) && to.kind === "shared" && (r as Memory).state === "proposed"; }).length,
           owners: dest.rules.owners, yours: dest.rules.yours, stays: dest.stays, undo };
}
