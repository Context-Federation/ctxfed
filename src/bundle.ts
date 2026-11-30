// Export and import of *.cfcontext.json bundles (spec §11.1).
//
// Export covers every space the user can read (membership, not connection grants), ended records included.
// Import is idempotent (§7.3):
//   - records keep their ids, and an id that already exists is not imported again;
//   - the bundle's `user` entity maps to the importer's own `me` entity;
//   - an entity matching exactly one existing entity (same type, same label or alias) maps to it;
//   - a memory duplicating a current one (normalised text, space, kind, about, scope) is merged;
//   - personal sub-spaces are created as needed; shared spaces import only where the user is editor or owner.
// Imported rules always arrive as proposed: a file must not be able to give agents rules nobody confirmed (§8.1).
import { Access } from "./access.js";
import type { CF } from "./cf.js";
import { findSecret } from "./secrets.js";
import type { Connection, Entity, Link, Memory, Role, Space } from "./types.js";
import { SPEC_VERSION } from "./types.js";
import { isCurrent, newId, normText, nowIso } from "./util.js";

/** At most this many records per import: imports run inside one transaction on the request path. */
export const MAX_RECORDS = 50_000;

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
  proposed_rules: number;
  skipped: { id: string; reason: string }[];
}

function probe(cf: CF, user: string) {
  const conn: Connection = { user, granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "export" };
  return new Access(cf.store, conn);
}

export function exportBundle(cf: CF, user: string): Bundle {
  const u = cf.store.user(user);
  if (!u) throw new Error(`No user "${user}"`);
  const access = probe(cf, user);
  const readable = [...access.byId.values()].filter((s) => access.role(user, s.id));
  const ids = readable.map((s) => s.id);
  const members = cf.store.members();
  return {
    spec_version: SPEC_VERSION,
    exported_at: nowIso(),
    user: u.me,
    spaces: readable.map((s) => {
      const owns = s.kind === "personal" || access.role(user, s.id) === "owner";
      return { ...s, path: access.path(s.id), ...(owns && s.kind === "shared" ? { members: members.filter((m) => m.space === s.id).map(({ user, role }) => ({ user, role })) } : {}) };
    }),
    entities: cf.store.entities(ids),
    memories: cf.store.memories(ids),
    links: cf.store.links(ids),
    extensions: {},
  };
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
                                 merged: { entities: 0, memories: 0, links: 0 }, proposed_rules: 0, skipped: [] };
  const client = opts.client ?? "import";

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
      let local = localByPath().get(path);
      if (!local && path.startsWith("~/")) {
        const parentPath = path.slice(0, path.lastIndexOf("/"));
        const parent = localByPath().get(parentPath);
        if (parent && parent.kind === "personal") {
          const now = nowIso();
          local = { id: newId("spc"), name: s.name ?? s.slug, slug: s.slug, parent: parent.id, kind: "personal", inherit_members: true,
                    description: s.description ?? "", created_at: now, updated_at: now, extensions: s.extensions ?? {} };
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
      const matches = [...new Map([String(e.label ?? ""), ...(e.aliases ?? [])].map(normText)
        .flatMap((n) => byName.get(`${e.type}\u0000${n}`) ?? []).map((x) => [x.id, x] as const)).values()];
      if (matches.length === 1) { entityMap.set(e.id, matches[0].id); report.merged.entities++; continue; }
      const space = target(e.space);
      if (!space) { report.skipped.push({ id: e.id, reason: "space not imported" }); continue; }
      const secret = findSecret(textOf(e));
      if (secret) { report.skipped.push({ id: e.id, reason: `looks like a secret (${secret})` }); continue; }
      const id = state === "taken" ? newId("ent") : e.id;
      cf.store.put("entity", { ...e, id, space, scope: [], provenance: imported(e.provenance, client) });
      entityMap.set(e.id, id);
      created.add(id);
      report.created.entities++;
    }
    const mapRefs = (ids: string[] | undefined) => (ids ?? []).map((id) => entityMap.get(id) ?? (idState(id) === "here" ? id : undefined));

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
    const current = new Set(cf.store.memories(readable).filter((r) => isCurrent(r)).map(dupKey));
    const memoryMap = new Map<string, string>();
    for (const m of bundle.memories) {
      const state = idState(m.id);
      if (state === "here") { memoryMap.set(m.id, m.id); report.merged.memories++; continue; }
      const space = target(m.space);
      if (!space) { report.skipped.push({ id: m.id, reason: "space not imported" }); continue; }
      const about = mapRefs(m.about), scope = mapRefs(m.scope);
      if (about.includes(undefined) || scope.includes(undefined)) { report.skipped.push({ id: m.id, reason: "refers to an entity that wasn't imported" }); continue; }
      if (typeof m.text !== "string") { report.skipped.push({ id: m.id, reason: "text is missing" }); continue; }
      const secret = findSecret(textOf(m));
      if (secret) { report.skipped.push({ id: m.id, reason: `looks like a secret (${secret})` }); continue; }
      const rec: Memory = { ...m, id: state === "taken" ? newId("mem") : m.id, space, about: about as string[], scope: scope as string[],
                            supersedes: m.supersedes ? memoryMap.get(m.supersedes) ?? null : null, provenance: imported(m.provenance, client) };
      const dup = isCurrent(rec) && current.has(dupKey(rec));
      if (dup) { report.merged.memories++; continue; }
      if (rec.kind === "rule" && rec.state === "confirmed") { rec.state = "proposed"; report.proposed_rules++; }
      else if (rec.kind === "rule" && rec.state === "proposed") report.proposed_rules++;
      cf.store.put("memory", rec);
      memoryMap.set(m.id, rec.id);
      if (isCurrent(rec)) current.add(dupKey(rec));
      report.created.memories++;
    }

    // 4. Links.
    const linkKey = (l: { from: string; to: string; type: string }) => `${l.from}\u0000${l.to}\u0000${l.type}`;
    const currentLinks = new Set(cf.store.links(readable).filter((r) => isCurrent(r)).map(linkKey));
    for (const l of bundle.links) {
      const state = idState(l.id);
      if (state === "here") { report.merged.links++; continue; }
      const space = target(l.space);
      const from = mapRefs([l.from])[0], to = mapRefs([l.to])[0];
      if (!space || !from || !to) { report.skipped.push({ id: l.id, reason: !space ? "space not imported" : "endpoint not imported" }); continue; }
      if (isCurrent(l) && currentLinks.has(linkKey({ from, to, type: l.type }))) { report.merged.links++; continue; }
      const secret = findSecret(textOf(l));
      if (secret) { report.skipped.push({ id: l.id, reason: `looks like a secret (${secret})` }); continue; }
      cf.store.put("link", { ...l, id: state === "taken" ? newId("lnk") : l.id, from, to, space, provenance: imported(l.provenance, client) });
      if (isCurrent(l)) currentLinks.add(linkKey({ from, to, type: l.type }));
      report.created.links++;
    }
    return report;
  }, !!opts.dryRun);
}

function imported(p: Memory["provenance"] | undefined, client: string): Memory["provenance"] {
  return { actor: { kind: "import", client }, sources: [...(p?.sources ?? []), { kind: "bundle", note: `originally by ${p?.actor?.kind ?? "unknown"} via ${p?.actor?.client ?? "unknown"}` }],
           confirmed_by: null };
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
