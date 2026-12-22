// What changed, when, and by whom: derived from the records themselves (created_at, valid_to, supersedes), so there is
// no separate log to keep in sync. Only spaces the person can read; newest first; paged by time.
import type { CF } from "../cf.js";
import type { Entity, Link, Memory } from "../types.js";
import { REOPENED } from "../policy.js";
import { isCurrent } from "../util.js";
import { Past } from "./back.js";
import { writerLabel } from "./review.js";

export interface TimelineEvent {
  at: string;
  /** added: new; changed: a new version of an older memory; ended: no longer true (kept in history); back: brought back. */
  type: "added" | "changed" | "ended" | "back";
  /** `current`: it counts now, so it opens to be changed. */
  record: { kind: "memory" | "entity" | "link"; id: string; text: string; type: string; space: string; about?: string; current: boolean };
  by: string;
  replaces?: { id: string; text: string };
  /** For one that ended: this person can bring it back. `ask`: something else happens with it, which its page says first. */
  back?: { seen: string; ask: boolean };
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
  const by = (r: Entity | Memory | Link) => ({ import: "an import", system: "" } as Record<string, string>)[r.provenance?.actor?.kind] ?? (r.provenance?.actor ? writerLabel(cf, access, r) : "you");
  const mine = cf.store.user(user)?.me;                   // about the reader: nothing to say
  const events: TimelineEvent[] = [];
  const push = (e: TimelineEvent) => { if ((e.at < bAt || (e.at === bAt && key(e) > (bKey ?? ""))) && e.at <= now) events.push(e); };

  const mems = cf.store.memories(spaces) as Memory[];
  // An end that's just the other side of a new version, or of a yes to one, is shown once, as "changed".
  const taken = new Map<string, number[]>();
  for (const m of mems) if (m.supersedes) taken.set(m.supersedes, [...(taken.get(m.supersedes) ?? []), Date.parse(m.created_at), Date.parse(m.provenance.confirmed_by?.at ?? m.created_at)]);
  const replacedAt = (m: Memory) => taken.get(m.id)?.some((at) => Math.abs(at - Date.parse(m.valid_to!)) < 5000);
  for (const m of mems) {
    const prev = m.supersedes ? (cf.store.get(m.supersedes) as Memory | undefined) : undefined;
    const old = prev && access.readable.has(prev.space) ? prev : undefined;          // the earlier text only if you may read it
    const rec = { kind: "memory" as const, id: m.id, text: m.text, type: m.kind, space: access.path(m.space), ...(label(m.about[0]) && m.about[0] !== mine ? { about: label(m.about[0]) } : {}), current: isCurrent(m) };
    push({ at: m.created_at, type: old ? "changed" : "added", record: rec, by: by(m), ...(old ? { replaces: { id: old.id, text: old.text } } : {}) });
    const re = m.extensions?.[REOPENED] as { at?: unknown; user?: unknown } | undefined;
    if (typeof re?.at === "string") push({ at: re.at, type: "back", record: rec, by: re.user === user ? "you" : cf.store.user(String(re.user))?.label ?? "someone" });
    if (m.valid_to && !replacedAt(m)) push({ at: m.valid_to, type: "ended", record: rec, by: "" });
  }
  for (const e of ents.values()) {
    if (!spaces.includes(e.space)) continue;
    const rec = { kind: "entity" as const, id: e.id, text: e.label, type: e.type, space: access.path(e.space), current: isCurrent(e) };
    push({ at: e.created_at, type: "added", record: rec, by: by(e) });
    if (e.valid_to) push({ at: e.valid_to, type: "ended", record: rec, by: "" });
  }
  for (const l of cf.store.links(spaces) as Link[]) {
    const a = label(l.from), b = label(l.to);
    if (!a || !b) continue;
    const rec = { kind: "link" as const, id: l.id, text: `${a} ${l.type.replace(/_/g, " ")} ${b}`, type: l.type, space: access.path(l.space), current: isCurrent(l) };
    push({ at: l.created_at, type: "added", record: rec, by: by(l) });
    if (l.valid_to) push({ at: l.valid_to, type: "ended", record: rec, by: "" });
  }
  events.sort((x, y) => y.at.localeCompare(x.at) || key(x).localeCompare(key(y)));
  const page = events.slice(0, limit);
  for (const e of page) if (e.type === "ended" && e.record.kind === "memory") {
    const x = past.offer(e.record.id);
    if (!("why" in x)) e.back = { seen: x.seen, ask: x.ends.length + x.more.count > 0 || x.waits };
  }
  const last = page[page.length - 1];
  return { events: page, next: events.length > limit ? `${last.at}|${key(last)}` : null };
}
