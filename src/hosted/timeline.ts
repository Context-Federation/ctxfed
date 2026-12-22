// What changed, when, and by whom: derived from the records themselves (created_at, valid_to, supersedes), so there is
// no separate log to keep in sync. Only spaces the person can read; newest first; paged by time.
import type { CF } from "../cf.js";
import type { Entity, Link, Memory } from "../types.js";
import { ENDED_BY, REOPENED } from "../policy.js";
import { isCurrent, normText } from "../util.js";
import { Past, type Same } from "./back.js";
import { linkWords } from "./paste.js";
import { writerLabel } from "./review.js";

export interface TimelineEvent {
  at: string;
  /** added: new; changed: a new version of an older memory; suggested: nobody accepted it (yet); ended: no longer true (kept in
   *  history); back: brought back. */
  type: "added" | "changed" | "suggested" | "ended" | "back";
  /** `current`: it is there now, so it opens to be changed. */
  record: { kind: "memory" | "entity" | "link"; id: string; text: string; type: string; space: string; about?: string; current: boolean };
  by: string;
  /** What it took the place of, or would. Left out when it says the same. */
  replaces?: { id: string; text: string };
  /** For a suggestion that waits: for this person, or for one of these. For one that ended: it never counted. */
  waits?: { you: boolean; owners: string[] };
  unaccepted?: true;
  /** For one that ended: this person can bring it back. `ask`: something else happens with it, which its page says first.
   *  `suggest`: it would only be a suggestion, for somebody else to accept. */
  back?: { seen: string; ask: boolean; suggest: boolean };
  /** For one that ended: the same words wait already, so there is nothing to bring back. */
  again?: Same & { you: boolean };
}

export function timeline(cf: CF, user: string, opts: { before?: string; limit?: number; space?: string } = {}): { events: TimelineEvent[]; next: string | null } {
  const past = new Past(cf, user), { access } = past;
  let spaces = [...access.readable];
  if (opts.space) spaces = spaces.filter((s) => access.path(s) === opts.space || access.path(s).startsWith(`${opts.space}/`));
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  // Cursor "at|key": events strictly after it in (time desc, key asc) order, so equal timestamps aren't skipped.
  const [bAt, bKey] = (opts.before ?? "9999|").split("|");
  const now = new Date().toISOString();
  const key = (e: TimelineEvent) => `${e.type}:${e.record.id}`;
  const ents = new Map((cf.store.entities(access.readable) as Entity[]).map((e) => [e.id, e]));
  const label = (id: string | undefined) => (id ? ents.get(id)?.label : undefined);
  const by = (r: Entity | Memory | Link) => ({ import: r.provenance?.actor?.user === user ? "what you brought in" : "an import", system: "" } as Record<string, string>)[r.provenance?.actor?.kind] ?? (r.provenance?.actor ? writerLabel(cf, access, r) : "you");
  // Kept since it is; for one that ended before that, nothing is said.
  const endedBy = (m: Memory) => { const x = m.extensions?.[ENDED_BY] as { user?: string; client: string } | undefined; return x ? writerLabel(cf, access, { space: m.space, provenance: { actor: { kind: "agent", ...x }, sources: [], confirmed_by: null } }) : ""; };
  const mine = cf.store.user(user)?.me;                   // about the reader: nothing to say
  const events: TimelineEvent[] = [];
  const push = (e: TimelineEvent) => { if ((e.at < bAt || (e.at === bAt && key(e) > (bKey ?? ""))) && e.at <= now) events.push(e); };

  const within = new Set(spaces), mems = [...past.memories.values()].filter((m) => within.has(m.space));
  // An end that's just the other side of a new version, or of a yes to one, is shown once, as "changed".
  // A suggestion ends nothing but the suggestion it rewords.
  const taken = new Map<string, number[]>();
  for (const m of mems) if (m.supersedes && (m.state === "confirmed" || past.memories.get(m.supersedes)?.state === "proposed")) { const at = [Date.parse(m.created_at), Date.parse(m.provenance.confirmed_by?.at ?? m.created_at)], there = taken.get(m.supersedes); if (there) there.push(...at); else taken.set(m.supersedes, at); }
  const replacedAt = (m: Memory) => taken.get(m.id)?.some((at) => Math.abs(at - Date.parse(m.valid_to!)) < 5000);
  for (const m of mems) {
    const old = m.supersedes ? past.memories.get(m.supersedes) : undefined;          // the earlier text only if you may read it
    const rec = { kind: "memory" as const, id: m.id, text: m.text, type: m.kind, space: access.path(m.space), ...(label(m.about[0]) && m.about[0] !== mine ? { about: label(m.about[0]) } : {}), current: isCurrent(m) };
    push({ at: m.created_at, type: m.state === "proposed" ? "suggested" : old ? "changed" : "added", record: rec, by: by(m), ...(old && normText(old.text) !== normText(m.text) ? { replaces: { id: old.id, text: old.text } } : {}) });
    const re = m.extensions?.[REOPENED] as { at?: unknown; user?: unknown } | undefined;
    if (typeof re?.at === "string") push({ at: re.at, type: "back", record: rec, by: re.user === user ? "you" : cf.store.user(String(re.user))?.label ?? "someone" });
    if (m.valid_to && !replacedAt(m)) push({ at: m.valid_to, type: "ended", record: rec, by: endedBy(m), ...(m.state === "proposed" ? { unaccepted: true as const } : {}) });
  }
  for (const e of ents.values()) {
    if (!within.has(e.space)) continue;
    const rec = { kind: "entity" as const, id: e.id, text: e.label, type: e.type, space: access.path(e.space), current: isCurrent(e) };
    push({ at: e.created_at, type: "added", record: rec, by: by(e) });
    if (e.valid_to) push({ at: e.valid_to, type: "ended", record: rec, by: "" });
  }
  for (const l of cf.store.links(spaces) as Link[]) {
    const a = label(l.from), b = label(l.to);
    if (!a || !b) continue;
    const rec = { kind: "link" as const, id: l.id, text: linkWords(l.from === mine ? null : a, l.type, l.to === mine ? null : b), type: l.type, space: access.path(l.space), current: isCurrent(l) };
    push({ at: l.created_at, type: "added", record: rec, by: by(l) });
    if (l.valid_to) push({ at: l.valid_to, type: "ended", record: rec, by: "" });
  }
  events.sort((x, y) => y.at.localeCompare(x.at) || key(x).localeCompare(key(y)));
  const page = events.slice(0, limit);
  for (const e of page) if (e.record.kind === "memory") {
    if (e.type === "suggested" && e.record.current) { const m = past.memories.get(e.record.id)!, you = cf.mayDecide(user, m, access); e.waits = { you, owners: you ? [] : past.owners(m.space) }; }
    if (e.type !== "ended") continue;
    const x = past.offer(e.record.id);
    if (!("why" in x)) e.back = { seen: x.seen, ask: x.ends.length + x.more.count > 0 || x.waits || !!x.applies, suggest: x.waits && !x.yours };
    else if (x.same && x.code !== "already") e.again = { ...x.same, you: x.code === "waiting" };
  }
  const last = page[page.length - 1];
  return { events: page, next: events.length > limit ? `${last.at}|${key(last)}` : null };
}
