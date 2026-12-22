// Nothing is lost (spec §7.5, §8.1 "Bringing a memory back"): a person undoes an end or an edit, brings back what ended,
// or makes an earlier version count again. src/policy.ts decides who may; the page says first what else ends, who has to
// accept it and who would see it, and the click counts for exactly that (`seen`). An AI tool can't do any of this.
import { createHash } from "node:crypto";
import { Access } from "../access.js";
import type { CF } from "../cf.js";
import { ENDED_BY, ended, Policy, REPLACED_BY, untilOf } from "../policy.js";
import type { Connection, Memory } from "../types.js";
import { isCurrent, sameWords } from "../util.js";
import type { RememberIn } from "../write.js";
import { webConnection, writerLabel } from "./review.js";

/** The way back from what was just done: end the new one, or bring the earlier one back in place of `over`. */
export type Undo = { end: string } | { back: string; over?: string; seen: string };
type Named = { id: string; text: string };
/** What bringing a memory back would do. `ends`: what counts now and would end. `more`: who would see its words and can't
 *  now, by name (`to`: there). `waits`: only a suggestion, until this person (`yours`) or one of `owners` accepts it.
 *  `applies`: what a rule is for then, when that isn't what it is for now; empty: everything. `withdraws`: it is still in
 *  force, so only the suggestion to replace it goes. */
export interface Back { ends: Named[]; more: { count: number; names: string[] }; to: string; waits: boolean; yours: boolean; owners: string[]; applies?: string[]; withdraws?: true; seen: string }
/** The one with the same words that is there already. `by`: who suggested it, null for this person. */
export interface Same { id: string; by: string | null; owners: string[] }
export interface NoBack { code: "not_found" | "forbidden_space" | "conflict" | "already" | "waiting" | "suggested" | "changed"; why: string; same?: Same }
export type Brought = Back & { id: string; state: Memory["state"]; undo?: Undo };
/** The same, with what decides it: where and how it is saved. `inPlace`: the record itself is current again. */
interface Plan extends Back { m: Memory; space: string; head?: Memory; over?: Memory; about: string[]; scope: string[]; ending: Memory[]; inPlace: boolean }

const sha = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("base64url");
const named = (m: Memory): Named => ({ id: m.id, text: m.text });
const set = (xs: string[]) => JSON.stringify([...xs].sort());
const isNo = (x: object): x is NoBack => "why" in x;

/** Everything one person can read, past and present, to ask about several memories. */
export class Past {
  readonly access: Access;
  readonly policy: Policy;
  private readonly users: string[];
  readonly memories: Map<string, Memory>;
  private newer?: Map<string, Memory>;
  private alike?: ReturnType<typeof sameWords<Memory>>;
  private slots?: Map<string, Memory[]>;

  constructor(private readonly cf: CF, private readonly user: string) {
    this.users = cf.store.userIds();
    this.access = new Access(cf.store, webConnection(cf, user));
    this.policy = new Policy(cf.store, this.access, { user, person: true }, this.users);
    this.memories = new Map(cf.store.memories(this.access.readable).map((m) => [m.id, m]));
  }

  /** What replaced a memory: the one in force now, else the last one there was. A suggestion nobody accepted isn't one. */
  newest(m: Memory): Memory | undefined {
    if (!this.newer) {
      // From the best one back to all it came after, so that every memory is looked at once.
      const newer = this.newer = new Map<string, Memory>(), dropped = new Map<string, string[]>();
      for (const x of this.memories.values()) { const kept = x.extensions?.[REPLACED_BY]; if (typeof kept === "string") { const d = dropped.get(kept); if (d) d.push(x.id); else dropped.set(kept, [x.id]); } }
      const best = [...this.memories.values()].filter((x) => x.state === "confirmed" && (x.supersedes || dropped.has(x.id))).map((x) => ({ x, now: Number(isCurrent(x)) }))
        .sort((a, b) => b.now - a.now || b.x.created_at.localeCompare(a.x.created_at) || b.x.id.localeCompare(a.x.id));
      for (const { x } of best) for (const todo = [x]; todo.length;) {
        const n = todo.pop()!;
        for (const id of [n.supersedes, ...(dropped.get(n.id) ?? [])]) {
          const p = id ? this.memories.get(id) : undefined;
          if (p && p.id !== x.id && !newer.has(p.id)) { newer.set(p.id, x); todo.push(p); }
        }
      }
    }
    return this.newer.get(m.id);
  }

  /** What holds the place of this one now (§4.3.2), such as the current status of the same project. */
  private holders(m: Memory): Memory[] {
    const slot = (x: Memory) => `${x.space}|${x.kind}|${x.about[0]}|${x.key ?? ""}`;
    if (!this.slots) {
      this.slots = new Map();
      for (const x of this.memories.values()) if (["status", "handoff", "fact"].includes(x.kind) && x.state === "confirmed" && isCurrent(x)) { const k = slot(x), there = this.slots.get(k); if (there) there.push(x); else this.slots.set(k, [x]); }
    }
    return this.policy.holders(m, this.slots.get(slot(m)) ?? []);
  }

  private people(more: string[]) {
    const names = more.map((u) => this.cf.store.user(u)?.label ?? u).sort((a, b) => a.localeCompare(b));
    return { count: names.length, names: names.slice(0, 20) };
  }
  /** Who can accept a suggestion there, by name. */
  owners = (space: string) => this.people([...this.access.audience(space, this.users)].filter((u) => this.access.role(u, space) === "owner")).names;

  /** What bringing this one back means, or why it can't. `over`: the memory the person is looking at, which this is an
   *  earlier version of; else what counts now is looked up. */
  look(id: string, over?: string): Plan | NoBack {
    const m = this.memories.get(id), { access } = this;
    if (!m) return { code: "not_found", why: "That memory is gone." };
    let head: Memory | undefined;
    if (over !== undefined) {
      head = this.memories.get(over);
      const older = new Set<string>();
      for (let x = head; x && !older.has(x.id); x = x.supersedes ? this.memories.get(x.supersedes) : undefined) older.add(x.id);
      if (!head || !isCurrent(head) || head.id === m.id || !older.has(m.id)) return { code: "changed", why: "This changed since you looked, so nothing was done. Look at it again first." };
      if (head.state === "proposed" && this.cf.mayDecide(this.user, head, access)) return { code: "waiting", why: "This waits for your answer. Accept it or dismiss it first." };
    } else if (!isCurrent(m)) head = this.newest(m);
    // The one before is in force still: only the suggestion to replace it goes.
    const withdraws = isCurrent(m) && head?.state === "proposed";
    if (!withdraws && (isCurrent(m) || !m.valid_to)) return { code: "already", why: "It's already back." };
    const now = head && isCurrent(head) ? head : undefined, space = now?.space ?? m.space;
    // What it is about and for, as far as that is there still. What this person can't see stays in the space that had it, and goes to no other.
    const kept = (ids: string[], there: string[] = []) => ids.filter((x) => { const e = this.cf.store.get(x); return !!e && isCurrent(e as Memory) && (space === m.space || access.readable.has(e.space) || there.includes(x)); });
    const scope = kept(m.scope, now?.scope), about = kept(m.about, now?.about);
    if (!about.length) about.push(...(now?.about.length ? now.about : [this.cf.store.user(this.user)!.me]));
    const may = this.policy.bringBack(m, space, scope, withdraws ? undefined : now);
    if (may.refuse !== undefined) return { code: may.code, why: may.refuse };
    const waits = !withdraws && may.waits;
    if (!withdraws) {
      // Never next to one that says the same, and never through it: what waits is answered where all of it is shown.
      this.alike ??= sameWords([...this.memories.values()].filter((o) => isCurrent(o)));
      const same = this.alike({ ...m, space }).filter((o) => o.id !== m.id && JSON.stringify(o.about) === JSON.stringify(about) && set(o.scope) === set(scope));
      const there = same.find((o) => o.state === "confirmed" && (o.id !== now?.id || (o.detail ?? null) === (m.detail ?? null)));
      if (there) return { code: "already", why: "You already have this memory.", same: { id: there.id, by: null, owners: [] } };
      const asked = same.find((o) => o.state === "proposed" && (o.detail ?? null) === (m.detail ?? null));
      const mine = !!asked && this.cf.mayDecide(this.user, asked, access);
      if (asked && (mine || waits)) return { code: mine ? "waiting" : "suggested", why: mine ? "The same words wait for your answer already." : "This is suggested already.",
        same: { id: asked.id, by: asked.provenance.actor.user === this.user ? null : writerLabel(this.cf, access, asked), owners: mine ? [] : this.owners(space) } };
    }
    // A suggestion ends nothing until it is accepted. It only takes the place of one that waited itself.
    const ending = withdraws ? [] : waits ? (now?.state === "proposed" ? [now] : [])
      : [...(now ? [now] : []), ...this.holders({ ...m, space, about, scope }).filter((o) => o.id !== now?.id)];
    // As it was, in its own place: nothing newer is there, and it needs nobody's yes that it hadn't before.
    const inPlace = !withdraws && !head && !ending.length && waits === (m.state === "proposed");
    const before = access.audience(m.space, this.users), more = space === m.space || withdraws ? [] : [...access.audience(space, this.users)].filter((u) => !before.has(u)).sort();
    const other = m.kind === "rule" && !withdraws && set(scope) !== set((now ?? m).scope), yours = waits && this.cf.mayDecide(this.user, { ...m, space, provenance: { ...m.provenance, sources: space === m.space ? m.provenance.sources : [] } }, access);
    return { m, space, head, over: now, about, scope, ending, inPlace, ends: ending.map(named), more: this.people(more), to: access.path(space), waits, yours, owners: waits ? this.owners(space) : [],
      ...(other ? { applies: scope.map((x) => access.label(x) ?? "") } : {}), ...(withdraws ? { withdraws: true as const } : {}),
      seen: sha([m.id, m.kind, m.text, m.detail ?? null, about, scope, m.key ?? null, m.state, m.valid_to ?? null, over ?? null, ending.map((x) => [x.id, x.text]), head?.id ?? null, space, waits, withdraws, inPlace, more]) };
  }

  /** The same, for a page. */
  offer(id: string, over?: string): Back | NoBack {
    const x = this.look(id, over);
    return isNo(x) ? x : shown(x);
  }

  /** Undefined when it would not put things back as they were. */
  undo(id: string, over?: string): Undo | undefined {
    const x = this.look(id, over);
    return isNo(x) || (x.waits && x.over?.state === "confirmed") ? undefined : { back: id, ...(over ? { over } : {}), seen: x.seen };
  }
}
const shown = ({ m: _m, space: _s, head: _h, over: _o, about: _a, scope: _c, ending: _e, inPlace: _p, ...back }: Plan): Back => back;

/** The way back from an edit: `made` is what it saved. Undefined when it can't be undone by this person. */
export function undoEdit(cf: CF, user: string, old: string, made: { id: string; created: boolean }): Undo | undefined {
  const was = cf.store.get(old) as Memory | undefined;
  if (!was || made.id === old) return undefined;
  // A suggestion next to a rule in force: taking it back is enough.
  if (isCurrent(was)) return made.created ? { end: made.id } : undefined;
  return new Past(cf, user).undo(old, made.created ? made.id : undefined);
}

/** Brings a memory back as the person who clicked, when everything is still as the page showed it. */
export async function bringBack(cf: CF, conn: Connection, id: string, b: { over?: string; seen: string }): Promise<Brought | NoBack> {
  const { user } = conn;
  const check = () => {
    const past = new Past(cf, user), x = past.look(id, b.over);
    return isNo(x) ? x : x.seen === b.seen ? { ...x, policy: past.policy } : { code: "changed" as const, why: "Something changed since you looked, so nothing was done. Look at it again first." };
  };
  const plan = check();
  if (isNo(plan)) return plan;
  const result = (x: Plan & { policy?: Policy }, at: string, undo?: Undo): Brought => { const { policy: _p, ...rest } = x; return { ...shown(rest), id: at, state: (cf.store.get(at) as Memory).state, undo }; };
  // Nothing is saved, so no limit of a plan applies.
  if (plan.withdraws) {
    cf.store.tx(() => cf.store.put("memory", ended(plan.over!, undefined, conn)));
    return result(plan, id, new Past(cf, user).undo(plan.over!.id));
  }
  // As a `remember` call, for a product's limits: it counts like any other memory.
  const { m, about, scope, to, head, ending } = plan, until = untilOf(m), supersedes = plan.over?.id ?? ending[0]?.id ?? head?.id ?? m.id;
  const args = { memories: [{ kind: m.kind, text: m.text, ...(m.detail ? { detail: m.detail } : {}), ...(m.key ? { key: m.key } : {}), about, scope, space: to, supersedes, ...(until ? { valid_to: until } : {}) }] } as RememberIn;
  return cf.decideNow(conn, args, (): Brought | NoBack => {
    const now = check();
    if (isNo(now)) return now;
    if (now.inPlace) { now.policy.reopen(now.m); return result(now, id, { end: id }); }
    const made = now.policy.again(now.m, { space: now.space, about: now.about, scope: now.scope, supersedes, waits: now.waits, ends: now.ending }, conn.client);
    // One tap can't put back several.
    return result(now, made.id, now.ending.length > 1 ? undefined : now.ending.length ? new Past(cf, user).undo(now.ending[0].id, made.id) : { end: made.id });
  });
}

/** Ends several memories at once. What this person may not end stays, with the reasons. */
export function endSeveral(cf: CF, user: string, ids: string[]): { ended: string[]; left: { count: number; reasons: string[] } } {
  const { access, policy } = new Past(cf, user), out: string[] = [], reasons = new Set<string>(), all = [...new Set(ids)];
  cf.store.tx(() => {
    for (const id of all) {
      const m = id.startsWith("mem_") ? cf.store.get(id) as Memory | undefined : undefined;
      if (!m || !access.readable.has(m.space) || !isCurrent(m)) continue;                       // gone already: nothing to say
      const no = access.writable.has(m.space) ? policy.retireRecordRefusal(m) : `You can't change things in ${access.path(m.space)}.`;
      if (no) { reasons.add(no); continue; }
      cf.store.put("memory", ended(m, undefined, { user, client: "web" })); out.push(id);
    }
  });
  return { ended: out, left: { count: all.length - out.length, reasons: [...reasons].slice(0, 3) } };
}

/** "Undo" for those, and for the duplicate that ended when the other one was kept: each is current again exactly as it was.
 *  Only what this person ended here, and only where that needs nobody's yes. What something newer took the place of stays. */
export async function putBack(cf: CF, conn: Connection, ids: string[]): Promise<number> {
  const { user } = conn;
  const mine = () => {
    const past = new Past(cf, user);
    return { past, them: [...new Set(ids)].flatMap((id) => {
      const m = past.memories.get(id), by = m?.extensions?.[ENDED_BY] as { user?: string; client?: string } | undefined;
      if (!m || isCurrent(m) || by?.user !== user || by.client !== "web") return [];
      if (typeof m.extensions?.[REPLACED_BY] !== "string") { const x = past.look(id); return !isNo(x) && x.inPlace ? [m] : []; }
      const may = past.policy.bringBack(m, m.space, m.scope);
      return may.refuse === undefined && may.waits === (m.state === "proposed") ? [m] : [];
    }) };
  };
  const asked = mine();
  if (!asked.them.length) return 0;
  // As a `remember` call, for a product's limits.
  const args = { memories: asked.them.map((m) => ({ kind: m.kind, text: m.text, about: m.about, scope: m.scope, space: asked.past.access.path(m.space), supersedes: m.id })) } as RememberIn;
  return cf.decideNow(conn, args, () => { const now = mine(); for (const m of now.them) now.past.policy.reopen(m); return now.them.length; });
}
