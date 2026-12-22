// remember and forget (spec §5.4.4–5.4.5, §7).
import type { Ctx } from "./cf.js";
import { createHash } from "node:crypto";
import { ended, ENDED_REASON, isPerson, Policy, recordType, whoOf } from "./policy.js";
import { didYouMean, isId } from "./resolve.js";
import { findSecret } from "./secrets.js";
import type { AnyRecord, Connection, Entity, ErrorCode, Link, Memory, MemoryKind, Provenance, RecordType, Source, Space } from "./types.js";
import { AUTO_CONFIRM_KINDS, CFError, isConfirmedRule, LIMITS, MEMORY_KINDS } from "./types.js";
import type { DatabaseSync } from "node:sqlite";
import type { Store } from "./store.js";
import { count } from "./metrics.js";
import { searchHits } from "./search.js";
import { roomForSources, sourceProblem, str, when } from "./shape.js";
import { similarity } from "./text.js";
import { clock, isCurrent, newId, normText, nowIso, oneLine, stripUnseen } from "./util.js";

/** Counts how saves go (kinds, duplicates, supersedes, hints), never content. */
const saving = (db: DatabaseSync, name: string) => { try { count(db, "saving", name); } catch { /* no metrics table */ } };

/**
 * A nudge when the kind looks wrong for the text. Assistants often save preferences as rules, finished things as
 * statuses, and instructions as preferences. The memory is saved as asked; the warning tells the client how to fix it.
 */
export function kindHint(kind: string, text: string): { id: string; message: string } | undefined {
  const t = text.trim();
  if (kind === "rule" && /^(i|he|she|they|we)\b.*\b(like|likes|love|loves|enjoy|enjoys|prefer|prefers)\b/i.test(t))
    return { id: "rule_is_preference", message: "This reads like a preference. Rules are explicit must or never instructions for AI tools and need a person's confirmation; if it's a liking, save it as kind \"preference\" with supersedes." };
  if (kind === "status" && /\b(finished|completed|graduated|used to|ended|quit|retired)\b/i.test(t) && !/\b(now|currently|in progress|ongoing|next)\b/i.test(t))
    return { id: "status_is_past", message: "A status says where something stands now. For something finished, save a fact (with valid_to if it ended) and forget the old status." };
  if (kind === "preference" && /^(never|always|don't|do not|must|you must)\b/i.test(t))
    return { id: "preference_is_rule", message: "This reads like an instruction. If AI tools must follow it, save it as kind \"rule\"; the person confirms rules once." };
  return undefined;
}

const MEMORY_EXAMPLE = 'For example {"kind": "fact", "text": "Deploys go out on Tuesday mornings.", "about": ["payments-api"]}.';

/** Word overlap (0–1) at which a new memory is reported as resembling an existing one. */
export const NEAR_DUPLICATE = 0.6;

const SYNONYMS: Record<string, string> = { repository: "repo", company: "organization", org: "organization", organisation: "organization", service: "system" };

interface EntityIn {
  handle?: string; ref?: string; type?: string; label?: string; slug?: string; aliases?: string[];
  description?: string; attributes?: Record<string, string | number | boolean | null>;
  scope?: string[]; space?: string; distinct?: boolean; source?: Source;
}
interface MemoryIn {
  handle?: string; kind: MemoryKind; text: string; detail?: string; key?: string; about?: string[]; scope?: string[];
  space?: string; valid_from?: string; valid_to?: string; supersedes?: string; source?: Source;
}
interface LinkIn { type: string; from: string; to: string; label?: string; valid_from?: string; valid_to?: string; space?: string; source?: Source }
interface SpaceIn { handle?: string; name: string; slug?: string; parent: string; description?: string; inherit_members?: boolean }
export interface BulkSelect {
  ids?: string[]; space?: string; include_sub_spaces?: boolean; kinds?: MemoryKind[];
  record_types?: RecordType[]; about?: string; query?: string;
}
export interface BulkIn { select: BulkSelect; move_to?: string; add_about?: string[]; remove_about?: string[]; max?: number }
export interface RememberIn {
  entities?: EntityIn[]; memories?: MemoryIn[]; links?: LinkIn[]; spaces?: SpaceIn[];
  moves?: { ref: string; space: string }[]; bulk?: BulkIn[]; helpful?: string[]; space?: string; source?: Source; dry_run?: boolean;
}

const RECORD_TYPES: RecordType[] = ["memory", "entity", "link"];

/**
 * The records a bulk item selects (spec §5.4.4.1): current records matching every given filter, in writable spaces.
 * Readable records in other spaces are counted as forbidden_space, ids that match no readable record as not_found.
 * Throws a CFError for a selection that can't run (bad filter, unreadable space, unknown entity). Read-only, so
 * products can use it to check a bulk item before it runs (plan limits, for example).
 */
export function selectBulk(ctx: Ctx, sel: BulkSelect): { records: AnyRecord[]; skipped: Record<string, number> } {
  const { access, store, resolver } = ctx;
  if (!sel || typeof sel !== "object") throw new CFError("invalid_input", "select is required");
  const known = ["ids", "space", "include_sub_spaces", "kinds", "record_types", "about", "query"];
  const unknown = Object.keys(sel).filter((k) => !known.includes(k));
  if (unknown.length) throw new CFError("invalid_input", `Unknown select fields: ${unknown.join(", ")}`, { unknown_parameters: unknown });
  const hasIds = Array.isArray(sel.ids) && sel.ids.length > 0;
  if (!hasIds && !sel.space && !sel.query) throw new CFError("invalid_input", "select needs ids, space or query");
  if (sel.ids !== undefined && (!Array.isArray(sel.ids) || sel.ids.some((x) => typeof x !== "string") || sel.ids.length > LIMITS.max_bulk_records))
    throw new CFError("invalid_input", `ids must be at most ${LIMITS.max_bulk_records} strings`);
  if (sel.kinds?.some((k) => !MEMORY_KINDS.includes(k))) throw new CFError("invalid_input", "unknown kind in kinds");
  if (sel.record_types?.some((t) => !RECORD_TYPES.includes(t))) throw new CFError("invalid_input", "record_types are memory, entity and link");
  if (sel.query !== undefined && (typeof sel.query !== "string" || !sel.query.trim())) throw new CFError("invalid_input", "query must be text");

  // kinds and about select memories only.
  let types = new Set<RecordType>(sel.record_types?.length ? sel.record_types : RECORD_TYPES);
  if (sel.kinds?.length || sel.about) types = new Set([...types].filter((t) => t === "memory"));
  let spaces = new Set(access.readable);
  if (sel.space) {
    const s = access.byPath(sel.space);
    if (!s || !access.readable.has(s.id)) throw new CFError("forbidden_space", `Space "${sel.space}" is not readable through this connection`);
    spaces = new Set([...access.readable].filter((id) => (sel.include_sub_spaces ? access.isDescendantOrSelf(id, s.id) : id === s.id)));
  }
  const about = sel.about ? resolver.entityOrThrow(sel.about).id : undefined;
  const skipped: Record<string, number> = {};
  const skip = (code: string) => { skipped[code] = (skipped[code] ?? 0) + 1; };

  let candidates: AnyRecord[];
  if (hasIds) {
    candidates = [];
    for (const id of [...new Set(sel.ids)]) {
      // Only entities, memories and links can be selected; a skill's id matches nothing here.
      const r = /^(ent|mem|lnk)_/.test(id) ? store.get(id) : undefined;
      if (!r || !access.readable.has(r.space) || !isCurrent(r as Memory)) { skip("not_found"); continue; }
      candidates.push(r);
    }
  } else {
    candidates = [...types].flatMap((t) => store.list<AnyRecord>(t, spaces)).filter((r) => isCurrent(r as Memory));
  }
  const queryIds = sel.query
    ? new Set(searchHits(ctx, { query: sel.query, ...(sel.kinds?.length ? { kinds: sel.kinds } : {}) }).map((h) => (h.result.record as { id: string }).id))
    : undefined;
  const records: AnyRecord[] = [];
  for (const r of candidates) {
    const type = recordType(r.id);
    if (!types.has(type) || !spaces.has(r.space)) continue;
    if (type === "memory") {
      const m = r as Memory;
      if (sel.kinds?.length && !sel.kinds.includes(m.kind)) continue;
      if (about && !m.about.includes(about)) continue;
    }
    if (queryIds && !queryIds.has(r.id)) continue;
    if (!access.writable.has(r.space)) { skip("forbidden_space"); continue; }
    records.push(r);
  }
  return { records, skipped };
}

/** A copy of an item with nothing invisible in these fields, so what a person confirms is what an AI tool reads (§8.2). */
function seen<T extends object>(it: T, fields: (keyof T)[]): T {
  const out = { ...it };
  for (const f of fields) if (typeof out[f] === "string") out[f] = stripUnseen(out[f] as string) as T[typeof f];
  return out;
}

/** Whether this is the person's first "helped" for this memory in a day (§7.6): one busy tool can't decide a shared
 *  space's ranking. Remembered in the usage log as a digest, so the log says neither who nor which memory. */
function firstHelpfulToday(store: Store, conn: Connection, id: string): boolean {
  const mark = createHash("sha256").update(`helpful|${conn.user}|${id}`).digest("hex").slice(0, 32);
  const since = new Date(clock.now().getTime() - 86_400_000).toISOString();
  if (store.db.prepare("SELECT 1 FROM usage WHERE at >= ? AND event = 'helpful' AND detail = ?").get(since, mark)) return false;
  store.logUsage("helpful", conn.client, mark);
  return true;
}

const ARRIVED = "A rule that was in force elsewhere arrived as a proposal: it applies in the shared space once";

class Skip extends Error {
  constructor(public code: ErrorCode, message: string, public extra: { candidates?: unknown[]; suggestions?: string[]; details?: Record<string, unknown> } = {}) { super(message); }
}

const normType = (t: string, warn: (m: string) => void) => {
  let x = t.trim().toLowerCase().replace(/^custom:/, () => { warn(`dropped "custom:" prefix from "${t}"`); return ""; });
  if (SYNONYMS[x]) { warn(`mapped type "${x}" to "${SYNONYMS[x]}"`); x = SYNONYMS[x]; }
  return x.replace(/[^a-z0-9]+/g, "_");
};

/** Resolves which space each item without one goes to. Runs before the transaction because it may elicit. */
export async function preResolveSpaces(ctx: Ctx, input: RememberIn): Promise<Map<string, string | Skip>> {
  const out = new Map<string, string | Skip>();
  const def = input.space ?? ctx.conn.default_write_space;
  const needs: string[] = [];
  for (const [kind, items] of [["entities", input.entities], ["memories", input.memories], ["links", input.links]] as const) {
    (items ?? []).forEach((it: { space?: string; ref?: string }, i) => {
      if (kind === "entities" && it.ref) return;
      if (!it.space && def === "ask") needs.push(`/${kind}/${i}`);
    });
  }
  if (!needs.length) return out;
  const options = [...ctx.access.writable].map((id) => ctx.access.path(id)).sort();
  if (ctx.conn.elicitation && ctx.elicit) {
    const res = await ctx.elicit({ message: `Where should ${needs.length === 1 ? "this" : `these ${needs.length} items`} be saved?`, field: "space", options });
    const picked = res.action === "accept" ? String(res.content?.space ?? "") : "";
    for (const p of needs) out.set(p, picked && options.includes(picked) ? picked : new Skip("needs_space", "The user did not pick a space", { suggestions: options }));
  } else {
    for (const p of needs) out.set(p, new Skip("needs_space", "No space given and this connection asks where to save. Ask the user and retry with space.", { suggestions: options }));
  }
  return out;
}

export function remember(ctx: Ctx, input: RememberIn, preSpaces: Map<string, string | Skip>) {
  const { access, store, resolver } = ctx;
  const now = nowIso();
  const who = whoOf(ctx.conn), person = who.person;
  const policy = new Policy(store, access, who);
  const report = {
    created: [] as Record<string, unknown>[], updated: [] as Record<string, unknown>[], merged: [] as Record<string, unknown>[],
    moved: [] as Record<string, unknown>[], ended: [] as Record<string, unknown>[], skipped: [] as Record<string, unknown>[],
    warnings: [] as { path: string; message: string; possible_duplicate?: string }[], bulk: [] as Record<string, unknown>[],
  };
  const total = ["entities", "memories", "links", "spaces", "moves", "bulk"].reduce((n, k) => n + ((input as Record<string, unknown[]>)[k]?.length ?? 0), 0);
  if (total > LIMITS.max_batch_items) throw new CFError("limit_exceeded", `At most ${LIMITS.max_batch_items} items per call`);

  const handles = new Map<string, string>();
  const spaceHandles = new Map<string, string>();
  const skippedHandles = new Set<string>();
  const provenance = (src?: Source): Provenance => ({
    actor: { ...(ctx.conn.system_actor ? { kind: "system" as const, client: ctx.conn.client, name: ctx.conn.system_actor.name } : { kind: "agent" as const, client: ctx.conn.client, user: ctx.conn.user }) },
    sources: [src ?? input.source].filter(Boolean) as Source[],
    confirmed_by: null,
  });

  /** Refused before anything is saved: what a page would have to carry around, or couldn't read (shape.ts). */
  const checkSource = (s: Source | undefined) => { const no = s === undefined || s === null ? undefined : sourceProblem(s); if (no) throw new Skip("invalid_input", no); };
  const checkDates = (it: { valid_from?: unknown; valid_to?: unknown }) => { if (!when(it.valid_from) || !when(it.valid_to)) throw new Skip("invalid_input", 'valid_from and valid_to are dates, such as "2026-12-31"'); };
  const run = (path: string, handle: string | undefined, fn: () => void) => {
    try { fn(); }
    catch (e) {
      if (handle) skippedHandles.add(handle);
      if (e instanceof Skip) report.skipped.push({ path, code: e.code, message: e.message, ...e.extra });
      else if (e instanceof CFError) report.skipped.push({ path, code: e.code, message: e.message, ...(e.details ?? {}) });
      else throw e;
    }
  };
  const targetSpace = (path: string, explicit?: string): Space => {
    const pre = preSpaces.get(path);
    if (pre instanceof Skip) throw pre;
    const p = explicit ?? (pre as string | undefined) ?? input.space ?? ctx.conn.default_write_space;
    const s = spaceHandles.has(p) ? access.byId.get(spaceHandles.get(p)!) : access.byPath(p);
    if (!s || !access.readable.has(s.id)) throw new Skip("forbidden_space", `Space "${p}" is not readable through this connection.${access.saveHint()}`);
    if (!access.writable.has(s.id)) throw new Skip("forbidden_space", `Space "${p}" is not writable through this connection.${access.saveHint()}`);
    return s;
  };
  const ref = (r: string, writingSpace: string, what: string): Entity => {
    if (skippedHandles.has(r)) throw new Skip("not_found", `${what} "${r}" was skipped earlier in this call`);
    const res = resolver.entity(r, { handles, writingSpace });
    if (res.ok) return res.entity;
    if (res.code === "ambiguous") throw new Skip("ambiguous", `${what} "${r}" matches more than one entity: ${resolver.whichOne(res.candidates!)}`, { candidates: res.candidates!.map((e) => resolver.skeleton(e)) });
    throw new Skip("not_found", `${what} "${r}" matches no entity.${didYouMean(res.suggestions)}${["Entity", "Move"].includes(what) ? " Call search to find its id." : " Or add it under entities in the same call and refer to it by its handle."}`, { suggestions: res.suggestions ?? [] });
  };
  const checkSecret = (field: string, v: unknown) => {
    if (typeof v !== "string") return;
    const hit = findSecret(v);
    if (hit) throw new Skip("secret_detected", `Field "${field}" looks like a credential (${hit}); not saved`);
  };
  const refused = new Set<string>();
  /**
   * Moves a record (§4.7.4): at once, or proposed when a person has to confirm it first (§8.1), because more people
   * would see it or because an AI tool would take it away from others. The policy decides; confirming runs the same
   * policy.move, so a page where a person moves their own things can propose and confirm in one request.
   */
  const moveRecord = (rec: AnyRecord, to: Space, reviewGroup?: string): "done" | "proposed" => {
    const plan = policy.planMove(rec, to);
    if (plan.refuse !== undefined) throw new Skip("conflict", plan.refuse);
    if (plan.ask) {
      // One waiting move per record and destination: asking again doesn't queue it twice.
      const dup = store.pendingMoves().find((m) => m.record === rec.id && m.to_space === to.id && m.by_user === ctx.conn.user);
      if (dup) store.deletePendingMove(dup.id);
      store.addPendingMove({ id: newId("mov"), record: rec.id, to_space: to.id, by_user: ctx.conn.user, created_at: now, review_group: reviewGroup ?? null });
      return "proposed";
    }
    if (rec.space !== to.id) policy.move(rec, to);
    return "done";
  };
  const end = (m: Memory, reason: "slot_replaced" | "superseded") => {
    store.put("memory", ended(m, now, ctx.conn));
    report.ended.push({ id: m.id, reason });
  };

  /**
   * The memory a new one replaces, checked. `held`: it is a confirmed rule this writer can't retire, so it stays in force
   * until someone who may confirms the replacement (spec §8.1). Only a rule can replace such a rule.
   */
  const replaced = (id: string, kind: MemoryKind, space: Space): { memory: Memory; held: boolean } => {
    const old = store.get(id) as Memory | undefined;
    if (!old || !id.startsWith("mem_") || !access.readable.has(old.space)) throw new Skip("not_found", `supersedes "${id}" matches no memory`);
    if (!access.writable.has(old.space)) throw new Skip("forbidden_space", "The superseded memory's space is not writable");
    if (!isConfirmedRule(old) || !isCurrent(old)) return { memory: old, held: false };
    const shared = access.byId.get(old.space)?.kind === "shared";
    // Ending a shared rule by replacing it somewhere else would take it from everyone there.
    if (shared && old.space !== space.id) throw new Skip("conflict", `A rule that replaces a confirmed rule of ${access.path(old.space)} has to be saved in ${access.path(old.space)} too.`);
    // A trusted connection counts as the person only for rules in their own personal spaces (old and new).
    if (!shared && space.kind === "personal" && ctx.conn.trusted_for_rules) return { memory: old, held: false };
    const no = policy.retireRefusal(old.space);
    if (no && kind !== "rule") throw new Skip("conflict", person ? no : "Only a rule can replace a confirmed rule, and only the person can confirm that.");
    return { memory: old, held: !!no };
  };

  // spaces
  (input.spaces ?? []).forEach((it, i) => run(`/spaces/${i}`, it.handle, () => {
    const parent = access.byPath(it.parent);
    if (!parent || !access.readable.has(parent.id)) throw new Skip("forbidden_space", `Parent space "${it.parent}" is not readable`);
    const role = access.role(ctx.conn.user, parent.id);
    if (parent.kind === "shared" && role !== "owner") throw new Skip("forbidden_space", "Only owners can create sub-spaces in a shared space");
    if (!str(it.name, 300) || (it.description !== undefined && !str(it.description, LIMITS.max_text_chars))) throw new Skip("invalid_input", "name (300) or description (2000 characters) is too long");
    if (access.chain(parent.id).length >= LIMITS.max_space_depth) throw new Skip("limit_exceeded", "Space too deep");
    if (access.full(parent.id)) throw new Skip("limit_exceeded", "There are too many spaces here already. Put it in one of them.");
    const slug = (it.slug ?? it.name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    if ([...access.byId.values()].some((s) => s.parent === parent.id && s.slug === slug)) throw new Skip("conflict", `A sub-space "${slug}" already exists`);
    const s: Space = { id: newId("spc"), name: it.name, slug, parent: parent.id, kind: parent.kind, inherit_members: it.inherit_members ?? true,
                       description: it.description, created_at: now, updated_at: now, extensions: {} };
    store.putSpace(s);
    access.byId.set(s.id, s); access.readable.add(s.id); access.writable.add(s.id);
    if (it.handle) spaceHandles.set(it.handle, s.id);
    report.created.push({ path: `/spaces/${i}`, handle: it.handle, id: s.id, kind: "space", label: access.path(s.id) });
  }));

  // entities
  (input.entities ?? []).forEach((given, i) => run(`/entities/${i}`, given.handle, () => {
    const path = `/entities/${i}`;
    const it = seen(given, ["label", "description"]);
    if (Array.isArray(it.aliases)) it.aliases = it.aliases.map((a) => (typeof a === "string" ? stripUnseen(a) : a));
    const warn = (message: string) => report.warnings.push({ path, message });
    // Size caps (implementation limits, not in the spec): keep one call from storing megabytes.
    const tooLong = (v: unknown, n: number) => typeof v === "string" && v.length > n;
    if (tooLong(it.label, 300) || tooLong(it.description, LIMITS.max_text_chars)) throw new Skip("invalid_input", "label (300) or description (2000 characters) is too long");
    if (Array.isArray(it.aliases) && (it.aliases.length > 50 || it.aliases.some((a: unknown) => tooLong(a, 300)))) throw new Skip("invalid_input", "At most 50 aliases of 300 characters");
    if (tooLong(it.type, 100) || tooLong(it.slug, 100)) throw new Skip("invalid_input", "type or slug is longer than 100 characters");
    checkSource(it.source ?? input.source);
    if (it.attributes && JSON.stringify(it.attributes).length > 4000) throw new Skip("invalid_input", "attributes are larger than 4000 characters");
    checkSecret("label", it.label);
    for (const a of (Array.isArray(it.aliases) ? it.aliases : [])) checkSecret("aliases", a);
    checkSecret("description", it.description);
    for (const [k, v] of Object.entries(it.attributes ?? {})) checkSecret(`attributes.${k}`, v);
    if (it.ref) {
      const e = ref(it.ref, access.byPath(input.space ?? "~")?.id ?? ctx.user.root_space, "Entity");
      if (!access.writable.has(e.space)) throw new Skip("forbidden_space", `Space "${access.path(e.space)}" is not writable`);
      const changed: string[] = [];
      const next: Entity = { ...e, updated_at: now };
      // Confirmed rules of a shared space apply through this entity: they reach people only while it's found by its names,
      // so an AI tool can add names but not take any away (§7.4).
      const guards = person ? [] : policy.guards(e.id);
      if (guards.length) {
        const why = `Confirmed rules of ${access.readable.has(guards[0].space) ? access.path(guards[0].space) : "another shared space"} apply to "${e.label}"`;
        if ((it.label !== undefined && it.label !== e.label) || (it.slug !== undefined && e.slug !== undefined && it.slug !== e.slug))
          throw new Skip("conflict", `${why}, so an AI tool can't rename it. Add the new name under aliases instead: it's found by either name.`);
        if (it.aliases) {
          const gone = e.aliases.filter((a) => !it.aliases!.includes(a));
          if (gone.length) warn(`${why}, so its other names stay: ${gone.slice(0, 5).join(", ")}${gone.length > 5 ? ` and ${gone.length - 5} more` : ""}. The new ones were added.`);
          it.aliases = [...new Set([...e.aliases, ...it.aliases])];
          if (it.aliases.length > 50) throw new Skip("invalid_input", "At most 50 aliases of 300 characters");
        }
      }
      for (const k of ["label", "slug", "description"] as const) if (it[k] !== undefined && it[k] !== e[k]) { (next as unknown as Record<string, unknown>)[k] = it[k]; changed.push(k); }
      if (it.type) { next.type = normType(it.type, warn); changed.push("type"); }
      if (it.aliases) { next.aliases = it.aliases; changed.push("aliases"); }
      if (it.attributes) {
        next.attributes = { ...e.attributes };
        for (const [k, v] of Object.entries(it.attributes)) { if (v === null) delete next.attributes[k]; else next.attributes[k] = v; }
        changed.push("attributes");
      }
      store.put("entity", next);
      if (it.handle) handles.set(it.handle, e.id);
      report.updated.push({ path, id: e.id, changed });
      return;
    }
    if (!it.label || !it.type) throw new Skip("invalid_input", "New entities need type and label");
    const space = targetSpace(path, it.space);
    const type = normType(it.type, warn);
    if (!it.distinct) {
      const labels = [it.label, ...(it.aliases ?? [])].map((x) => x.toLowerCase());
      const same = resolver.visibleEntities().filter((e) => e.type === type && [e.label, ...e.aliases].some((x) => labels.includes(x.toLowerCase())));
      if (same.length === 1) {
        if (it.handle) handles.set(it.handle, same[0].id);
        report.merged.push({ path, id: same[0].id, reason: "existing_entity" });
        warn(`"${it.label}" matched existing entity ${same[0].id} in ${access.path(same[0].space)}; pass distinct: true to create a new one`);
        return;
      }
    }
    const slug = it.slug?.toLowerCase();
    if (slug && store.entities([space.id]).some((e) => e.slug === slug && isCurrent(e))) throw new Skip("conflict", `Slug "${slug}" is taken in ${access.path(space.id)}`);
    const scope = (it.scope ?? []).map((r) => ref(r, space.id, "Scope").id);
    const e: Entity = {
      id: newId("ent"), type, label: it.label, ...(slug ? { slug } : {}), aliases: it.aliases ?? [],
      ...(it.description ? { description: it.description } : {}), attributes: Object.fromEntries(Object.entries(it.attributes ?? {}).filter(([, v]) => v !== null)) as Entity["attributes"],
      scope, space: space.id, provenance: provenance(it.source), created_at: now, updated_at: now, valid_to: null, extensions: {},
    };
    store.put("entity", e);
    if (it.handle) handles.set(it.handle, e.id);
    report.created.push({ path, handle: it.handle, id: e.id, kind: "entity", label: e.label, space: access.path(space.id) });
  }));

  // memories
  (input.memories ?? []).forEach((given, i) => run(`/memories/${i}`, given.handle, () => {
    const path = `/memories/${i}`;
    const it = seen(given, ["text", "detail", "key"]);
    if (!MEMORY_KINDS.includes(it.kind)) throw new Skip("invalid_input", `kind must be one of ${MEMORY_KINDS.join(", ")}. ${MEMORY_EXAMPLE}`);
    if (typeof it.text !== "string" || !it.text.trim()) throw new Skip("invalid_input", `text is required. ${MEMORY_EXAMPLE}`);
    if (it.text.length > LIMITS.max_text_chars) throw new Skip("invalid_input", `text is longer than ${LIMITS.max_text_chars} characters`);
    if ((it.detail ?? "").length > LIMITS.max_detail_chars) throw new Skip("invalid_input", `detail is longer than ${LIMITS.max_detail_chars} characters`);
    if (typeof it.key === "string" && it.key.length > 200) throw new Skip("invalid_input", "key is longer than 200 characters");
    if ((it.about?.length ?? 0) > 100 || (it.scope?.length ?? 0) > 100) throw new Skip("invalid_input", "about and scope take at most 100 each");
    checkDates(it); checkSource(it.source ?? input.source);
    checkSecret("key", it.key);
    checkSecret("text", it.text);
    checkSecret("detail", it.detail);
    const space = targetSpace(path, it.space);
    // A new version may keep the subjects of the one it replaces, by id, even those this connection can't read (a shared
    // memory about its author, say): the reference is already in the space, so nothing new is shown to anyone.
    const prev = it.supersedes ? store.get(it.supersedes) as Memory | undefined : undefined;
    const carried = new Set(prev && it.supersedes!.startsWith("mem_") && access.readable.has(prev.space) && prev.space === space.id ? [...prev.about, ...prev.scope] : []);
    const refId = (r: string, what: string) => (carried.has(r) && store.get(r) ? r : ref(r, space.id, what).id);
    if (!it.about?.length && !resolver.entity("me").ok)
      throw new Skip("invalid_input", `Say in about who or what this is about: a person, project or other thing saved in ${access.path(space.id)}, or one you add under entities in the same call. `
        + "Left out, it's about the person, and this connection doesn't have their own space.");
    const about = (it.about?.length ? it.about : ["me"]).map((r) => refId(r, "about"));
    const scope = (it.scope ?? []).map((r) => refId(r, "scope"));
    const key = it.key ?? null;
    const current = store.memories([space.id]).filter((m) => isCurrent(m));
    // A document citation (Knowledge Library §9.2): it must be readable here; it gets the chunk's hash and version when
    // they're missing; and a memory an AI tool drafts from a document always waits for a person.
    let src = it.source ?? input.source;
    if (src?.kind === "document") src = documentSource(ctx, src, (message) => report.warnings.push({ path, message }));
    // Saving is the confirmation when someone writes a rule themselves where they may confirm it: in their own space, or
    // in a shared space they own (§8.1). A trusted connection counts only for personal spaces.
    const trusted = ctx.conn.trusted_for_rules && !ctx.conn.system_actor
      && (space.kind === "personal" || (person && access.role(ctx.conn.user, space.id) === "owner"));
    const proposed = it.kind === "rule" ? !trusted : !AUTO_CONFIRM_KINDS.includes(it.kind) || (src?.kind === "document" && !person);
    // A person rejected this proposal from this document before (Knowledge Library §9.4): don't offer it again.
    if (src?.kind === "document" && proposed && src.id && ctx.knowledge.wasRejected(space.id, src.id, it.text.trim()))
      throw new Skip("conflict", "A person rejected this proposal from this document before, so it isn't offered again.", { details: { reason: "previously_rejected" } });

    // Duplicate → merge (§7.3)
    // A person who changes only the detail of the one they replace makes a new version; an AI tool's is merged as ever.
    const dup = current.find((m) => !(person && m.id === it.supersedes && (m.detail ?? null) !== (it.detail ?? null)) && m.kind === it.kind && normText(m.text) === normText(it.text) &&
      JSON.stringify(m.about) === JSON.stringify(about) && JSON.stringify([...m.scope].sort()) === JSON.stringify([...scope].sort()));
    // A person saving a rule that already waits as a proposal, or replacing another with it, confirms the one that's there.
    if (dup && person && !proposed && (dup.state === "proposed" || (it.supersedes && it.supersedes !== dup.id))) {
      const old = it.supersedes ? replaced(it.supersedes, it.kind, space) : undefined;
      if (dup.state === "proposed") {
        for (const o of policy.ends(dup)) report.ended.push({ id: o.id, reason: "superseded" });
        policy.confirm(dup);
        if (old) old.memory = store.get(old.memory.id) as Memory;     // may just have ended
      }
      if (old && !old.held && old.memory.id !== dup.id && isCurrent(old.memory)) end(old.memory, "superseded");
      if (it.handle) handles.set(it.handle, dup.id);
      report.merged.push({ path, id: dup.id, reason: "duplicate_memory" });
      return;
    }
    if (dup) {
      if (src && !dup.provenance.sources.some((s) => JSON.stringify(s) === JSON.stringify(src)) && roomForSources([...dup.provenance.sources, src]))
        store.put("memory", { ...dup, provenance: { ...dup.provenance, sources: [...dup.provenance.sources, src] }, updated_at: now });
      if (it.handle) handles.set(it.handle, dup.id);
      report.merged.push({ path, id: dup.id, reason: "duplicate_memory" });
      saving(store.db, "exact_duplicate");
      return;
    }
    // Single-valued slot (§4.3.2)
    const slotted = it.kind === "status" || it.kind === "handoff" || (it.kind === "fact" && key);
    let supersedes: string | null = null;
    if (slotted) {
      const occ = current.filter((m) => m.kind === it.kind && m.about[0] === about[0] && (m.key ?? null) === key &&
        JSON.stringify([...m.scope].sort()) === JSON.stringify([...scope].sort()));
      // A proposed memory never ends the occupant: it takes the slot when a person confirms it (§4.3.2).
      for (const m of occ) { if (!proposed) { end(m, "slot_replaced"); saving(store.db, "slot_replaced"); } supersedes = m.id; }
    }
    let keepOld = false;
    if (it.supersedes) {
      const { memory: old, held } = replaced(it.supersedes, it.kind, space);
      keepOld = held;
      if (proposed && !keepOld && isCurrent(old)) report.warnings.push({ path, message: `${old.id} stays current until a person confirms this memory; then it ends.` });
      if (isCurrent(old) && !keepOld && !proposed) end(old, "superseded");
      if (keepOld) report.warnings.push({ path, message: `The confirmed rule ${old.id} stays in force until ${access.byId.get(old.space)?.kind === "shared" ? `an owner of ${access.path(old.space)}` : "the person"} confirms this replacement; then it ends.` });
      saving(store.db, "supersedes");
      supersedes = old.id;
    }
    // Near-duplicate (same subject and kind, mostly the same words): saved, but the client is told which memory it
    // resembles so it can supersede instead. Only exact duplicates are merged automatically (§7.3).
    if (!it.supersedes && !slotted) {
      const near = current.find((m) => m.kind === it.kind && m.about[0] === about[0] && similarity(m.text, it.text) >= NEAR_DUPLICATE);
      if (near) { report.warnings.push({ path, message: `Similar to ${near.id} ("${oneLine(near.text).slice(0, 80)}"). If this replaces it, save again with supersedes: "${near.id}", or forget one.`, possible_duplicate: near.id }); saving(store.db, "near_duplicate"); }
    }
    const hint = kindHint(it.kind, it.text);
    if (hint) { report.warnings.push({ path, message: hint.message }); saving(store.db, `kind_hint_${hint.id}`); }
    saving(store.db, `saved_${it.kind}`);
    const confirmed = !proposed;
    const prov = provenance(src);
    if (confirmed && it.kind === "rule") prov.confirmed_by = { kind: "human", via: space.kind === "shared" ? "review_ui" : "trusted_connection", at: now, user: ctx.conn.user };
    const m: Memory = {
      id: newId("mem"), kind: it.kind, text: it.text.trim(), detail: it.detail ?? null, key, about, scope, space: space.id,
      state: confirmed ? "confirmed" : "proposed", valid_from: it.valid_from ?? null, valid_to: it.valid_to ?? null, supersedes,
      usage: { helpful_count: 0, last_helpful_at: null }, provenance: prov, created_at: now, updated_at: now, extensions: {},
    };
    store.put("memory", m);
    if (confirmed && person) for (const o of policy.replaces(m)) end(o, "superseded");
    if (it.handle) handles.set(it.handle, m.id);
    report.created.push({ path, handle: it.handle, id: m.id, kind: "memory", state: m.state, space: access.path(space.id) });
  }));

  // links
  (input.links ?? []).forEach((it, i) => run(`/links/${i}`, undefined, () => {
    const path = `/links/${i}`;
    const warn = (message: string) => report.warnings.push({ path, message });
    if (!it.type || !it.from || !it.to) throw new Skip("invalid_input", "Links need type, from and to");
    if (!str(it.type, 100) || (it.label !== undefined && it.label !== null && !str(it.label, 300))) throw new Skip("invalid_input", "type (100) or label (300 characters) is too long");
    checkSecret("label", it.label); checkDates(it); checkSource(it.source ?? input.source);
    const space = targetSpace(path, it.space);
    const from = ref(it.from, space.id, "from"), to = ref(it.to, space.id, "to");
    const type = normType(it.type, warn);
    const existing = store.links([space.id]).find((l) => isCurrent(l) && l.type === type && l.from === from.id && l.to === to.id);
    if (existing) { report.merged.push({ path, id: existing.id, reason: "duplicate_memory" }); return; }
    const l: Link = { id: newId("lnk"), type, from: from.id, to: to.id, label: it.label ?? null, valid_from: it.valid_from ?? null,
                      valid_to: it.valid_to ?? null, space: space.id, provenance: provenance(it.source), created_at: now, updated_at: now, extensions: {} };
    store.put("link", l);
    report.created.push({ path, id: l.id, kind: "link", label: `${from.label} ${type} → ${to.label}`, space: access.path(space.id) });
  }));

  // moves (§4.7.4)
  (input.moves ?? []).forEach((it, i) => run(`/moves/${i}`, undefined, () => {
    const path = `/moves/${i}`;
    if (typeof it.ref !== "string") throw new Skip("invalid_input", "ref is required");
    if (it.ref.startsWith("skl_")) throw new Skip("unsupported", "Skills can't be moved yet. Save the skill in the other space with save_skill; an owner there confirms it.");
    if (it.ref.startsWith("spc_")) throw new Skip("unsupported", "Spaces can't be moved.");
    const rec = isId(it.ref) ? store.get(it.ref) : ref(it.ref, ctx.user.root_space, "Move");
    if (!rec || !access.readable.has(rec.space)) throw new Skip("not_found", `"${it.ref}" matches no record`);
    if (!access.writable.has(rec.space)) throw new Skip("forbidden_space", `Space "${access.path(rec.space)}" is not writable`);
    const to = targetSpace(path, it.space);
    const from = access.path(rec.space);
    const state = moveRecord(rec, to);
    if (state === "done" && isConfirmedRule(rec) && (store.get(rec.id) as Memory).state === "proposed") report.warnings.push({ path, message: `${ARRIVED} an owner of ${access.path(to.id)} confirms it.` });
    report.moved.push({ path, id: rec.id, from, to: access.path(to.id), state });
  }));

  // bulk (§5.4.4.1): one selection, then a move and/or a re-tag of every selected record
  (input.bulk ?? []).forEach((it, i) => run(`/bulk/${i}`, undefined, () => {
    const path = `/bulk/${i}`;
    if (!it || typeof it !== "object") throw new Skip("invalid_input", "Each bulk item is an object with select");
    const unknown = Object.keys(it).filter((k) => !["select", "move_to", "add_about", "remove_about", "max"].includes(k));
    if (unknown.length) throw new Skip("invalid_input", `Unknown bulk fields: ${unknown.join(", ")}`);
    const max = it.max ?? 100;
    if (!Number.isInteger(max) || max < 1 || max > LIMITS.max_bulk_records) throw new Skip("invalid_input", `max must be between 1 and ${LIMITS.max_bulk_records}`);
    const isRefs = (v: unknown) => v === undefined || (Array.isArray(v) && v.every((x) => typeof x === "string") && v.length <= 20);
    if (!isRefs(it.add_about) || !isRefs(it.remove_about)) throw new Skip("invalid_input", "add_about and remove_about are lists of at most 20 entity refs");
    const retag = !!(it.add_about?.length || it.remove_about?.length);
    if (!it.move_to && !retag) throw new Skip("invalid_input", "A bulk item needs move_to, add_about or remove_about");
    const to = it.move_to ? targetSpace(path, it.move_to) : undefined;
    const add = (it.add_about ?? []).map((r) => ref(r, to?.id ?? ctx.user.root_space, "add_about").id);
    const remove = (it.remove_about ?? []).map((r) => ref(r, to?.id ?? ctx.user.root_space, "remove_about").id);
    const { records, skipped } = selectBulk(ctx, it.select);
    if (records.length > max)
      throw new CFError("limit_exceeded", `${records.length} records match, more than max (${max}). Narrow the selection, or raise max up to ${LIMITS.max_bulk_records}.`, { details: { matched: records.length } });
    const skip = (code: string) => { skipped[code] = (skipped[code] ?? 0) + 1; };
    const entry = { path, matched: records.length, moved: { done: 0, proposed: 0 }, retagged: 0,
                    skipped: { count: 0, by_code: skipped } as { count: number; by_code: Record<string, number>; reasons?: string[] }, review_group: undefined as string | undefined,
                    sample_ids: records.slice(0, 50).map((r) => r.id), truncated: false };
    const group = newId("rvg");
    let taking = 0, arrived = false;
    refused.clear();
    let listed = 0;
    const list = (arr: Record<string, unknown>[], x: Record<string, unknown>) => { if (listed < 50) { arr.push(x); listed++; } else entry.truncated = true; };
    for (const rec0 of records) {
      // Re-tag first (in place, §7.4), then move: a proposed move leaves the record where it is until confirmed.
      let rec = rec0;
      if (retag) {
        if (!rec.id.startsWith("mem_")) { if (!to) skip("invalid_input"); }
        else {
          const m = rec as Memory;
          if (remove.includes(m.about[0])) { skip("invalid_input"); continue; }   // the main subject stays
          const about = [...m.about.filter((a) => !remove.includes(a)), ...add.filter((a) => !m.about.includes(a))];
          const uniq = [...new Set(about)];
          if (JSON.stringify(uniq) !== JSON.stringify(m.about)) {
            rec = { ...m, about: uniq, updated_at: now };
            store.put("memory", rec);
            entry.retagged++;
            list(report.updated, { path, id: m.id, changed: ["about"] });
          }
        }
      }
      if (to && rec.space !== to.id) {
        let state: "done" | "proposed";
        // One record that may not move doesn't stop the others; its reason is given once below.
        try { state = moveRecord(rec, to, group); }
        catch (e) { if (!(e instanceof Skip)) throw e; skip(e.code); refused.add(e.message); continue; }
        const plan = state === "proposed" ? policy.planMove(rec, to) : undefined;
        if (plan?.refuse === undefined && plan?.widens === false) taking++;
        if (state === "done" && isConfirmedRule(rec) && (store.get(rec.id) as Memory).state === "proposed") arrived = true;
        entry.moved[state]++;
        list(report.moved, { path, id: rec.id, from: access.path(rec.space), to: access.path(to.id), state });
      }
    }
    entry.skipped.count = Object.values(skipped).reduce((a, b) => a + b, 0);
    if (refused.size) entry.skipped.reasons = [...refused].slice(0, 3);
    if (entry.moved.proposed && !input.dry_run) entry.review_group = group;
    if (entry.skipped.count) report.warnings.push({ path, message: `${entry.skipped.count} selected record${entry.skipped.count === 1 ? " was" : "s were"} left unchanged: ${Object.entries(skipped).map(([k, v]) => `${v} ${k}`).join(", ")}.${[...refused].slice(0, 3).map((x) => ` ${x}`).join("")}` });
    if (arrived) report.warnings.push({ path, message: `${ARRIVED} an owner of ${access.path(to!.id)} confirms it.` });
    for (const [n, what] of [[entry.moved.proposed - taking, "let more people see"], [taking, "take away from others"]] as const)
      if (n) report.warnings.push({ path, message: `${n} move${n === 1 ? "" : "s"} would ${what} ${n === 1 ? "a record, so it waits" : "records, so they wait"} for the person to confirm${input.dry_run ? "" : ` (review group ${group})`}.` });
    report.bulk.push(Object.fromEntries(Object.entries(entry).filter(([, v]) => v !== undefined)));
  }));

  // helpful (§7.6)
  (input.helpful ?? []).forEach((id, i) => run(`/helpful/${i}`, undefined, () => {
    if (input.helpful!.indexOf(id) !== i) return;
    const m = store.get(id) as Memory | undefined;
    if (!m || !id.startsWith("mem_") || !access.readable.has(m.space)) throw new Skip("not_found", `"${id}" matches no memory`);
    if (!firstHelpfulToday(store, ctx.conn, id)) return;
    store.put("memory", { ...m, usage: { helpful_count: m.usage.helpful_count + 1, last_helpful_at: now } });
  }));

  // Bulk items are summed up per item below, not per record.
  const n = (k: keyof typeof report, kind?: string) => report[k]
    .filter((x) => (!kind || (x as { kind?: string }).kind === kind) && !String((x as { path?: string }).path ?? "").startsWith("/bulk/")).length;
  const parts = [
    n("created") && `created ${[["memory", "memories"], ["entity", "entities"], ["link", "links"], ["space", "spaces"]].map(([k, p]) => n("created", k) ? `${n("created", k)} ${n("created", k) === 1 ? k.replace("memory", "memory").replace("entity", "entity") : p}` : "").filter(Boolean).join(", ")}`,
    n("updated") && `updated ${n("updated")}`, n("merged") && `merged ${n("merged")}`, n("moved") && `moved ${n("moved")}`,
    n("ended") && `ended ${n("ended")}`, n("skipped") && `skipped ${n("skipped")}`,
    ...report.bulk.map((b) => {
      const x = b as { path: string; matched: number; moved: { done: number; proposed: number }; retagged: number; skipped: { count: number } };
      const what = [x.moved.done && `moved ${x.moved.done}`, x.moved.proposed && `${x.moved.proposed} moves waiting for review`,
                    x.retagged && `re-tagged ${x.retagged}`, x.skipped.count && `left ${x.skipped.count} unchanged`].filter(Boolean).join(", ");
      return `${x.path.slice(1)}: ${x.matched} selected${what ? `, ${what}` : ""}`;
    }),
  ].filter(Boolean);
  const pending = ctx.pendingReviewCount();
  const { bulk, ...rest } = report;
  return {
    ok: report.skipped.length === 0,
    summary: (input.dry_run ? "dry run: " : "") + (parts.join("; ") || "nothing to do"),
    ...rest,
    ...(input.bulk?.length ? { bulk } : {}),
    ...(pending ? { pending_review: { count: pending, ...(ctx.reviewUrl ? { url: ctx.reviewUrl } : {}) } } : {}),
  };
}

/**
 * What an AI tool reads after saving. Many clients show the model only this text, so what still needs a person, and what
 * it could do better, is said here and not only in the structured result.
 */
export function rememberText(ctx: Ctx, input: RememberIn, r: ReturnType<typeof remember>): string {
  const lines = [r.summary, ...r.skipped.map((s) => `skipped ${s.path}: ${s.code}: ${s.message}`)];
  const where = ctx.reviewUrl ? `at ${ctx.reviewUrl}` : "with `ctxfed review`";
  const waiting = r.created.filter((c) => c.state === "proposed");
  const isRule = (c: Record<string, unknown>) => input.memories?.[Number(String(c.path).split("/")[2])]?.kind === "rule";
  const bySpace = new Map<string, number>();
  for (const c of waiting.filter(isRule)) bySpace.set(String(c.space), (bySpace.get(String(c.space)) ?? 0) + 1);
  for (const [space, n] of bySpace)
    lines.push(`${n} rule${n === 1 ? "" : "s"} in ${space} saved as proposed, not in force yet: ${n === 1 ? "it applies" : "they apply"} once ${space.startsWith("~") ? "the person confirms" : `an owner of ${space} confirms`} ${n === 1 ? "it" : "them"} ${where}. Tell the person.`);
  const other = waiting.length - [...bySpace.values()].reduce((a, b) => a + b, 0);
  if (other) lines.push(`${other} ${other === 1 ? "memory waits" : "memories wait"} for a person to confirm ${other === 1 ? "it" : "them"} ${where}.`);
  const moves = r.moved.filter((m) => m.state === "proposed" && !String(m.path).startsWith("/bulk/")).length;
  if (moves) lines.push(`${moves} move${moves === 1 ? " waits" : "s wait"} for the person to confirm ${where}.`);
  // At the terminal the command prints the warnings itself.
  if (!isPerson(ctx.conn)) {
    lines.push(...r.warnings.slice(0, 10).map((w) => `note ${w.path}: ${w.message}`));
    if (r.warnings.length > 10) lines.push(`and ${r.warnings.length - 10} more notes in the structured result.`);
  }
  return lines.join("\n");
}

export function forget(ctx: Ctx, args: { ref: string; mode?: "end" | "delete"; cascade?: boolean; reason?: string }) {
  const { access, store, resolver } = ctx;
  const mode = args.mode ?? "end";
  if (mode !== "end" && mode !== "delete") throw new CFError("invalid_input", 'mode must be "end" or "delete"');
  const rec = isId(args.ref) ? store.get(args.ref) : resolver.entityOrThrow(args.ref);
  if (!rec || !access.readable.has(rec.space)) throw new CFError("not_found", `"${args.ref}" matches no record`);
  if (!access.writable.has(rec.space)) throw new CFError("forbidden_space", `Space "${access.path(rec.space)}" is not writable`);
  const now = nowIso();
  const affected: { id: string; kind: RecordType }[] = [{ id: rec.id, kind: recordType(rec.id) }];
  const policy = new Policy(store, access, whoOf(ctx.conn));
  const no = policy.retireRecordRefusal(rec);
  if (no) throw new CFError("conflict", no);
  // Others' records that point at this entity (in spaces this connection can't write, e.g. someone's personal space)
  // are never ended or deleted: on delete, they only lose the reference, so nothing dangles.
  const foreign: { mems: Memory[]; links: Link[] } = { mems: [], links: [] };
  if (rec.id.startsWith("ent_")) {
    const refMems = store.memories(access.byId.keys()).filter((m) => isCurrent(m) && m.scope.includes(rec.id));
    const refLinks = store.links(access.byId.keys()).filter((l) => isCurrent(l) && (l.from === rec.id || l.to === rec.id));
    // The owner of the space it is in may always let go of it. Rules of others that apply to it then aren't theirs to end:
    // they are treated like records in spaces this caller can't write.
    const mine = policy.ownsEntity(rec as Entity);
    const theirs = (m: Memory) => mine && !!policy.retireRecordRefusal(m);
    const mems = refMems.filter((m) => access.writable.has(m.space) && !theirs(m));
    const links = refLinks.filter((l) => access.writable.has(l.space));
    foreign.mems = refMems.filter((m) => !access.writable.has(m.space) || theirs(m));
    foreign.links = refLinks.filter((l) => !access.writable.has(l.space));
    if ((mems.length || links.length) && !args.cascade)
      throw new CFError("conflict", "This entity has current scoped memories or links; pass cascade: true", {
        would_affect: { memories: mems.length, links: links.length,
                        sample: [...mems, ...links].filter((r) => access.readable.has(r.space)).slice(0, 5).map((r) => r.id) },
      });
    // Without the entity its rules apply nowhere, so ending it ends them: the same people decide, also for rules in shared
    // spaces this caller can't change.
    for (const m of [...mems, ...(mine ? [] : policy.guards(rec.id))]) {
      const why = policy.retireRecordRefusal(m);
      if (why) throw new CFError("conflict", `Confirmed rules apply to this. ${why}`);
    }
    for (const r of [...mems, ...links]) affected.push({ id: r.id, kind: recordType(r.id) });
  }
  for (const a of affected) {
    if (mode === "delete") store.delete(a.id);
    else { const r = store.get(a.id)!; if (isCurrent(r as Memory)) store.put(a.kind, ended(r, now, ctx.conn)); }
  }
  if (mode === "delete") {
    for (const m of foreign.mems) store.put("memory", withoutScope(m, (x) => x === rec.id, now));
    for (const l of foreign.links) store.delete(l.id);
  }
  return { mode, affected, summary: `${mode === "end" ? "ended" : "deleted"} ${affected.length} record${affected.length === 1 ? "" : "s"}` };
}

/**
 * A memory without references to entities that are being deleted. A rule whose whole scope goes ends instead of losing
 * it: with an empty scope it would apply everywhere (§4.6), which nobody asked for.
 */
export function withoutScope(m: Memory, gone: (id: string) => boolean, now = nowIso()): Memory {
  const scope = m.scope.filter((x) => !gone(x)), about = m.about.filter((x) => !gone(x));
  const everywhere = m.kind === "rule" && m.scope.length > 0 && !scope.length && isCurrent(m);
  const next = everywhere ? ended(m, now) : m;
  return { ...next, scope, about, ...(everywhere ? { extensions: { ...next.extensions, [ENDED_REASON]: "scope_deleted" } } : {}) };
}

/**
 * Checks and completes a document citation used as a memory's source (Knowledge Library §5.1, §9.2): the document must
 * be readable through this connection (else not_found, as if it didn't exist); a hash that matches no chunk of the
 * current version is kept with a warning; a missing hash and version are filled in from the chunk at `chunk`.
 */
function documentSource(ctx: Ctx, src: Source, warn: (m: string) => void): Source {
  const s = src as Source & { chunk?: unknown; hash?: unknown; version?: unknown; quote?: unknown };
  const ref = typeof s.id === "string" ? s.id : "";
  const [docId, anchorFromId] = ref.split("#");
  const doc = /^doc_[0-9A-Z]{26}$/.test(docId) ? ctx.knowledge.document(docId) : undefined;
  if (!doc || !ctx.access.readable.has(doc.space)) throw new CFError("not_found", `The cited document "${ref}" is not readable through this connection`);
  const anchor = typeof s.chunk === "string" ? s.chunk : anchorFromId;
  const out: Record<string, unknown> = { ...s, id: doc.id };
  if (anchor !== undefined) {
    if (typeof anchor !== "string" || !/^c[1-9][0-9]*$/.test(anchor)) throw new CFError("invalid_input", "chunk must be an anchor such as \"c3\"");
    out.chunk = anchor;
    const chunks = ctx.knowledge.chunks(doc.id);
    const at = chunks.find((c) => c.anchor === anchor);
    if (typeof s.hash === "string") {
      if (!chunks.some((c) => c.hash === s.hash)) warn(`The cited passage's hash matches no chunk of the current version of ${doc.id}; the document changed since it was read.`);
    } else if (at) { out.hash = at.hash; out.version ??= doc.source.version; }
    else warn(`${doc.id} has no chunk ${anchor}.`);
  }
  if (typeof s.quote === "string" && s.quote.length > 300) out.quote = s.quote.slice(0, 300);
  return out as unknown as Source;
}
