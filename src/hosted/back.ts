// Nothing is lost (spec §7.5, §8.1 "Bringing a memory back"): a person undoes an end or an edit, brings back what ended,
// or makes an earlier version count again. src/policy.ts decides who may; the page says first what else ends, who has to
// accept it and who would see it, and the click counts for exactly that (`seen`). An AI tool can't do any of this.
import { createHash } from "node:crypto";
import { Access } from "../access.js";
import type { CF } from "../cf.js";
import { ended, Policy, REPLACED_BY, untilOf } from "../policy.js";
import { CFError, type Connection, type Memory } from "../types.js";
import { isCurrent, normText } from "../util.js";
import type { RememberIn } from "../write.js";
import { webConnection } from "./review.js";

/** The way back from what was just done: end the new one, or bring the earlier one back in place of `over`. */
export type Undo = { end: string } | { back: string; over?: string; seen: string };
type Named = { id: string; text: string };
/** What bringing a memory back would do. `ends`: what counts now and would end. `more`: who would see its words and can't
 *  now, by name (`to`: there). `waits`: only a suggestion, until one of `owners` accepts it. `withdraws`: it is still in
 *  force, so only the suggestion to replace it goes. */
export interface Back { ends: Named[]; more: { count: number; names: string[] }; to: string; waits: boolean; owners: string[]; withdraws?: true; seen: string }
export interface NoBack { code: "not_found" | "forbidden_space" | "conflict" | "already" | "waiting" | "changed"; why: string }
export type Brought = Back & { id: string; state: Memory["state"]; undo?: Undo };

const sha = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("base64url");
const named = (m: Memory): Named => ({ id: m.id, text: m.text });
const same = (a: Memory, b: Memory) => a.kind === b.kind && normText(a.text) === normText(b.text) && (a.detail ?? null) === (b.detail ?? null)
  && JSON.stringify(a.about) === JSON.stringify(b.about) && JSON.stringify([...a.scope].sort()) === JSON.stringify([...b.scope].sort());
const isNo = (x: object): x is NoBack => "why" in x;

/** Everything one person can read, past and present, to ask about several memories. */
export class Past {
  readonly access: Access;
  readonly policy: Policy;
  private readonly users: string[];
  private readonly byId: Map<string, Memory>;
  private readonly after = new Map<string, Memory[]>();

  constructor(private readonly cf: CF, private readonly user: string) {
    this.users = cf.store.userIds();
    this.access = new Access(cf.store, webConnection(cf, user));
    this.policy = new Policy(cf.store, this.access, { user, person: true }, this.users);
    this.byId = new Map(cf.store.memories(this.access.readable).map((m) => [m.id, m]));
    const follow = (id: unknown, m: Memory | undefined) => { if (typeof id === "string" && m) this.after.set(id, [...(this.after.get(id) ?? []), m]); };
    for (const m of this.byId.values()) { follow(m.supersedes, m); follow(m.id, this.byId.get(String(m.extensions?.[REPLACED_BY]))); }
  }

  /** What replaced a memory: the one in force now, else the last one there was. A suggestion nobody accepted isn't one. */
  newest(m: Memory): Memory | undefined {
    const seen = new Set([m.id]), found: Memory[] = [], todo = [m];
    for (let x = todo.pop(); x; x = todo.pop()) for (const n of this.after.get(x.id) ?? []) if (!seen.has(n.id)) { seen.add(n.id); todo.push(n); if (n.state === "confirmed") found.push(n); }
    return found.sort((a, b) => Number(isCurrent(b)) - Number(isCurrent(a)) || b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))[0];
  }

  private people(more: string[]) {
    const names = more.map((u) => this.cf.store.user(u)?.label ?? u).sort((a, b) => a.localeCompare(b));
    return { count: names.length, names: names.slice(0, 20) };
  }

  /** What bringing this one back means, or why it can't. `over`: the memory the person is looking at, which this is an
   *  earlier version of; else what counts now is looked up. */
  look(id: string, over?: string): (Back & { m: Memory; to_id: string; head?: Memory }) | NoBack {
    const m = this.byId.get(id), { access } = this;
    if (!m) return { code: "not_found", why: "That memory is gone." };
    let head: Memory | undefined;
    if (over !== undefined) {
      head = this.byId.get(over);
      const older = new Set<string>();
      for (let x = head; x && !older.has(x.id); x = x.supersedes ? this.byId.get(x.supersedes) : undefined) older.add(x.id);
      if (!head || !isCurrent(head) || head.id === m.id || !older.has(m.id)) return { code: "changed", why: "This changed since you looked, so nothing was done. Look at it again first." };
      if (head.state === "proposed" && this.cf.mayDecide(this.user, head, access)) return { code: "waiting", why: "This waits for your answer. Accept it or dismiss it first." };
    } else if (!isCurrent(m)) head = this.newest(m);
    // The one before is in force still: only the suggestion to replace it goes.
    const withdraws = isCurrent(m) && head?.state === "proposed";
    if (!withdraws && (isCurrent(m) || !m.valid_to)) return { code: "already", why: "It's already back." };
    const now = head && isCurrent(head) ? head : undefined, space = now?.space ?? m.space;
    const may = this.policy.bringBack(m, space, withdraws ? undefined : now);
    if (may.refuse !== undefined) return { code: may.code, why: may.refuse };
    const twin = withdraws ? undefined : [...this.byId.values()].find((o) => o.space === space && isCurrent(o) && o.state === "confirmed" && same(o, m));
    if (twin && (!now || twin.id === now.id)) return { code: "already", why: "The same memory is there already." };
    const waits = !withdraws && (may.waits || (m.state === "proposed" && !now));
    const ends = withdraws ? [] : may.waits ? (now?.state === "proposed" ? [now] : [])
      : [...(now ? [now] : []), ...this.policy.holders({ ...m, space }, [...this.byId.values()].filter((o) => o.space === space)).filter((o) => o.id !== now?.id)];
    const before = access.audience(m.space, this.users), more = space === m.space || withdraws ? [] : [...access.audience(space, this.users)].filter((u) => !before.has(u)).sort();
    const owners = waits ? [...access.audience(space, this.users)].filter((u) => access.role(u, space) === "owner") : [];
    return { m, to_id: space, head, ends: ends.map(named), more: this.people(more), to: access.path(space), waits, owners: this.people(owners).names, ...(withdraws ? { withdraws: true as const } : {}),
      seen: sha([m.id, m.kind, m.text, m.detail ?? null, m.about, m.scope, m.key ?? null, m.state, m.valid_to ?? null, over ?? null, ends.map((x) => [x.id, x.text]), head?.id ?? null, space, waits, withdraws, more]) };
  }

  /** The same, for a page. */
  offer(id: string, over?: string): Back | NoBack {
    const x = this.look(id, over);
    if (isNo(x)) return x;
    const { m: _m, to_id: _t, head: _h, ...back } = x;
    return back;
  }

  undo(id: string, over?: string): Undo | undefined {
    const x = this.look(id, over);
    return isNo(x) ? undefined : { back: id, ...(over ? { over } : {}), seen: x.seen };
  }
}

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
    return isNo(x) ? x : x.seen === b.seen ? { ...x, past } : { code: "changed" as const, why: "Something changed since you looked, so nothing was done. Look at it again first." };
  };
  const early = check();
  if (isNo(early)) return early;
  const { m, head, to } = early, over = head && isCurrent(head) ? head : undefined;
  const result = (x: typeof early, at: string, undo?: Undo): Brought => {
    const { m: _m, to_id: _t, head: _h, past: _p, ...back } = x;
    return { ...back, id: at, state: (cf.store.get(at) as Memory).state, undo };
  };
  // Nothing is saved, so no limit of a plan applies.
  if (early.withdraws) {
    cf.store.tx(() => cf.store.put("memory", ended(over!)));
    return result(early, m.id, new Past(cf, user).undo(over!.id));
  }
  // What the new version says, as a `remember` call: a product's limits see it like any other memory.
  const next = over ?? (head?.space === early.to_id ? head : cf.store.get(early.ends[0]?.id ?? m.id) as Memory);
  const alive = (x: string) => { const e = cf.store.get(x); return !!e && isCurrent(e as Memory) && (early.past.access.readable.has(e.space) || next.about.includes(x) || next.scope.includes(x)); };
  const about = m.about.filter(alive), until = untilOf(m);
  const args: RememberIn = { memories: [{ kind: m.kind, text: m.text, ...(m.detail ? { detail: m.detail } : {}), ...(m.key ? { key: m.key } : {}), about: about.length ? about : next.about.length ? next.about : ["me"],
    scope: m.scope.filter(alive), space: to, supersedes: next.id, ...(until ? { valid_to: until } : {}) }] } as RememberIn;
  return cf.decideNow(conn, args, (write): Brought | NoBack => {
    const now = check();
    if (isNo(now)) return now;
    // As it was, in its own place: nothing newer is there, and it needs nobody's yes that it hadn't before.
    if (!head && !now.ends.length && (!now.waits || m.state === "proposed")) {
      now.past.policy.reopen(m);
      return result(now, m.id, { end: m.id });
    }
    const r = write(), skipped = r.skipped[0] as { code?: string; message?: string } | undefined;
    if (skipped) throw new CFError("invalid_input", String(skipped.message));
    const made = (r.created[0] ?? r.merged[0]) as { id: string }, fresh = cf.store.get(made.id) as Memory;
    // Its sources come along where they were readable already.
    if (r.created.length && fresh.space === m.space && m.provenance.sources.length) cf.store.put("memory", { ...fresh, provenance: { ...fresh.provenance, sources: m.provenance.sources } });
    // A suggestion that this one rewords isn't asked about any more.
    if (over?.state === "proposed" && isCurrent(cf.store.get(over.id) as Memory)) cf.store.put("memory", ended(cf.store.get(over.id) as Memory));
    const last = over ?? (now.ends[0] ? cf.store.get(now.ends[0].id) as Memory : undefined), linked = (cf.store.get(made.id) as Memory).supersedes === last?.id;
    return result(now, made.id, last && !isCurrent(cf.store.get(last.id) as Memory) ? new Past(cf, user).undo(last.id, linked && r.created.length ? made.id : undefined) : r.created.length ? { end: made.id } : undefined);
  });
}
