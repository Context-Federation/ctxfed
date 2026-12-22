// remember and forget (spec §5.4.4–5.4.5, §7).
import type { Ctx } from "./cf.js";
import { isId } from "./resolve.js";
import { findSecret } from "./secrets.js";
import type { AnyRecord, Entity, ErrorCode, Link, Memory, MemoryKind, Provenance, RecordType, Source, Space } from "./types.js";
import { AUTO_CONFIRM_KINDS, CFError, isConfirmedRule, LIMITS, MEMORY_KINDS, PERSON_CLIENTS } from "./types.js";
import type { DatabaseSync } from "node:sqlite";
import { count } from "./metrics.js";
import { searchHits } from "./search.js";
import { similarity } from "./text.js";
import { isCurrent, newId, normText, nowIso } from "./util.js";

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
const typeOfId = (id: string): RecordType => (id.startsWith("ent_") ? "entity" : id.startsWith("mem_") ? "memory" : "link");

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
      const r = store.get(id);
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
    const type = typeOfId(r.id);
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
    actor: ctx.conn.system_actor ? { kind: "system", client: ctx.conn.client, name: ctx.conn.system_actor.name } : { kind: "agent", client: ctx.conn.client },
    sources: [src ?? input.source].filter(Boolean) as Source[],
    confirmed_by: null,
  });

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
    if (!s || !access.readable.has(s.id)) throw new Skip("forbidden_space", `Space "${p}" is not readable through this connection`);
    if (!access.writable.has(s.id)) throw new Skip("forbidden_space", `Space "${p}" is not writable through this connection`);
    return s;
  };
  const ref = (r: string, writingSpace: string, what: string): Entity => {
    if (skippedHandles.has(r)) throw new Skip("not_found", `${what} "${r}" was skipped earlier in this call`);
    const res = resolver.entity(r, { handles, writingSpace });
    if (res.ok) return res.entity;
    if (res.code === "ambiguous") throw new Skip("ambiguous", `${what} "${r}" matches more than one entity`, { candidates: res.candidates!.map((e) => resolver.skeleton(e)) });
    throw new Skip("not_found", `${what} "${r}" matches no entity`, { suggestions: res.suggestions ?? [] });
  };
  const checkSecret = (field: string, v: unknown) => {
    if (typeof v !== "string") return;
    const hit = findSecret(v);
    if (hit) throw new Skip("secret_detected", `Field "${field}" looks like a credential (${hit}); not saved`);
  };
  /** Moves a record (§4.7.4): at once, or proposed when more people would see it, then confirmed by a person (§8.1). */
  const moveRecord = (rec: AnyRecord, to: Space, reviewGroup?: string): "done" | "proposed" => {
    const users = ctx.allUsers();
    const before = access.audience(rec.space, users), after = access.audience(to.id, users);
    if ([...after].some((u) => !before.has(u))) {
      // One waiting move per record and destination: asking again doesn't queue it twice.
      const dup = store.pendingMoves().find((m) => m.record === rec.id && m.to_space === to.id && m.by_user === ctx.conn.user);
      if (dup) store.deletePendingMove(dup.id);
      store.addPendingMove({ id: newId("mov"), record: rec.id, to_space: to.id, by_user: ctx.conn.user, created_at: now, review_group: reviewGroup ?? null });
      return "proposed";
    }
    store.put(typeOfId(rec.id), { ...rec, space: to.id, updated_at: now });
    return "done";
  };
  const end = (m: Memory, reason: "slot_replaced" | "superseded") => {
    store.put("memory", { ...m, valid_to: now, updated_at: now });
    report.ended.push({ id: m.id, reason });
  };

  // spaces
  (input.spaces ?? []).forEach((it, i) => run(`/spaces/${i}`, it.handle, () => {
    const parent = access.byPath(it.parent);
    if (!parent || !access.readable.has(parent.id)) throw new Skip("forbidden_space", `Parent space "${it.parent}" is not readable`);
    const role = access.role(ctx.conn.user, parent.id);
    if (parent.kind === "shared" && role !== "owner") throw new Skip("forbidden_space", "Only owners can create sub-spaces in a shared space");
    if (access.chain(parent.id).length >= LIMITS.max_space_depth) throw new Skip("limit_exceeded", "Space too deep");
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
  (input.entities ?? []).forEach((it, i) => run(`/entities/${i}`, it.handle, () => {
    const path = `/entities/${i}`;
    const warn = (message: string) => report.warnings.push({ path, message });
    // Size caps (implementation limits, not in the spec): keep one call from storing megabytes.
    const tooLong = (v: unknown, n: number) => typeof v === "string" && v.length > n;
    if (tooLong(it.label, 300) || tooLong(it.description, LIMITS.max_text_chars)) throw new Skip("invalid_input", "label (300) or description (2000 characters) is too long");
    if (Array.isArray(it.aliases) && (it.aliases.length > 50 || it.aliases.some((a: unknown) => tooLong(a, 300)))) throw new Skip("invalid_input", "At most 50 aliases of 300 characters");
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
  (input.memories ?? []).forEach((it, i) => run(`/memories/${i}`, it.handle, () => {
    const path = `/memories/${i}`;
    if (!MEMORY_KINDS.includes(it.kind)) throw new Skip("invalid_input", `kind must be one of ${MEMORY_KINDS.join(", ")}`);
    if (typeof it.text !== "string" || !it.text.trim()) throw new Skip("invalid_input", "text is required");
    if (it.text.length > LIMITS.max_text_chars) throw new Skip("invalid_input", `text is longer than ${LIMITS.max_text_chars} characters`);
    if ((it.detail ?? "").length > LIMITS.max_detail_chars) throw new Skip("invalid_input", `detail is longer than ${LIMITS.max_detail_chars} characters`);
    if (typeof it.key === "string" && it.key.length > 200) throw new Skip("invalid_input", "key is longer than 200 characters");
    checkSecret("key", it.key);
    checkSecret("text", it.text);
    checkSecret("detail", it.detail);
    const space = targetSpace(path, it.space);
    // A new version may keep the subjects of the one it replaces, by id, even those this connection can't read (a shared
    // memory about its author, say): the reference is already in the space, so nothing new is shown to anyone.
    const prev = it.supersedes ? store.get(it.supersedes) as Memory | undefined : undefined;
    const carried = new Set(prev && it.supersedes!.startsWith("mem_") && access.readable.has(prev.space) && prev.space === space.id ? [...prev.about, ...prev.scope] : []);
    const refId = (r: string, what: string) => (carried.has(r) && store.get(r) ? r : ref(r, space.id, what).id);
    const about = (it.about?.length ? it.about : ["me"]).map((r) => refId(r, "about"));
    const scope = (it.scope ?? []).map((r) => refId(r, "scope"));
    const key = it.key ?? null;
    const current = store.memories([space.id]).filter((m) => isCurrent(m));
    // A document citation (Knowledge Library §9.2): it must be readable here; it gets the chunk's hash and version when
    // they're missing; and a memory an AI tool drafts from a document always waits for a person.
    let src = it.source ?? input.source;
    if (src?.kind === "document") src = documentSource(ctx, src, (message) => report.warnings.push({ path, message }));
    const person = PERSON_CLIENTS.has(ctx.conn.client) && !ctx.conn.system_actor;
    const trusted = ctx.conn.trusted_for_rules && space.kind === "personal" && !ctx.conn.system_actor;
    const proposed = it.kind === "rule" ? !trusted : !AUTO_CONFIRM_KINDS.includes(it.kind) || (src?.kind === "document" && !person);
    // A person rejected this proposal from this document before (Knowledge Library §9.4): don't offer it again.
    if (src?.kind === "document" && proposed && src.id && ctx.knowledge.wasRejected(space.id, src.id, it.text.trim()))
      throw new Skip("conflict", "A person rejected this proposal from this document before, so it isn't offered again.", { details: { reason: "previously_rejected" } });

    // Duplicate → merge (§7.3)
    const dup = current.find((m) => m.kind === it.kind && normText(m.text) === normText(it.text) &&
      JSON.stringify(m.about) === JSON.stringify(about) && JSON.stringify([...m.scope].sort()) === JSON.stringify([...scope].sort()));
    if (dup) {
      if (src && !dup.provenance.sources.some((s) => JSON.stringify(s) === JSON.stringify(src)))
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
      const old = store.get(it.supersedes) as Memory | undefined;
      if (!old || !it.supersedes.startsWith("mem_") || !access.readable.has(old.space)) throw new Skip("not_found", `supersedes "${it.supersedes}" matches no memory`);
      if (!access.writable.has(old.space)) throw new Skip("forbidden_space", "The superseded memory's space is not writable");
      // A confirmed rule is the person's decision: an AI tool can propose its replacement, which takes over only when
      // the person confirms it (spec §8.1). Something other than a rule can't replace it from an AI tool at all.
      // A trusted connection counts as the person only for rules in their own personal spaces (old and new).
      const personHere = person
        || (ctx.conn.trusted_for_rules && space.kind === "personal" && access.byId.get(old.space)?.kind === "personal");
      if (isConfirmedRule(old) && !personHere) {
        if (it.kind !== "rule") throw new Skip("conflict", "Only a rule can replace a confirmed rule, and only the person can confirm that.");
        keepOld = true;
      }
      if (proposed && !keepOld && isCurrent(old)) report.warnings.push({ path, message: `${old.id} stays current until a person confirms this memory; then it ends.` });
      if (isCurrent(old) && !keepOld && !proposed) end(old, "superseded");
      if (keepOld) report.warnings.push({ path, message: `The confirmed rule ${old.id} stays in force until the person confirms this replacement; then it ends.` });
      saving(store.db, "supersedes");
      supersedes = old.id;
    }
    // Near-duplicate (same subject and kind, mostly the same words): saved, but the client is told which memory it
    // resembles so it can supersede instead. Only exact duplicates are merged automatically (§7.3).
    if (!it.supersedes && !slotted) {
      const near = current.find((m) => m.kind === it.kind && m.about[0] === about[0] && similarity(m.text, it.text) >= NEAR_DUPLICATE);
      if (near) { report.warnings.push({ path, message: `Similar to ${near.id} ("${near.text.slice(0, 80)}"). If this replaces it, save again with supersedes: "${near.id}", or forget one.`, possible_duplicate: near.id }); saving(store.db, "near_duplicate"); }
    }
    const hint = kindHint(it.kind, it.text);
    if (hint) { report.warnings.push({ path, message: hint.message }); saving(store.db, `kind_hint_${hint.id}`); }
    saving(store.db, `saved_${it.kind}`);
    const confirmed = !proposed;
    const prov = provenance(src);
    if (confirmed && it.kind === "rule") prov.confirmed_by = { kind: "human", via: "trusted_connection", at: now, user: ctx.conn.user };
    const m: Memory = {
      id: newId("mem"), kind: it.kind, text: it.text.trim(), detail: it.detail ?? null, key, about, scope, space: space.id,
      state: confirmed ? "confirmed" : "proposed", valid_from: it.valid_from ?? null, valid_to: it.valid_to ?? null, supersedes,
      usage: { helpful_count: 0, last_helpful_at: null }, provenance: prov, created_at: now, updated_at: now, extensions: {},
    };
    store.put("memory", m);
    if (it.handle) handles.set(it.handle, m.id);
    report.created.push({ path, handle: it.handle, id: m.id, kind: "memory", state: m.state, space: access.path(space.id) });
  }));

  // links
  (input.links ?? []).forEach((it, i) => run(`/links/${i}`, undefined, () => {
    const path = `/links/${i}`;
    const warn = (message: string) => report.warnings.push({ path, message });
    if (!it.type || !it.from || !it.to) throw new Skip("invalid_input", "Links need type, from and to");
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
    const rec = isId(it.ref) ? store.get(it.ref) : ref(it.ref, ctx.user.root_space, "Move");
    if (!rec || !access.readable.has(rec.space)) throw new Skip("not_found", `"${it.ref}" matches no record`);
    if (!access.writable.has(rec.space)) throw new Skip("forbidden_space", `Space "${access.path(rec.space)}" is not writable`);
    const to = targetSpace(path, it.space);
    const from = access.path(rec.space);
    const state = moveRecord(rec, to);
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
                    skipped: { count: 0, by_code: skipped }, review_group: undefined as string | undefined,
                    sample_ids: records.slice(0, 50).map((r) => r.id), truncated: false };
    const group = newId("rvg");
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
        const state = moveRecord(rec, to, group);
        entry.moved[state]++;
        list(report.moved, { path, id: rec.id, from: access.path(rec.space), to: access.path(to.id), state });
      }
    }
    entry.skipped.count = Object.values(skipped).reduce((a, b) => a + b, 0);
    if (entry.moved.proposed && !input.dry_run) entry.review_group = group;
    if (entry.skipped.count) report.warnings.push({ path, message: `${entry.skipped.count} selected record${entry.skipped.count === 1 ? " was" : "s were"} left unchanged: ${Object.entries(skipped).map(([k, v]) => `${v} ${k}`).join(", ")}.` });
    if (entry.moved.proposed) report.warnings.push({ path, message: `${entry.moved.proposed} move${entry.moved.proposed === 1 ? "" : "s"} would let more people see ${entry.moved.proposed === 1 ? "a record, so it waits" : "records, so they wait"} for the person to confirm${input.dry_run ? "" : ` (review group ${group})`}.` });
    report.bulk.push(Object.fromEntries(Object.entries(entry).filter(([, v]) => v !== undefined)));
  }));

  // helpful (§7.6)
  (input.helpful ?? []).forEach((id, i) => run(`/helpful/${i}`, undefined, () => {
    const m = store.get(id) as Memory | undefined;
    if (!m || !id.startsWith("mem_") || !access.readable.has(m.space)) throw new Skip("not_found", `"${id}" matches no memory`);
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

export function forget(ctx: Ctx, args: { ref: string; mode?: "end" | "delete"; cascade?: boolean; reason?: string }) {
  const { access, store, resolver } = ctx;
  const mode = args.mode ?? "end";
  if (mode !== "end" && mode !== "delete") throw new CFError("invalid_input", 'mode must be "end" or "delete"');
  const rec = isId(args.ref) ? store.get(args.ref) : resolver.entityOrThrow(args.ref);
  if (!rec || !access.readable.has(rec.space)) throw new CFError("not_found", `"${args.ref}" matches no record`);
  if (!access.writable.has(rec.space)) throw new CFError("forbidden_space", `Space "${access.path(rec.space)}" is not writable`);
  const now = nowIso();
  const typeOf = (id: string) => (id.startsWith("ent_") ? "entity" : id.startsWith("mem_") ? "memory" : "link") as "entity" | "memory" | "link";
  const affected: { id: string; kind: "entity" | "memory" | "link" }[] = [{ id: rec.id, kind: typeOf(rec.id) }];
  const person = PERSON_CLIENTS.has(ctx.conn.client);
  const needsPerson = "A confirmed rule can only be ended by the person, in the app (or with `ctxfed end <id>` in local mode). To change it, save the new rule with supersedes: it waits for their confirmation and replaces this one then.";
  if (isConfirmedRule(rec) && !person) throw new CFError("conflict", needsPerson);
  // Others' records that point at this entity (in spaces this connection can't write, e.g. someone's personal space)
  // are never ended or deleted: on delete, they only lose the reference, so nothing dangles.
  const foreign: { mems: Memory[]; links: Link[] } = { mems: [], links: [] };
  if (rec.id.startsWith("ent_")) {
    const refMems = store.memories(access.byId.keys()).filter((m) => isCurrent(m) && m.scope.includes(rec.id));
    const refLinks = store.links(access.byId.keys()).filter((l) => isCurrent(l) && (l.from === rec.id || l.to === rec.id));
    const mems = refMems.filter((m) => access.writable.has(m.space));
    const links = refLinks.filter((l) => access.writable.has(l.space));
    foreign.mems = refMems.filter((m) => !access.writable.has(m.space));
    foreign.links = refLinks.filter((l) => !access.writable.has(l.space));
    if ((mems.length || links.length) && !args.cascade)
      throw new CFError("conflict", "This entity has current scoped memories or links; pass cascade: true", {
        would_affect: { memories: mems.length, links: links.length,
                        sample: [...mems, ...links].filter((r) => access.readable.has(r.space)).slice(0, 5).map((r) => r.id) },
      });
    if (!person && mems.some(isConfirmedRule)) throw new CFError("conflict", `This entity has confirmed rules about it. ${needsPerson}`);
    for (const r of [...mems, ...links]) affected.push({ id: r.id, kind: typeOf(r.id) });
  }
  for (const a of affected) {
    if (mode === "delete") store.delete(a.id);
    else { const r = store.get(a.id)!; if (isCurrent(r as Memory)) store.put(a.kind, { ...r, valid_to: now, updated_at: now } as never); }
  }
  if (mode === "delete") {
    for (const m of foreign.mems) store.put("memory", { ...m, scope: m.scope.filter((x) => x !== rec.id), about: m.about.filter((x) => x !== rec.id) } as never);
    for (const l of foreign.links) store.delete(l.id);
  }
  return { mode, affected, summary: `${mode === "end" ? "ended" : "deleted"} ${affected.length} record${affected.length === 1 ? "" : "s"}` };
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
