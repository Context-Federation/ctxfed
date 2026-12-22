// Who may change what in shared spaces (spec §4.7.4, §8.1). One place, used by every path that ends, deletes, replaces,
// moves, merges or splits a record, so a check can't be missing from one of them.
import type { Access } from "./access.js";
import type { Store } from "./store.js";
import type { AnyRecord, Connection, Memory, RecordType, Space } from "./types.js";
import { CFError, isConfirmedRule, PERSON_CLIENTS } from "./types.js";
import { isCurrent, nowIso } from "./util.js";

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

export type MovePlan = { refuse: string } | { refuse?: undefined; ask: boolean; widens: boolean };

export class Policy {
  private readonly users: string[];
  private guarding?: Map<string, Memory[]>;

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

  /** retireRefusal for a record: only confirmed rules are held back. */
  retireRecordRefusal(rec: AnyRecord): string | undefined {
    return isConfirmedRule(rec) ? this.retireRefusal(rec.space) : undefined;
  }

  /** Current confirmed rules of shared spaces that are scoped to this entity, wherever they are. */
  guards(entity: string): Memory[] {
    if (!this.guarding) {
      this.guarding = new Map();
      for (const m of this.store.rules()) {
        if (!isConfirmedRule(m) || !isCurrent(m) || !this.shared(m.space)) continue;
        for (const e of m.scope) this.guarding.set(e, [...(this.guarding.get(e) ?? []), m]);
      }
    }
    return this.guarding.get(entity) ?? [];
  }

  /**
   * What moving `rec` to `to` needs (§4.7.4): refused with a reason, `ask` (a person confirms it in Review first) or
   * neither, so it happens at once.
   */
  planMove(rec: AnyRecord, to: Space): MovePlan {
    const { access, who } = this;
    recordType(rec.id);
    if (rec.space === to.id) return { ask: false, widens: false };
    if (isConfirmedRule(rec) && this.shared(rec.space)) { const r = this.retireRefusal(rec.space); if (r) return { refuse: r }; }
    const before = access.audience(rec.space, this.users), after = access.audience(to.id, this.users);
    const widens = [...after].some((u) => !before.has(u));
    const taken = [...before].some((u) => u !== who.user && !after.has(u));
    if (taken && this.shared(rec.space)) {
      const path = this.name(rec.space);
      const rules = rec.id.startsWith("ent_") ? this.guards(rec.id) : [];
      if (rules.length && !who.person) return { refuse: `Confirmed rules of ${this.name(rules[0].space)} apply to this, so it can't be moved to where fewer people see it. An owner can do that in the app.` };
      if (rules.some((m) => !this.owns(m.space))) return { refuse: `Confirmed rules of ${this.name(rules.find((m) => !this.owns(m.space))!.space)} apply to this. Only an owner there can move it to where fewer people see it.` };
      if (rec.provenance.actor.user !== who.user && !this.owns(rec.space))
        return { refuse: `Others in ${path} would no longer see this. Only the person who saved it or an owner of ${path} can move it out.` };
    }
    return { ask: widens || (taken && !who.person), widens };
  }

  /** Whether the move would let more people see the record (else it asks because it takes it away from others). */
  widens(rec: AnyRecord, to: Space): boolean {
    const p = this.planMove(rec, to);
    return p.refuse === undefined && p.widens;
  }

  /**
   * Puts the record in its new space. A rule arriving in a shared space is in force there only when the person moving
   * it owns that space (moving it is their confirmation); otherwise it waits for an owner (§4.7.4).
   */
  move(rec: AnyRecord, to: Space): AnyRecord {
    const now = nowIso();
    let next = { ...rec, space: to.id, updated_at: now } as AnyRecord;
    if (rec.space !== to.id && this.shared(to.id) && isConfirmedRule(rec)) {
      const mine = this.who.person && this.owns(to.id);
      next = { ...next as Memory, state: mine ? "confirmed" : "proposed",
        provenance: { ...rec.provenance, confirmed_by: mine ? { kind: "human", via: "review_ui", at: now, user: this.who.user } : null } };
    }
    this.store.put(recordType(rec.id), next);
    return next;
  }

  /** Whether this person may confirm a waiting move of `rec` to the space `to`. */
  mayConfirmMove(rec: AnyRecord | undefined, to: string): boolean {
    const dest = this.access.byId.get(to);
    if (!rec || !dest || !/^(ent|mem|lnk)_/.test(rec.id)) return false;
    const edits = (s: string) => ["editor", "owner"].includes(this.access.role(this.who.user, s) ?? "");
    return edits(rec.space) && edits(to) && this.planMove(rec, dest).refuse === undefined;
  }
}
