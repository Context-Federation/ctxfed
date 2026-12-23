// Export and import of *.cfcontext.json bundles (spec §11.1).
//
// Export covers every space the user can read (membership, not connection grants), ended records included.
// Import is idempotent (§7.3):
//   - records keep their ids, and an id that already exists is not imported again;
//   - the bundle's `user` entity maps to the importer's own `me` entity;
//   - an entity matching exactly one existing entity (same type, same label or alias) maps to it;
//   - a memory duplicating a current one (normalised text, space, kind, about, scope) is merged;
//   - personal sub-spaces are created as needed; shared spaces import only where the user is editor or owner.
// A record is written field by field, never as it stands in the file: what every page reads is there and of the right type.
// Imported rules always arrive as proposed: a file must not be able to give agents rules nobody confirmed (§8.1).
import { Access } from "./access.js";
import type { CF } from "./cf.js";
import { findSecret } from "./secrets.js";
import { optStr, plain, roomForSources, sourceProblem, str, when } from "./shape.js";
import type { AnyRecord, Connection, Entity, Link, Memory, Provenance, Role, Source, Space } from "./types.js";
import { LIMITS, MEMORY_KINDS, SPEC_VERSION } from "./types.js";
import { isCurrent, newId, normText, nowIso } from "./util.js";

/** At most this many records per import: imports run inside one transaction on the request path. */
export const MAX_RECORDS = 50_000;

// The checks `remember` applies to what it writes (spec §11.1: import is a write). A record that fails is skipped.
const SPACE_SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
const ENTITY_SLUG = /^[a-z0-9][a-z0-9._-]{0,99}$/;
const TYPE = /^[a-z0-9][a-z0-9_]{0,59}$/;
const ids = (v: unknown) => v === undefined || v === null || (Array.isArray(v) && v.length <= 100 && v.every((x) => typeof x === "string"));

/** What is ours in `extensions` and says nothing about who did what: a file can't put words in somebody's mouth here. */
const OURS = "dev.contextfederation/", KEPT = new Set(["was_until", "was_updated", "ended_reason", "replaced_by", "merged_into"].map((k) => OURS + k));
const KNOWN = new Set(["id", "type", "label", "slug", "aliases", "description", "attributes", "scope", "space", "provenance", "created_at", "updated_at", "valid_from", "valid_to", "extensions",
  "kind", "text", "detail", "key", "about", "state", "supersedes", "usage", "from", "to"]);
/** Fields this server doesn't know: kept as they are (§3), as long as they are few. */
const others = (r: object) => Object.fromEntries(Object.entries(r).filter(([k]) => !KNOWN.has(k)));
const extensionsOf = (x: unknown) => Object.fromEntries(Object.entries(plain(x) ? x : {}).filter(([k, v]) => !k.startsWith(OURS) || (KEPT.has(k) && str(v, 100))));

/** What is wrong with the parts every record has. */
function recordProblem(r: AnyRecord): string | undefined {
  const p = r.provenance as unknown, sources = plain(p) ? p.sources : undefined;
  if ((p !== undefined && p !== null && !plain(p)) || (sources !== undefined && sources !== null && !Array.isArray(sources))) return "provenance is malformed";
  for (const s of (sources ?? []) as unknown[]) { const no = sourceProblem(s); if (no) return no; }
  if (!roomForSources((sources ?? []) as Source[])) return "it has too many sources";
  if (!when(r.valid_to) || !when((r as Memory).valid_from)) return "valid_from or valid_to is malformed";
  if (r.extensions !== undefined && r.extensions !== null && !plain(r.extensions)) return "extensions must be an object";
  if (JSON.stringify([others(r), extensionsOf(r.extensions)]).length > 4000) return "extensions and unknown fields are larger than 4000 characters";
  return undefined;
}
/** The same parts, as they are written here: nothing missing, and no date later than now. */
const common = (r: AnyRecord, now: string, provenance: Provenance) => {
  const past = (v: unknown) => { const t = typeof v === "string" && v.length <= 40 ? Date.parse(v) : NaN; return Number.isNaN(t) || t > Date.parse(now) ? now : new Date(t).toISOString(); };
  return { ...others(r), provenance, created_at: past(r.created_at), updated_at: past(r.updated_at), valid_to: r.valid_to ?? null, extensions: extensionsOf(r.extensions) };
};

function spaceProblem(s: Bundle["spaces"][number], path: string): string | undefined {
  const segs = path.split("/");
  if (segs.length > LIMITS.max_space_depth) return "space is nested too deeply";
  if (!segs.every((seg, i) => (i === 0 && seg === "~") || SPACE_SLUG.test(seg))) return "space path has characters a space slug can't";
  if (path !== "~" && (typeof s.slug !== "string" || s.slug !== segs[segs.length - 1])) return "space slug doesn't match its path";
  if (!optStr(s.name, 300) || !optStr(s.description, LIMITS.max_text_chars)) return "space name (300) or description (2000 characters) is too long";
  return undefined;
}

function entityProblem(e: Entity): string | undefined {
  if (typeof e.type !== "string" || !TYPE.test(e.type)) return "type must be lowercase letters, digits and _";
  if (typeof e.label !== "string" || !e.label.trim() || e.label.length > 300) return "label is missing or longer than 300 characters";
  if (e.slug !== undefined && e.slug !== null && (typeof e.slug !== "string" || !ENTITY_SLUG.test(e.slug))) return "slug must be lowercase letters, digits, dots, dashes or _";
  if (e.aliases !== undefined && e.aliases !== null && (!Array.isArray(e.aliases) || e.aliases.length > 50 || !e.aliases.every((a) => str(a, 300)))) return "at most 50 aliases of 300 characters";
  if (!optStr(e.description, LIMITS.max_text_chars)) return `description is longer than ${LIMITS.max_text_chars} characters`;
  if (e.attributes !== undefined && e.attributes !== null && (!plain(e.attributes) || !Object.values(e.attributes).every((v) => v === null || ["string", "number", "boolean"].includes(typeof v)) || JSON.stringify(e.attributes).length > 4000)) return "attributes must be an object of texts, numbers and true or false, under 4000 characters";
  if (!ids(e.scope)) return "scope is malformed";
  return recordProblem(e);
}

function memoryProblem(m: Memory): string | undefined {
  if (!MEMORY_KINDS.includes(m.kind)) return `kind must be one of ${MEMORY_KINDS.join(", ")}`;
  if (typeof m.text !== "string" || !m.text.trim()) return "text is missing";
  if (m.text.length > LIMITS.max_text_chars) return `text is longer than ${LIMITS.max_text_chars} characters`;
  if (!optStr(m.detail, LIMITS.max_detail_chars)) return `detail is longer than ${LIMITS.max_detail_chars} characters`;
  if (!optStr(m.key, 200)) return "key is longer than 200 characters";
  if (m.state !== "proposed" && m.state !== "confirmed") return "state must be proposed or confirmed";
  if (!ids(m.about) || !ids(m.scope) || !optStr(m.supersedes, 100)) return "about, scope or supersedes is malformed";
  return recordProblem(m);
}

function linkProblem(l: Link): string | undefined {
  if (typeof l.type !== "string" || !TYPE.test(l.type)) return "type must be lowercase letters, digits and _";
  if (typeof l.from !== "string" || typeof l.to !== "string") return "from and to are required";
  if (!optStr(l.label, 300)) return "label is longer than 300 characters";
  return recordProblem(l);
}

/** All text a record carries (nested values included), for the secrets guard. */
const textOf = (r: unknown): string => JSON.stringify(r, (k, v) => (k === "id" || k === "space" || k === "provenance" || k === "about" || k === "scope" || k === "from" || k === "to" || k === "supersedes" ? undefined : v));

export interface Bundle {
  spec_version: string;
  exported_at: string;
  user: string;
  spaces: (Space & { path?: string; members?: { user: string; role: Role }[] })[];
  entities: Entity[];
  memories: Memory[];
  links: Link[];
  extensions: Record<string, unknown>;
}

export interface ImportReport {
  dry_run: boolean;
  spaces_created: string[];
  created: { entities: number; memories: number; links: number };
  merged: { entities: number; memories: number; links: number };
  /** How many new memories, people and projects go to each space, by its path (0: only links between them). */
  into: Record<string, number>;
  /** Ids of what is new. */
  made: string[];
  proposed_rules: number;
  skipped: { id: string; reason: string }[];
}

/** Everything this person may read, whatever their connections are granted. */
export function probe(cf: CF, user: string) {
  const conn: Connection = { user, granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "export" };
  return new Access(cf.store, conn);
}

/** What a bundle says before its records. */
export function bundleHead(cf: CF, user: string): Pick<Bundle, "spec_version" | "exported_at" | "user" | "spaces"> {
  const u = cf.store.user(user);
  if (!u) throw new Error(`No user "${user}"`);
  const access = probe(cf, user);
  const readable = [...access.byId.values()].filter((s) => access.role(user, s.id));
  const members = cf.store.members();
  return {
    spec_version: SPEC_VERSION,
    exported_at: nowIso(),
    user: u.me,
    spaces: readable.map((s) => {
      const owns = s.kind === "personal" || access.role(user, s.id) === "owner";
      return { ...s, path: access.path(s.id), ...(owns && s.kind === "shared" ? { members: members.filter((m) => m.space === s.id).map(({ user, role }) => ({ user, role })) } : {}) };
    }),
  };
}
export function exportBundle(cf: CF, user: string): Bundle {
  const head = bundleHead(cf, user), ids = head.spaces.map((s) => s.id);
  return { ...head, entities: cf.store.entities(ids), memories: cf.store.memories(ids), links: cf.store.links(ids), extensions: {} };
}

/** Paths for the bundle's spaces, from the `path` field or rebuilt from parent + slug. */
function bundlePaths(spaces: Bundle["spaces"]): Map<string, string> {
  const byId = new Map(spaces.map((s) => [s.id, s]));
  const out = new Map<string, string>();
  const pathOf = (s: Bundle["spaces"][number], depth = 0): string => {
    if (s.path) return s.path;
    if (depth > 32) return s.slug;
    if (s.kind === "personal" && !s.parent) return "~";
    const parent = s.parent ? byId.get(s.parent) : undefined;
    return parent ? `${pathOf(parent, depth + 1)}/${s.slug}`.replace(/^~\//, "~/") : s.slug;
  };
  for (const s of spaces) out.set(s.id, pathOf(s));
  return out;
}

export function importBundle(cf: CF, user: string, input: unknown, opts: { dryRun?: boolean; client?: string } = {}): ImportReport {
  const bundle = validate(input);
  const u = cf.store.user(user);
  if (!u) throw new Error(`No user "${user}"`);
  const report: ImportReport = { dry_run: !!opts.dryRun, spaces_created: [], created: { entities: 0, memories: 0, links: 0 },
                                 merged: { entities: 0, memories: 0, links: 0 }, into: {}, made: [], proposed_rules: 0, skipped: [] };
  const now = nowIso(), actor = { kind: "import" as const, client: opts.client ?? "import", user };
  if (!opts.dryRun) cf.beforeStore({ kind: "import", user, bytes: JSON.stringify(bundle).length });

  return cf.store.tx(() => {
    const paths = bundlePaths(bundle.spaces);
    const spaceMap = new Map<string, string>();      // bundle space id → local space id
    const unwritable = new Set<string>();

    // 1. Spaces.
    let access = probe(cf, user);
    const localByPath = () => new Map([...access.byId.values()].filter((s) => access.role(user, s.id)).map((s) => [access.path(s.id), s]));
    const sorted = [...bundle.spaces].sort((a, b) => paths.get(a.id)!.split("/").length - paths.get(b.id)!.split("/").length);
    for (const s of sorted) {
      const path = paths.get(s.id)!;
      const bad = spaceProblem(s, path);
      if (bad) { unwritable.add(s.id); report.skipped.push({ id: s.id, reason: bad }); continue; }
      let local = localByPath().get(path);
      if (!local && path.startsWith("~/")) {
        const parentPath = path.slice(0, path.lastIndexOf("/"));
        const parent = localByPath().get(parentPath);
        if (parent && parent.kind === "personal" && !access.full(parent.id)) {
          local = { id: newId("spc"), name: s.name ?? s.slug, slug: s.slug, parent: parent.id, kind: "personal", inherit_members: true,
                    description: s.description ?? "", created_at: now, updated_at: now, extensions: {} };
          cf.store.putSpace(local);
          report.spaces_created.push(path);
          access = probe(cf, user);
        }
      }
      if (!local) { unwritable.add(s.id); report.skipped.push({ id: s.id, reason: `no space "${path}" here` }); continue; }
      const role = access.role(user, local.id);
      if (role !== "owner" && role !== "editor") { unwritable.add(s.id); report.skipped.push({ id: s.id, reason: `you can't write to "${path}"` }); continue; }
      spaceMap.set(s.id, local.id);
    }
    const target = (bundleSpace: string) => spaceMap.get(bundleSpace);
    const made = (id: string, space: string) => { const path = access.path(space); report.into[path] = (report.into[path] ?? 0) + (id.startsWith("lnk_") ? 0 : 1); report.made.push(id); };
    const readable = [...access.byId.keys()].filter((id) => access.role(user, id));
    const readableSet = new Set(readable);
    /** "here" = the id exists in a space this user can read. Someone else's record with the same id gets a fresh id. */
    const idState = (id: string): "here" | "taken" | "free" => {
      const rec = cf.store.get(id);
      return !rec ? "free" : readableSet.has(rec.space) ? "here" : "taken";
    };

    // 2. Entities.
    const entityMap = new Map<string, string>([[bundle.user, u.me]]);
    const byName = new Map<string, Entity[]>();
    for (const x of cf.store.entities(readable).filter((r) => isCurrent(r))) {
      for (const n of new Set([x.label, ...x.aliases].map(normText))) {
        const k = `${x.type}\u0000${n}`;
        byName.set(k, [...(byName.get(k) ?? []), x]);
      }
    }
    const created = new Set<string>();
    for (const e of bundle.entities) {
      if (e.id === bundle.user) continue;
      const state = idState(e.id);
      if (state === "here") { entityMap.set(e.id, e.id); report.merged.entities++; continue; }
      const matches = [...new Map([e.label, ...(Array.isArray(e.aliases) ? e.aliases : [])].filter((n) => typeof n === "string").map(normText)
        .flatMap((n) => byName.get(`${e.type}\u0000${n}`) ?? []).map((x) => [x.id, x] as const)).values()];
      if (matches.length === 1) { entityMap.set(e.id, matches[0].id); report.merged.entities++; continue; }
      const space = target(e.space);
      if (!space) { report.skipped.push({ id: e.id, reason: "space not imported" }); continue; }
      const bad = entityProblem(e);
      if (bad) { report.skipped.push({ id: e.id, reason: bad }); continue; }
      const secret = findSecret(textOf(e));
      if (secret) { report.skipped.push({ id: e.id, reason: `looks like a secret (${secret})` }); continue; }
      const id = state === "taken" ? newId("ent") : e.id;
      cf.store.put("entity", { ...common(e, now, imported(e.provenance, actor, now)), id, type: e.type, label: e.label, ...(e.slug ? { slug: e.slug } : {}), aliases: e.aliases ?? [], ...(e.description ? { description: e.description } : {}),
        attributes: Object.fromEntries(Object.entries(e.attributes ?? {}).filter(([, v]) => v !== null)), scope: [], space });
      entityMap.set(e.id, id);
      created.add(id);
      report.created.entities++; made(id, space);
    }
    const mapRefs = (ids: string[] | null | undefined) => (ids ?? []).map((id) => entityMap.get(id) ?? (idState(id) === "here" ? id : undefined));

    // Entity scopes are written once every entity is known.
    for (const e of bundle.entities) {
      const local = entityMap.get(e.id);
      if (!local || !created.has(local) || !e.scope?.length) continue;   // only entities this import created
      const rec = cf.store.get(local) as Entity;
      cf.store.put("entity", { ...rec, scope: mapRefs(e.scope).filter((x): x is string => !!x) });
    }

    // 3. Memories.
    const dupKey = (m: Pick<Memory, "space" | "kind" | "text" | "about" | "scope">) =>
      [m.space, m.kind, normText(m.text), [...m.about].sort().join(","), [...m.scope].sort().join(",")].join("\u0000");
    const current = new Set(cf.store.current(readable).map(dupKey));
    const memoryMap = new Map<string, string>();
    for (const m of bundle.memories) {
      const state = idState(m.id);
      if (state === "here") { memoryMap.set(m.id, m.id); report.merged.memories++; continue; }
      const space = target(m.space);
      if (!space) { report.skipped.push({ id: m.id, reason: "space not imported" }); continue; }
      const bad = memoryProblem(m);
      if (bad) { report.skipped.push({ id: m.id, reason: bad }); continue; }
      const about = mapRefs(m.about), scope = mapRefs(m.scope);
      if (about.includes(undefined) || scope.includes(undefined)) { report.skipped.push({ id: m.id, reason: "refers to an entity that wasn't imported" }); continue; }
      const secret = findSecret(textOf(m));
      if (secret) { report.skipped.push({ id: m.id, reason: `looks like a secret (${secret})` }); continue; }
      // How often it helped counts for the person's own: a file can't put itself first for everyone in a shared space.
      const u = m.usage as Partial<Memory["usage"]> | null | undefined, helped = access.byId.get(space)?.kind === "personal" && Number.isSafeInteger(u?.helpful_count) && u!.helpful_count! > 0 ? u!.helpful_count! : 0;
      const rec: Memory = { ...common(m, now, imported(m.provenance, actor, now)), id: state === "taken" ? newId("mem") : m.id, kind: m.kind, text: m.text, detail: m.detail ?? null, key: m.key ?? null,
                            about: about as string[], scope: scope as string[], space, state: m.state, valid_from: m.valid_from ?? null,
                            supersedes: m.supersedes ? memoryMap.get(m.supersedes) ?? null : null, usage: { helpful_count: helped, last_helpful_at: helped && u!.last_helpful_at && when(u!.last_helpful_at) ? u!.last_helpful_at : null } };
      const dup = isCurrent(rec) && current.has(dupKey(rec));
      if (dup) { report.merged.memories++; continue; }
      if (rec.kind === "rule" && rec.state === "confirmed") { rec.state = "proposed"; report.proposed_rules++; }
      else if (rec.kind === "rule" && rec.state === "proposed") report.proposed_rules++;
      cf.store.put("memory", rec);
      memoryMap.set(m.id, rec.id);
      if (isCurrent(rec)) current.add(dupKey(rec));
      report.created.memories++; made(rec.id, space);
    }

    // 4. Links.
    const linkKey = (l: { from: string; to: string; type: string }) => `${l.from}\u0000${l.to}\u0000${l.type}`;
    const currentLinks = new Set(cf.store.links(readable).filter((r) => isCurrent(r)).map(linkKey));
    for (const l of bundle.links) {
      const state = idState(l.id);
      if (state === "here") { report.merged.links++; continue; }
      const space = target(l.space);
      const bad = linkProblem(l);
      if (bad) { report.skipped.push({ id: l.id, reason: bad }); continue; }
      const from = mapRefs([l.from])[0], to = mapRefs([l.to])[0];
      if (!space || !from || !to) { report.skipped.push({ id: l.id, reason: !space ? "space not imported" : "endpoint not imported" }); continue; }
      if (isCurrent(l) && currentLinks.has(linkKey({ from, to, type: l.type }))) { report.merged.links++; continue; }
      const secret = findSecret(textOf(l));
      if (secret) { report.skipped.push({ id: l.id, reason: `looks like a secret (${secret})` }); continue; }
      const id = state === "taken" ? newId("lnk") : l.id;
      cf.store.put("link", { ...common(l, now, imported(l.provenance, actor, now)), id, type: l.type, from, to, label: l.label ?? null, valid_from: l.valid_from ?? null, space });
      if (isCurrent(l)) currentLinks.add(linkKey({ from, to, type: l.type }));
      report.created.links++; made(id, space);
    }
    return report;
  }, !!opts.dryRun);
}

/** Whoever brings a file in is the author here (§4.5); what the file says about where it came from is kept as a note, with the day. */
function imported(p: Provenance | null | undefined, actor: Provenance["actor"], at: string): Provenance {
  const say = (v: unknown) => (typeof v === "string" && v ? v.slice(0, 200) : "unknown");
  return { actor, sources: [...(p?.sources ?? []), { kind: "bundle", note: `originally by ${say(p?.actor?.kind)} via ${say(p?.actor?.client)}`, at } as Source], confirmed_by: null };
}

function validate(input: unknown): Bundle {
  const b = input as Partial<Bundle> | null;
  if (!b || typeof b !== "object") throw new Error("Not a bundle: expected a JSON object");
  if (typeof b.spec_version !== "string" || !b.spec_version.startsWith("0.2")) throw new Error(`Unsupported bundle version "${String(b?.spec_version)}" (this server reads 0.2)`);
  for (const k of ["spaces", "entities", "memories", "links"] as const) if (!Array.isArray(b[k])) throw new Error(`Not a bundle: "${k}" must be a list`);
  if (typeof b.user !== "string") throw new Error("Not a bundle: \"user\" is missing");
  const total = b.spaces!.length + b.entities!.length + b.memories!.length + b.links!.length;
  if (total > MAX_RECORDS) throw new Error(`Bundle too large: ${total} records (at most ${MAX_RECORDS} per import; split it)`);
  const idOk = (prefix: string) => (r: { id?: unknown }) => typeof r?.id === "string" && r.id.startsWith(prefix);
  if (!b.memories!.every(idOk("mem_")) || !b.entities!.every(idOk("ent_")) || !b.links!.every(idOk("lnk_")) || !b.spaces!.every(idOk("spc_"))) {
    throw new Error("Not a bundle: record ids must start with mem_, ent_, lnk_ or spc_");
  }
  return b as Bundle;
}
