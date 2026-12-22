// One space at a glance, for its page in the web app (GET /api/v1/spaces/:path/overview): who is in it, where things
// stand (the statuses, next steps and decisions of the space-focused brief agents get), what it knows about, what waits
// for this person, its documents and sources, its skills and the spaces inside it.
//
// Everything is computed from what the person can read: the space and its readable sub-spaces. Records in sub-spaces
// they can't read (restricted ones they aren't a member of) are not counted, listed or named anywhere, so the
// numbers can't leak hidden items (spec §4.7.3). Sources are shown to editors and owners only, as on the Knowledge
// page (Knowledge Library §7.5), and what an owner needs to manage people to owners only.
import { Access } from "../access.js";
import { contextBrief } from "../brief.js";
import type { CF } from "../cf.js";
import type { SourceView } from "../knowledge/sources.js";
import { confirmedOf, proposedOf, skillRecords, versions } from "../skills/store.js";
import { CFError, type Entity, type Link, type Memory, type Role } from "../types.js";
import { searchHits } from "../search.js";
import { byPlace, nameRefusal, spaceWords, typedName } from "../names.js";
import { fold } from "../text.js";
import { clock, isCurrent } from "../util.js";
import { membershipsInside, pendingSpaceInvites, spacesForUser } from "./accounts.js";
import { skillsForReview } from "./api-skills.js";
import { pendingFor } from "./review.js";
import { primaryEmail } from "./signin.js";

/** A status older than this many days is marked: it may need an update (Company brain design §3.3). */
export const STALE_DAYS = 30;
const THINGS = 8;
const DAY = 86_400_000;

type Pending = ReturnType<typeof pendingFor>;
type SkillsWaiting = ReturnType<typeof skillsForReview>;

/** What waits for this person's decision in a space's tree: proposals, moves into or out of it, and skill versions. */
function waitingIn(p: string, pending: Pending, skills: SkillsWaiting) {
  const inTreePath = (sp: string) => sp === p || sp.startsWith(`${p}/`);
  return [
    ...pending.proposed.filter((x) => inTreePath(x.space)).map((x) => ({ id: x.id, what: "proposal" as const, text: x.text, kind: x.kind, space: x.space, at: x.at,
                                                                     from_document: "citation" in x })),
    ...pending.moves.filter((x) => inTreePath(x.to) || inTreePath(x.from)).map((x) => ({ id: x.id, what: "move" as const, text: x.label, kind: "move", space: x.to, at: "", from_document: false })),
    ...skills.filter((x) => inTreePath(x.space)).map((x) => ({ id: x.skill, what: "skill" as const, text: x.name, kind: "skill", space: x.space, at: x.at,
                                                              from_document: false, version: x.version })),
  ];
}

const webAccess = (cf: CF, user: string) => new Access(cf.store, { user, granted: spacesForUser(cf, user).map((s) => s.path), default_write_space: "~",
                                                                     elicitation: false, trusted_for_rules: false, client: "web" });

/** How many things wait for this person in each space they can read, counted as on the space's page. */
export function needsYou(cf: CF, user: string): (path: string) => number {
  const pending = pendingFor(cf, user), skills = skillsForReview(cf, user);
  return (path) => waitingIn(path, pending, skills).length;
}

const SUGGEST_MAX = 100;
// Link types are free words for AI tools, so family is recognised by its words, whichever way the link points: wife_of,
// son_of, sister_in_law_of. A type with any other word in it (business_partner_of) isn't family.
const FAMILY = new Set(("partner spouse married wife husband engaged fiance fiancee fianc girlfriend boyfriend dating parent mother father mum mom dad child son daughter " +
  "sibling brother sister twin grandparent grandmother grandfather grandma grandpa grandchild grandson granddaughter aunt uncle niece nephew cousin " +
  "relative relatives family stepmother stepfather stepson stepdaughter stepbrother stepsister godmother godfather godparent godchild").split(" "));
const FILLER = new Set("of to with is in law ex step half grand great foster related".split(" "));
function isFamily(type: string): boolean {
  const words = type.toLowerCase().split(/[^a-z]+/).filter(Boolean);
  return words.some((w) => FAMILY.has(w)) && words.every((w) => FAMILY.has(w) || FILLER.has(w));
}

/** The person and everyone linked to them as family, also through each other (a partner's sister). */
function familyOf(meId: string, links: Link[]): Set<string> {
  const out = new Set([meId]), kin = links.filter((l) => isFamily(l.type));
  for (let n = 0; n < out.size;) {
    n = out.size;
    for (const l of kin) if (out.has(l.from) !== out.has(l.to)) { out.add(l.from); out.add(l.to); }
  }
  return out;
}

/**
 * Personal items that look as if they belong in a shared space (Company brain design §2.2, step 2), for its owners:
 * things in their personal space whose name matches the space's name, what is saved about them or
 * linked to them, and what a search on the space's name finds there (`weak`: it only mentions the name). Only a suggestion: nothing moves until the
 * owner picks items and moves them. Left out: items with a move already waiting, the person themselves and memories
 * mainly about them, and their family with everything about them.
 */
export function moveSuggestions(cf: CF, user: string, path: string) {
  const access = webAccess(cf, user);
  const space = access.byPath(path);
  if (!space || !access.readable.has(space.id)) throw new CFError("not_found", "That space doesn't exist or you can't see it.");
  if (space.kind !== "shared") throw new CFError("invalid_input", "Only shared spaces take items from your personal space.");
  if (access.role(user, space.id) !== "owner") throw new CFError("forbidden_space", "Only owners of this space see what could move here.");
  const personal = [...access.readable].filter((id) => access.root(id).kind === "personal");
  const meId = cf.store.user(user)!.me;
  const waiting = new Set(cf.store.pendingMoves().map((m) => m.record));
  const links = (cf.store.links(personal) as Link[]).filter((l) => isCurrent(l));
  const family = familyOf(meId, links);
  const entities = (cf.store.entities(personal) as Entity[]).filter((e) => isCurrent(e) && !family.has(e.id) && !waiting.has(e.id));
  const memories = cf.store.current(personal).filter((m) => !m.about.some((a, i) => family.has(a) && (i === 0 || a !== meId)) && !waiting.has(m.id));
  const byId = new Map<string, Entity>([...entities].map((e) => [e.id, e]));

  // Names to look for: this space's own. What looks like the space around it is offered there: an inner space is often for
  // fewer people, and "the whole company" in it would be a mistake.
  const names = new Set([fold(space.slug), fold(space.name)]);
  const norm = (t: string) => fold(t).replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const matches = (e: Entity) => [e.label, ...(e.aliases ?? [])].some((l) => { const w = ` ${norm(l)} `; return [...names].some((n) => n && w.includes(` ${norm(n)} `)); });

  const reasons = new Map<string, string>(), weak = new Set<string>();
  const add = (id: string, why: string) => { if (!reasons.has(id)) reasons.set(id, why); };
  const named = entities.filter(matches);
  for (const e of named) add(e.id, `Named like ${spaceWords(space)}`);
  const namedIds = new Set(named.map((e) => e.id));
  // One hop: things linked to a matching entity (a project of the company, a person who works there).
  for (const l of links) {
    if (namedIds.has(l.from) && byId.has(l.to)) add(l.to, `Linked to ${byId.get(l.from)!.label}`);
    if (namedIds.has(l.to) && byId.has(l.from)) add(l.from, `Linked to ${byId.get(l.to)!.label}`);
  }
  const relevant = new Set(reasons.keys());
  for (const m of memories) { const a = m.about.find((x) => relevant.has(x)); if (a) add(m.id, `About ${byId.get(a)!.label}`); }

  // Search the personal space for the space's name (words only, top hits).
  const ctx = cf.ctx({ user, granted: ["~"], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "web" });
  const ok = new Set([...entities.map((e) => e.id), ...memories.map((m) => m.id)]);
  try {
    for (const h of searchHits(ctx, { query: space.name, spaces: ["~"] }).filter((x) => x.lex > 0).slice(0, 20)) if (ok.has(h.id) && !reasons.has(h.id)) { add(h.id, `Mentions ${space.name}`); weak.add(h.id); }
  } catch { /* a name with no words */ }

  const items = [...reasons.entries()].map(([id, reason]) => {
    const e = byId.get(id);
    if (e) return { id, record: "entity" as const, type: e.type, text: e.label, space: access.path(e.space), reason, weak: weak.has(id), updated_at: e.updated_at };
    const m = memories.find((x) => x.id === id)!;
    return { id, record: "memory" as const, type: m.kind, text: m.text, space: access.path(m.space), reason, weak: weak.has(id), updated_at: m.updated_at };
  }).sort((a, b) => Number(a.weak) - Number(b.weak) || Number(b.record === "entity") - Number(a.record === "entity") || b.updated_at.localeCompare(a.updated_at));
  return { space: access.path(space.id), total: items.length, items: items.slice(0, SUGGEST_MAX) };
}

/** The overview of one space for one person, or a not_found CFError when they can't read it. */
export function spaceOverview(cf: CF, user: string, path: string) {
  const access = webAccess(cf, user), conn = access.conn;
  const space = access.byPath(path);
  if (!space || !access.readable.has(space.id)) throw new CFError("not_found", "That space doesn't exist or you can't see it.");
  const role = access.role(user, space.id) as Role, own = role === "owner", shared = space.kind === "shared";
  const p = access.path(space.id);
  const now = clock.now().getTime(), staleBefore = new Date(now - STALE_DAYS * DAY).toISOString();
  const tree = [...access.readable].filter((id) => access.isDescendantOrSelf(id, space.id));
  const label = (id?: string) => (id && cf.store.user(id)?.label) || "someone";

  // Everyone with a role on the space, their own or from a parent. Emails, invitations and where else they are: owners only.
  const all = cf.store.members(), direct = new Map(all.filter((m) => m.space === space.id).map((m) => [m.user, m.role]));
  const parent = space.parent && access.readable.has(space.parent) ? space.parent : null;
  const members = !shared ? [] : cf.store.users().map((u) => ({ u, r: access.role(u.id, space.id) })).filter((x) => !!x.r)
    // `role`: what they can do here, whatever gives it to them. `direct`: what was set here, which can be less.
    .map(({ u, r }) => ({ user: u.id, label: u.label, role: r as Role, direct: direct.get(u.id) ?? null, you: u.id === user, inherited: !direct.has(u.id),
      // Through the space it is in: removing them here alone doesn't stop them seeing it.
      through: (own || u.id === user) && space.inherit_members && parent && access.role(u.id, parent) ? { name: access.called(parent), role: access.role(u.id, parent)! } : null,
      ...(own ? { email: primaryEmail(cf, u.id) ?? null, also_in: membershipsInside(access, space.id, u.id, all) } : {}) }))
    // By name, so that nobody changes places when what they can do changes.
    .sort((a, b) => Number(b.you) - Number(a.you) || a.label.localeCompare(b.label) || a.user.localeCompare(b.user));
  const invites = shared && own ? pendingSpaceInvites(cf, p).map((i) => ({ email: i.email, role: i.role, ...(i.invited_by === user ? {} : { invited_by: cf.store.user(i.invited_by)?.label ?? i.invited_by }) })) : [];

  // What it knows: people, projects and things with what is saved about each, the fullest first.
  const meId = cf.store.user(user)!.me;
  const entities = (cf.store.entities(tree) as Entity[]).filter((e) => isCurrent(e) && e.id !== meId);
  const confirmed = cf.store.current(tree).filter((m) => m.state === "confirmed");
  const aboutIt = new Map<string, Memory[]>();
  for (const m of confirmed) for (const a of m.about) aboutIt.set(a, [...(aboutIt.get(a) ?? []), m]);
  const stale = (id: string) => {
    const last = (aboutIt.get(id) ?? []).filter((m) => m.kind === "status" && m.about[0] === id).map((m) => m.updated_at).sort().at(-1);
    return !!last && last < staleBefore;
  };
  const things = entities.map((e) => ({ id: e.id, label: e.label, type: e.type, memories: aboutIt.get(e.id)?.length ?? 0, stale: stale(e.id), at: e.updated_at }))
    .sort((a, b) => b.memories - a.memories || b.at.localeCompare(a.at) || a.label.localeCompare(b.label)).slice(0, THINGS).map(({ at: _at, ...t }) => t);

  // Where things stand: what the space-focused brief picks (the same data agents get), statuses and next steps first. The
  // brief says a project's status and next step in one line, so its next step is added here, right after its status.
  const brief = contextBrief(cf.ctx(conn), { focus: `space:${p}`, max_tokens: 4000 });
  const readableNames = new Map((cf.store.entities(access.readable) as Entity[]).filter((e) => isCurrent(e)).map((e) => [e.id, e.label]));
  const standing = (brief.sections.find((x) => x.name === "focus")?.items ?? []).filter((i) => ["status", "handoff", "decision"].includes(i.kind ?? "")).flatMap((i) => {
    const m = cf.store.get(i.id) as Memory | undefined;
    const next = m?.kind === "status" ? (aboutIt.get(m.about[0]) ?? []).filter((x) => x.kind === "handoff" && x.about[0] === m.about[0]).sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0] : undefined;
    return [m, next].filter((x): x is Memory => !!x);
  }).map((m) => {
    const about = m.about[0] && readableNames.has(m.about[0]) && m.about[0] !== meId ? { id: m.about[0], label: readableNames.get(m.about[0])! } : null;
    return { id: m.id, kind: m.kind, text: m.text, about, by: label(m.provenance.actor.user), updated_at: m.updated_at, stale: m.kind === "status" && m.updated_at < staleBefore };
  }).sort((a, b) => Number(a.kind === "decision") - Number(b.kind === "decision"));

  const waiting = waitingIn(p, pendingFor(cf, user), skillsForReview(cf, user));

  const skills = skillRecords(cf.store, tree).filter((s) => isCurrent(s)).map((s) => {
    const vs = versions(cf.store, s.id), c = confirmedOf(vs);
    return { id: s.id, name: s.name, confirmed: c ? { version: c.version, by: label(c.provenance.confirmed_by?.user) } : null, pending: proposedOf(vs).map((v) => v.version) };
  }).sort((a, b) => a.name.localeCompare(b.name));

  // Documents: refused by a product's plan (beforeKnowledge) shows as unavailable, with its message, not an error.
  let knowledge: Record<string, unknown> | undefined;
  try { cf.hooks.beforeKnowledge?.({ action: "read", user, via: "web" }); }
  catch (e) { knowledge = { available: false, message: e instanceof CFError ? e.message : "Documents aren't available right now.", ...(e instanceof CFError && e.details ? { details: e.details } : {}) }; }
  if (!knowledge) {
    const usage = cf.knowledge.usage(tree), closed = cf.knowledgeClosed(user, space.id);
    const views: SourceView[] = [];
    if (role !== "reader" && cf.sources && !closed) {
      for (const id of tree) if (access.role(user, id) !== "reader") { try { views.push(...cf.sources.list(user, access.path(id))); } catch { /* not theirs to see */ } }
    }
    const current = (s: (typeof views)[number]) => s.state === "active" && (!("every_minutes" in s.schedule) || (!!s.last_ok_at && now - Date.parse(s.last_ok_at) <= 3 * s.schedule.every_minutes * 60_000));
    knowledge = { available: true, closed, documents: usage.documents, updated_at: cf.knowledge.documents(tree, { limit: 1 })[0]?.updated_at ?? null, writable: access.writable.has(space.id),
      sources: role === "reader" ? null : { enabled: !!cf.sources, items: views.map((s) => ({ id: s.id, name: s.name, space: s.space, state: s.state, running: s.running, current: current(s), last_ok_at: s.last_ok_at ?? null,
        last_run: s.last_run ? { finished_at: s.last_run.finished_at, outcome: s.last_run.outcome, errors: s.last_run.errors.slice(0, 3) } : null })) } };
  }

  const inside = tree.filter((id) => id !== space.id).map((id) => { const s = access.byId.get(id)!; return { path: access.path(id), name: spaceWords(s), description: s.description ?? "", restricted: s.kind === "shared" && !s.inherit_members }; })
    .sort((a, b) => byPlace(a.path, b.path));
  return {
    space: { path: p, name: spaceWords(space), typed: space.name, description: space.description ?? "", personal: !shared, restricted: shared && !space.inherit_members, parent: parent ? access.path(parent) : null,
             // The space around it, in words, also when this person isn't in it.
             outer: space.parent ? (parent ? spaceWords : (s: { slug: string }) => s.slug)(access.byId.get(space.parent)!) : null, created_at: space.created_at },
    you: { role, can_edit: own, can_write: access.writable.has(space.id) },
    members, invites, sub_spaces: inside, standing, things, review: { items: waiting.slice(0, 10), total: waiting.length }, knowledge, skills,
    // Every record they can see in it: what an owner reads before deleting it.
    counts: { entities: entities.length, memories: confirmed.length, records: (cf.store.db.prepare(`SELECT COUNT(*) AS n FROM records WHERE space IN (${tree.map(() => "?").join(",")})`).get(...tree) as { n: number }).n },
  };
}

/** Owners change what people call a shared space, and what it is for: the description agents read when choosing where to save
 *  (spec §4.7). The short name in links, paths and what AI tools say never changes. */
export function describeSpace(cf: CF, user: string, path: string, to: { name?: unknown; description?: unknown }) {
  if (to.name === undefined && to.description === undefined || (to.name !== undefined && typeof to.name !== "string") || (to.description !== undefined && typeof to.description !== "string")) throw new CFError("invalid_input", "Send name, description or both, as text.");
  const access = new Access(cf.store, { user, granted: spacesForUser(cf, user).map((s) => s.path), default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "web" });
  const space = access.byPath(path);
  if (!space || !access.readable.has(space.id)) throw new CFError("not_found", "That space doesn't exist or you can't see it.");
  if (access.role(user, space.id) !== "owner") throw new CFError("forbidden_space", "Only owners of this space can change its name or what it's for.");
  const description = to.description === undefined ? space.description : to.description.replace(/\s+/g, " ").trim(), name = to.name === undefined ? space.name : typedName(to.name);
  if ((description ?? "").length > 200) throw new CFError("invalid_input", "Keep it to 200 characters.");
  if (name !== space.name) {
    if (space.kind !== "shared") throw new CFError("invalid_input", "Only a shared space can be renamed.");
    const no = nameRefusal(name);
    if (no) throw new CFError("invalid_input", no);
  }
  const saved = { ...space, name, description, updated_at: new Date(clock.now()).toISOString() };
  cf.store.putSpace(saved);
  return { path: access.path(space.id), name: spaceWords(saved), description: description ?? "" };
}
