// Who may change what in shared spaces (spec §4.7.4, §8.1). One place, used by every path that ends, deletes, replaces,
// moves, merges or splits a record, so a check can't be missing from one of them.
import type { Access } from "./access.js";
import type { Store } from "./store.js";
import type { AnyRecord, Connection, Entity, Memory, RecordType, Space } from "./types.js";
import { CFError, isConfirmedRule, PERSON_CLIENTS } from "./types.js";
import { isCurrent, newId, nowIso } from "./util.js";

/** Who is acting: `person` is true only when they act themselves (web app, review page, terminal), not through an AI
 *  tool, and never for the server's own drafting. */
export interface Who { user: string; person: boolean }
export const isPerson = (conn: Connection) => PERSON_CLIENTS.has(conn.client) && !conn.system_actor;
export const whoOf = (conn: Connection): Who => ({ user: conn.user, person: isPerson(conn) });

/** The record type of an id. Throws for anything else (a skill, a space): writing those as records would corrupt them. */
export function recordType(id: string): RecordType {
  const t = ({ ent_: "entity", mem_: "memory", lnk_: "link" } as Record<string, RecordType>)[id.slice(0, 4)];
  if (!t) throw new CFError("invalid_input", `"${id}" isn't an entity, memory or link.`);
  return t;
}

/** `widens`: more people would see it. `takes`: others would no longer see it. */
export type MovePlan = { refuse: string } | { refuse?: undefined; ask: boolean; widens: boolean; takes: boolean };

/** The end date of its own a record had before it was ended, for bringing it back. */
const WAS_UNTIL = "dev.contextfederation/was_until";
/** When a memory was last changed before it was ended: brought back, it has its old date and place in the list again. */
const WAS_UPDATED = "dev.contextfederation/was_updated";
/** Who ended it, and with what. */
export const ENDED_BY = "dev.contextfederation/ended_by";
/** Who brought an ended memory back, when, and when it had ended. */
export const REOPENED = "dev.contextfederation/reopened";

/** Why it ended, when nobody ended it by itself: its scope was deleted, or it was the duplicate of another. */
export const ENDED_REASON = "dev.contextfederation/ended_reason", REPLACED_BY = "dev.contextfederation/replaced_by";

/** The record, ended now. The one way to end a memory: it keeps what bringing it back needs. */
export const ended = <T extends AnyRecord>(r: T, now = nowIso(), by?: { user: string; client: string }): T =>
  ({ ...r, valid_to: now, updated_at: now, extensions: { ...r.extensions, ...(r.valid_to && r.valid_to > now ? { [WAS_UNTIL]: r.valid_to } : {}),
    ...(r.id.startsWith("mem_") ? { [WAS_UPDATED]: r.updated_at } : {}), ...(by ? { [ENDED_BY]: { user: by.user, client: by.client } } : {}) } });
/** The same record, current again as it was before `ended`. */
const unended = (m: Memory): Memory => {
  const { [WAS_UNTIL]: until, [WAS_UPDATED]: at, [ENDED_BY]: _by, [ENDED_REASON]: _why, [REPLACED_BY]: _for, ...extensions } = m.extensions ?? {};
  return { ...m, valid_to: typeof until === "string" ? until : null, updated_at: typeof at === "string" ? at : m.updated_at, extensions };
};
/** The end date an ended memory gets back: its own, when that is still ahead. */
export function untilOf(m: Memory): string | null {
  const until = m.extensions?.[WAS_UNTIL] ?? m.valid_to;
  return typeof until === "string" && until > nowIso() ? until : null;
}

export class Policy {
  private readonly users: string[];
  private guarding?: Map<string, Memory[]>;
  private selves?: Set<string>;

  constructor(private readonly store: Store, private readonly access: Access, private readonly who: Who, users?: string[]) {
    this.users = users ?? store.userIds();
  }

  private shared = (space: string) => this.access.byId.get(space)?.kind === "shared";
  private owns = (space: string) => this.access.role(this.who.user, space) === "owner";
  /** The space's path when this person may know it. */
  private name = (space: string) => (this.access.readable.has(space) || this.access.role(this.who.user, space) ? this.access.path(space) : "another shared space");

  /**
   * Why this actor may not end, delete, replace or move out a confirmed rule or skill of this space; undefined when
   * they may. AI tools never; in a shared space only a person who owns it.
   */
  retireRefusal(space: string, what: "rule" | "skill" = "rule"): string | undefined {
    const shared = this.shared(space), path = this.name(space);
    if (!this.who.person) {
      return what === "rule"
        ? `A confirmed rule can only be ended by the person${shared ? ` who owns the space it is in (${path})` : ""}, in the app${shared ? "" : " (or with `ctxfed end <id>` in local mode)"}. To change it, save the new rule with supersedes: it waits for ${shared ? "an owner's" : "their"} confirmation and replaces this one then.`
        : `A confirmed skill can only be ended or deleted by a person${shared ? ` who owns the space it is in (${path})` : ""}, in the app (Skills) or at the terminal. To change it, save a new version with save_skill: it waits for confirmation.`;
    }
    if (!shared || this.owns(space)) return undefined;
    return what === "rule"
      ? `Only an owner of ${path} can end, delete or move out its confirmed rules. Ask an owner, or change the rule's text: your version waits for an owner to confirm it.`
      : `Only an owner of ${path} can end or delete its confirmed skills. Ask an owner, or save a new version: it waits for an owner to confirm it.`;
  }

  /** Whether this is somebody themself ("me"): it stays in their Personal space, whoever asks (§4.7.4). */
  isSelf(id: string): boolean {
    return id.startsWith("ent_") && (this.selves ??= this.store.selves()).has(id);
  }

  /** retireRefusal for a record: confirmed rules, and the card that stands for a person, are held back. */
  retireRecordRefusal(rec: AnyRecord): string | undefined {
    if (this.isSelf(rec.id)) return "This stands for a person, so it can't be ended or deleted. Change what is saved about them instead.";
    return isConfirmedRule(rec) ? this.retireRefusal(rec.space) : undefined;
  }

  /** Current confirmed rules of shared spaces that are scoped to this entity, wherever they are. */
  guards(entity: string): Memory[] {
    if (!this.guarding) {
      this.guarding = new Map();
      for (const m of this.store.rules([...this.access.byId.values()].filter((s) => s.kind === "shared").map((s) => s.id))) {
        if (!isConfirmedRule(m) || !isCurrent(m)) continue;
        for (const e of m.scope) this.guarding.set(e, [...(this.guarding.get(e) ?? []), m]);
      }
    }
    return this.guarding.get(entity) ?? [];
  }

  /**
   * Whether this person may end, delete, merge away or move an entity although someone else's shared rules are scoped to
   * it: when the space it is in is theirs. Anyone who can read a thing can scope a rule of their own space to it, and that
   * must not lock its owner out. Those rules are never ended or re-scoped with it; at most they lose the reference.
   */
  ownsEntity(e: Entity): boolean {
    return this.who.person && this.owns(e.space);
  }

  /**
   * What moving `rec` to `to` needs (§4.7.4): refused with a reason, `ask` (a person confirms it in Review first) or
   * neither, so it happens at once.
   */
  planMove(rec: AnyRecord, to: Space): MovePlan {
    const { access, who } = this;
    recordType(rec.id);
    if (rec.space === to.id) return { ask: false, widens: false, takes: false };
    if (this.isSelf(rec.id)) return { refuse: "This stands for you, so it stays in Personal. What is saved about you can move." };
    if (isConfirmedRule(rec) && this.shared(rec.space)) {
      const r = this.retireRefusal(rec.space);
      if (r) return { refuse: who.person ? `Only an owner of ${this.name(rec.space)} can move its rules out.` : r };
    }
    const before = access.audience(rec.space, this.users), after = access.audience(to.id, this.users);
    const widens = [...after].some((u) => !before.has(u));
    const taken = [...before].some((u) => u !== who.user && !after.has(u));
    if (taken && this.shared(rec.space)) {
      const path = this.name(rec.space);
      const rules = rec.id.startsWith("ent_") ? this.guards(rec.id) : [];
      if (rules.length && !who.person) return { refuse: `Confirmed rules of ${this.name(rules[0].space)} apply to this, so an AI tool can't move it to where fewer people see it. An owner there would have to end or move those rules first.` };
      const other = this.owns(rec.space) ? undefined : rules.find((m) => !this.owns(m.space));
      if (other) return { refuse: `Confirmed rules of ${this.name(other.space)} apply to this. Only an owner there can move it to where fewer people see it.` };
      if (rec.provenance.actor.user !== who.user && !this.owns(rec.space))
        return { refuse: `Others in ${path} would no longer see this. ${rec.provenance.actor.user
          ? `Only the person who saved it or an owner of ${path} can move it out.`
          : `There's no record of who saved it, so only an owner of ${path} can move it out.`}` };
    }
    return { ask: widens || (taken && !who.person), widens, takes: taken };
  }

  /**
   * The record as it arrives in another space. A rule arriving in a shared space is in force there only when the person
   * moving it owns that space (moving it is their confirmation); otherwise it waits for an owner (§4.7.4).
   */
  arriving(rec: AnyRecord, to: Space): AnyRecord {
    const now = nowIso();
    const next = { ...rec, space: to.id, updated_at: now } as AnyRecord;
    if (rec.space === to.id || !this.shared(to.id) || !isConfirmedRule(rec)) return next;
    const mine = this.who.person && this.owns(to.id);
    return { ...next as Memory, state: mine ? "confirmed" : "proposed",
      provenance: { ...rec.provenance, confirmed_by: mine ? { kind: "human", via: "review_ui", at: now, user: this.who.user } : null } };
  }

  /** Puts the record in its new space. */
  move(rec: AnyRecord, to: Space): AnyRecord {
    const next = this.arriving(rec, to);
    this.store.put(recordType(rec.id), next);
    return next;
  }

  private edits = (space: string) => ["editor", "owner"].includes(this.access.role(this.who.user, space) ?? "");

  /**
   * What a memory replaces: the one it names, and when that one was itself a proposal that never took effect, also what
   * that was going to replace. Otherwise rewording a waiting replacement would leave the old rule in force beside it.
   */
  replaces(m: Memory): Memory[] {
    const out: Memory[] = [], seen = new Set([m.id]);
    for (let id = m.supersedes; id && !seen.has(id);) {
      seen.add(id);
      const o = this.store.get(id) as Memory | undefined;
      if (!o || (out.length && o.kind !== m.kind)) break;
      out.push(o);
      id = o.state === "proposed" ? o.supersedes : null;
    }
    // Confirming a rule in one space never ends a confirmed rule of another shared space.
    return out.filter((o) => isCurrent(o) && this.edits(o.space) && !this.retireRecordRefusal(o)
      && (!isConfirmedRule(o) || o.space === m.space || !this.shared(o.space)));
  }

  /**
   * Everything that ends when a person accepts this memory: what it replaces (§8.1), and what holds its slot now, such as
   * the status it follows (§4.3.2). `there`: the memories of its space, when the caller has them already.
   */
  ends(m: Memory, there?: Memory[]): Memory[] {
    const old = this.replaces(m);
    return [...old, ...this.holders(m, there).filter((o) => !old.some((x) => x.id === o.id))];
  }

  /** The memories in force that hold the slot of this one (§4.3.2): the current status of the same project, for one. */
  holders(m: Memory, there?: Memory[]): Memory[] {
    if (m.kind !== "status" && m.kind !== "handoff" && !(m.kind === "fact" && m.key)) return [];
    const same = (x: string[]) => JSON.stringify([...x].sort());
    return (there ?? this.store.memories([m.space])).filter((o) => o.id !== m.id && isCurrent(o) && o.state === "confirmed"
      && o.kind === m.kind && o.about[0] === m.about[0] && (o.key ?? null) === (m.key ?? null) && same(o.scope) === same(m.scope));
  }

  /** A person puts a waiting memory in force: it ends what it replaces, and takes its slot. */
  confirm(m: Memory): void {
    const now = nowIso(), old = this.ends(m);
    this.store.put("memory", { ...m, state: "confirmed", updated_at: now,
      provenance: { ...m.provenance, confirmed_by: { kind: "human", via: "review_ui", at: now, user: this.who.user } } });
    for (const o of old) this.store.put("memory", ended(o, now, { user: this.who.user, client: "review_ui" }));
  }

  /**
   * Takes this person's own confirmation back while nothing happened to the memory since: it waits again, and what it had
   * ended (`confirm` gave both the same moment) is current again. False when that is no longer possible, or not theirs.
   */
  unconfirm(m: Memory): boolean {
    const by = m.provenance.confirmed_by, at = by?.at;
    if (!this.who.person || m.state !== "confirmed" || !isCurrent(m) || !at || by?.via !== "review_ui" || by.user !== this.who.user || m.updated_at !== at
      || !this.edits(m.space) || this.retireRecordRefusal(m)) return false;
    const chain: Memory[] = [], seen = new Set([m.id]);
    for (let id = m.supersedes; id && !seen.has(id);) { seen.add(id); const o = this.store.get(id) as Memory | undefined; if (!o) break; chain.push(o); id = o.supersedes; }
    const slot = this.store.memories([m.space]).filter((o) => o.kind === m.kind && o.about[0] === m.about[0] && !seen.has(o.id));
    const ended = [...chain, ...slot].filter((o) => o.id !== m.id && o.valid_to === at && o.updated_at === at);
    if (ended.some((o) => !this.edits(o.space) || this.retireRecordRefusal(o))) return false;
    const now = nowIso();
    this.store.put("memory", { ...m, state: "proposed", updated_at: now, provenance: { ...m.provenance, confirmed_by: null } });
    for (const o of ended) this.store.put("memory", unended(o));
    return true;
  }

  /**
   * Whether this person may bring an earlier memory back (§8.1): `to` is the space it would count in, `scope` what it would
   * be for there, `over` the memory in force that it would replace. `waits`: it is only a suggestion then, because nobody had
   * accepted it when it ended, or because it is a rule of a space somebody else owns. An AI tool never may.
   */
  bringBack(m: Memory, to: string, scope: string[], over?: Memory): { refuse: string; code: "forbidden_space" | "conflict" } | { refuse?: undefined; waits: boolean } {
    if (!this.who.person) return { refuse: "Only a person can bring a memory back, in the app. Save it as a new one instead.", code: "conflict" };
    for (const s of [m.space, to]) if (!this.edits(s)) return { refuse: `You can't change things in ${this.name(s)}.`, code: "forbidden_space" };
    // With nothing left of what it was for, a rule would apply everywhere.
    if (m.kind === "rule" && (m.extensions?.[ENDED_REASON] === "scope_deleted" || (m.scope.length > 0 && !scope.length)))
      return { refuse: "What this rule was for is gone, so it can't come back. Add it again if you still want it.", code: "conflict" };
    const no = over && m.kind !== "rule" ? this.retireRecordRefusal(over) : undefined;
    if (no) return { refuse: no, code: "conflict" };
    return { waits: m.state === "proposed" || (m.kind === "rule" && this.shared(to) && !this.owns(to)) };
  }

  /** Puts an ended memory back as it was. One that waited waits again; a rule is in force by this person's own click. */
  reopen(m: Memory): void {
    const mine = isConfirmedRule(m) ? { provenance: { ...m.provenance, confirmed_by: this.click() } } : {}, back = unended(m);
    this.store.put("memory", { ...back, ...mine, valid_to: untilOf(m), extensions: { ...back.extensions, [REOPENED]: { at: nowIso(), user: this.who.user, ended_at: m.valid_to } } });
  }

  /**
   * Makes an earlier memory count again as a new one, next to its history. It does what the person was told and nothing else:
   * exactly `ends` ends, whatever else has the same words or waits. `waits` (above): only as a suggestion.
   */
  again(m: Memory, as: Pick<Memory, "space" | "about" | "scope" | "supersedes"> & { waits: boolean; ends: Memory[] }, client: string): Memory {
    const now = nowIso(), { waits, ends, ...place } = as, by = { user: this.who.user, client };
    const next: Memory = { id: newId("mem"), kind: m.kind, text: m.text, detail: m.detail ?? null, key: m.key ?? null, ...place, state: waits ? "proposed" : "confirmed",
      valid_from: null, valid_to: untilOf(m), usage: { helpful_count: 0, last_helpful_at: null },
      // Its sources come along where they were readable already.
      provenance: { actor: { kind: "agent", ...by }, sources: place.space === m.space ? m.provenance.sources : [], confirmed_by: m.kind === "rule" && !waits ? this.click() : null },
      created_at: now, updated_at: now, extensions: {} };
    this.store.put("memory", next);
    for (const o of ends) this.store.put("memory", ended(o, now, by));
    return next;
  }
  private click = () => ({ kind: "human" as const, via: "review_ui" as const, at: nowIso(), user: this.who.user });

  /** Whether this person may confirm a waiting move of `rec` to the space `to`. Not of something that ended meanwhile. */
  mayConfirmMove(rec: AnyRecord | undefined, to: string): boolean {
    const dest = this.access.byId.get(to);
    if (!rec || !dest || !/^(ent|mem|lnk)_/.test(rec.id) || !isCurrent(rec)) return false;
    return this.edits(rec.space) && this.edits(to) && this.planMove(rec, dest).refuse === undefined;
  }
}
