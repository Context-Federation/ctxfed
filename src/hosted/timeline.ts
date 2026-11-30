// What changed, when, and by whom: derived from the records themselves (created_at, valid_to, supersedes), so there is
// no separate log to keep in sync. Only spaces the person can read; newest first; paged by time.
import { Access } from "../access.js";
import type { CF } from "../cf.js";
import type { Entity, Link, Memory } from "../types.js";
import { clientLabel, webConnection } from "./review.js";

export interface TimelineEvent {
  at: string;
  /** added: new; changed: a new version of an older memory; ended: no longer true (kept in history). */
  type: "added" | "changed" | "ended";
  record: { kind: "memory" | "entity" | "link"; id: string; text: string; type: string; space: string; about?: string };
  by: string;
  replaces?: { id: string; text: string };
}

export function timeline(cf: CF, user: string, opts: { before?: string; limit?: number; space?: string } = {}): { events: TimelineEvent[]; next: string | null } {
  const access = new Access(cf.store, webConnection(cf, user));
  let spaces = [...access.readable];
  if (opts.space) spaces = spaces.filter((s) => access.path(s) === opts.space || access.path(s).startsWith(`${opts.space}/`));
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  // Cursor "at|key": events strictly after it in (time desc, key asc) order, so equal timestamps aren't skipped.
  const [bAt, bKey] = (opts.before ?? "9999|").split("|");
  const now = new Date().toISOString();
  const key = (e: TimelineEvent) => `${e.type}:${e.record.id}`;
  const ents = new Map((cf.store.entities(access.readable) as Entity[]).map((e) => [e.id, e]));
  const label = (id: string | undefined) => (id ? ents.get(id)?.label : undefined);
  const by = (p: { actor?: { client?: string; kind?: string } } | undefined) =>
    p?.actor?.kind === "import" ? "an import" : p?.actor?.kind === "system" ? "" : clientLabel(cf, p?.actor?.client ?? "web");
  const events: TimelineEvent[] = [];
  const push = (e: TimelineEvent) => { if ((e.at < bAt || (e.at === bAt && key(e) > (bKey ?? ""))) && e.at <= now) events.push(e); };

  const mems = cf.store.memories(spaces) as Memory[];
  const superseded = new Set(mems.map((m) => m.supersedes).filter(Boolean));
  for (const m of mems) {
    const prev = m.supersedes ? (cf.store.get(m.supersedes) as Memory | undefined) : undefined;
    const old = prev && access.readable.has(prev.space) ? prev : undefined;          // the earlier text only if you may read it
    const rec = { kind: "memory" as const, id: m.id, text: m.text, type: m.kind, space: access.path(m.space), ...(label(m.about[0]) ? { about: label(m.about[0]) } : {}) };
    push({ at: m.created_at, type: old ? "changed" : "added", record: rec, by: by(m.provenance), ...(old ? { replaces: { id: old.id, text: old.text } } : {}) });
    // An end that's just the other side of a new version is shown once, as "changed".
    if (m.valid_to && !superseded.has(m.id)) push({ at: m.valid_to, type: "ended", record: rec, by: "" });
  }
  for (const e of ents.values()) {
    if (!spaces.includes(e.space)) continue;
    const rec = { kind: "entity" as const, id: e.id, text: e.label, type: e.type, space: access.path(e.space) };
    push({ at: e.created_at, type: "added", record: rec, by: by(e.provenance) });
    if (e.valid_to) push({ at: e.valid_to, type: "ended", record: rec, by: "" });
  }
  for (const l of cf.store.links(spaces) as Link[]) {
    const a = label(l.from), b = label(l.to);
    if (!a || !b) continue;
    const rec = { kind: "link" as const, id: l.id, text: `${a} ${l.type.replace(/_/g, " ")} ${b}`, type: l.type, space: access.path(l.space) };
    push({ at: l.created_at, type: "added", record: rec, by: by(l.provenance) });
    if (l.valid_to) push({ at: l.valid_to, type: "ended", record: rec, by: "" });
  }
  events.sort((x, y) => y.at.localeCompare(x.at) || key(x).localeCompare(key(y)));
  const page = events.slice(0, limit);
  const last = page[page.length - 1];
  return { events: page, next: events.length > limit ? `${last.at}|${key(last)}` : null };
}
