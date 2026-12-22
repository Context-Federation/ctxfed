// One space at a glance, for the web app's space overview page (GET /api/v1/spaces/:path/overview): who is in it,
// where things stand (the space-focused brief, the same lines agents get), what it knows about grouped by type with
// freshness, the gaps worth filling, its knowledge library and sources, what waits for review, its skills, the size
// of its graph and its latest changes, plus a getting-started checklist for shared spaces.
//
// Everything is computed from what the person can read: the space and its readable sub-spaces. Records in sub-spaces
// they can't read (restricted ones they aren't a member of) are not counted, listed or named anywhere, so the
// numbers can't leak hidden items (spec §4.7.3). Sources are shown to editors and owners only, as on the Knowledge
// page (Knowledge Library §7.5).
import { Access } from "../access.js";
import { contextBrief } from "../brief.js";
import type { CF } from "../cf.js";
import { confirmedOf, proposedOf, skillRecords, versions } from "../skills/store.js";
import { CFError, type Connection, type Entity, type Link, type Memory, type Role } from "../types.js";
import { searchHits } from "../search.js";
import { fold } from "../text.js";
import { clock, isCurrent } from "../util.js";
import { pendingSpaceInvites, spacesForUser } from "./accounts.js";
import { skillsForReview } from "./api-skills.js";
import { graphData } from "./graph.js";
import { pendingFor } from "./review.js";
import { primaryEmail } from "./signin.js";
import { timeline, type TimelineEvent } from "./timeline.js";

/** A status older than this many days is stale (Company brain design §3.3); `stale_days` changes it per request. */
export const STALE_DAYS = 30;
/** A project or repo updated within this many days counts as active even without a status. */
const ACTIVE_DAYS = 90;
const GAP_ITEMS = 20;
const TYPE_ITEMS = 8;
const DAY = 86_400_000;

export interface OverviewOptions {
  /** The person's connected AI tools and the spaces each was granted (hosted mode), for the checklist. */
  connections?: (user: string) => { granted: string[] }[];
  /** Days after which a status is stale (default 30). */
  staleDays?: number;
}

type EntityRef = { id: string; label: string; type: string; space: string; updated_at: string };

const citesDocument = (m: Memory) => m.provenance.sources.some((s) => s.kind === "document");

type Pending = ReturnType<typeof pendingFor>;
type SkillsWaiting = ReturnType<typeof skillsForReview>;

/** The records of a space and its readable sub-spaces, with the gaps and freshness figures the overview and the
 *  Spaces list share. Only what `access` can read is counted. */
function figures(cf: CF, access: Access, user: string, spaceId: string, staleBefore: string, activeAfter: string) {
  const tree = [...access.readable].filter((id) => access.isDescendantOrSelf(id, spaceId));
  const meId = cf.store.user(user)!.me;
  const entities = (cf.store.entities(tree) as Entity[]).filter((e) => isCurrent(e) && e.id !== meId);
  const entityIds = new Set(entities.map((e) => e.id));
  const memories = (cf.store.memories(tree) as Memory[]).filter((m) => isCurrent(m));
  const confirmed = memories.filter((m) => m.state === "confirmed");
  // Links count when both ends are readable (spec §4.7.5): the other end may be in another readable space.
  const readableEntities = new Set((cf.store.entities(access.readable) as Entity[]).filter((e) => isCurrent(e)).map((e) => e.id));
  const links = (cf.store.links(access.readable) as Link[]).filter((l) => isCurrent(l) && readableEntities.has(l.from) && readableEntities.has(l.to)
    && (entityIds.has(l.from) || entityIds.has(l.to)));
  const linked = new Set(links.flatMap((l) => [l.from, l.to]));

  const about = new Map<string, Memory[]>();
  for (const m of confirmed) for (const a of m.about) if (entityIds.has(a)) about.set(a, [...(about.get(a) ?? []), m]);
  const lastUpdated = (e: Entity) => [e.updated_at, ...(about.get(e.id) ?? []).map((m) => m.updated_at)].sort().at(-1)!;
  const ref = (e: Entity): EntityRef => ({ id: e.id, label: e.label, type: e.type, space: access.path(e.space), updated_at: lastUpdated(e) });
  const statusOf = (id: string) => (about.get(id) ?? []).filter((m) => m.kind === "status" && m.about[0] === id).sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];
  const nextOf = (id: string) => (about.get(id) ?? []).some((m) => m.kind === "handoff" && m.about[0] === id);

  // Gaps worth filling (each a list, never a score).
  const projects = entities.filter((e) => e.type === "project" || e.type === "repo");
  const activeProjects = projects.filter((e) => statusOf(e.id) || nextOf(e.id) || lastUpdated(e) >= activeAfter);
  const staleStatuses = confirmed.filter((m) => m.kind === "status" && m.about[0] && entityIds.has(m.about[0]) && m.updated_at < staleBefore
    && statusOf(m.about[0])?.id === m.id);
  const gap = (es: Entity[]) => ({ count: es.length, items: es.map(ref).sort((a, b) => a.label.localeCompare(b.label)).slice(0, GAP_ITEMS) });
  const byIdE = new Map(entities.map((e) => [e.id, e]));
  const gaps = {
    no_description: gap(entities.filter((e) => !e.description?.trim())),
    no_status: gap(projects.filter((e) => !statusOf(e.id))),
    stale_status: { count: staleStatuses.length, items: [...staleStatuses].sort((a, b) => a.updated_at.localeCompare(b.updated_at)).slice(0, GAP_ITEMS)
      .map((m) => ({ ...ref(byIdE.get(m.about[0])!), status: { id: m.id, text: m.text, updated_at: m.updated_at } })) },
    no_links: gap(entities.filter((e) => !linked.has(e.id))),
  };
  const freshness = { active_projects: activeProjects.length,
                      fresh: activeProjects.filter((e) => { const s = statusOf(e.id); return !!s && s.updated_at >= staleBefore; }).length,
                      stale_statuses: staleStatuses.length };
  return { tree, entities, entityIds, memories, confirmed, links, readableEntities, about, ref, staleStatuses, gaps, freshness };
}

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

/**
 * One compact line per space for the Spaces list (GET /api/v1/spaces/health): freshness, gaps, what waits for this
 * person and the documents, the same figures the overview shows. Each space counts itself and the sub-spaces this
 * person can read, nothing else, so a restricted sub-space they aren't in adds nothing.
 */
export function spacesHealth(cf: CF, user: string, opts: { staleDays?: number } = {}) {
  const access = webAccess(cf, user);
  const now = clock.now().getTime();
  const staleDays = Math.min(Math.max(Math.round(opts.staleDays ?? STALE_DAYS), 1), 365);
  const staleBefore = new Date(now - staleDays * DAY).toISOString();
  const activeAfter = new Date(now - ACTIVE_DAYS * DAY).toISOString();
  const pending = pendingFor(cf, user);
  const skills = skillsForReview(cf, user);
  let knowledgeOk = true;
  try { cf.hooks.beforeKnowledge?.({ action: "read", user }); } catch { knowledgeOk = false; }
  const spaces = [...access.readable].map((id) => {
    const p = access.path(id);
    const f = figures(cf, access, user, id, staleBefore, activeAfter);
    const g = f.gaps;
    return { path: p, freshness: f.freshness,
             gaps: g.no_description.count + g.no_status.count + g.no_links.count + g.stale_status.count,
             review: waitingIn(p, pending, skills).length,
             documents: knowledgeOk ? cf.knowledge.usage(f.tree).documents : null };
  }).sort((a, b) => Number(!a.path.startsWith("~")) - Number(!b.path.startsWith("~")) || a.path.localeCompare(b.path));
  return { stale_days: staleDays, spaces };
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
 * things in their personal space whose name matches the space's name (or its parents'), what is saved about them or
 * linked to them, and what a search on the space's name finds there. Only a suggestion: nothing moves until the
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
  const memories = (cf.store.memories(personal) as Memory[]).filter((m) => isCurrent(m) && !m.about.some((a, i) => family.has(a) && (i === 0 || a !== meId)) && !waiting.has(m.id));
  const byId = new Map<string, Entity>([...entities].map((e) => [e.id, e]));

  // Names to look for: this space's slug and name, and its parents' (a company's sub-space is about the company too).
  const names = new Set<string>();
  for (const id of access.chain(space.id)) { const s = access.byId.get(id)!; names.add(fold(s.slug)); names.add(fold(s.name)); }
  const norm = (t: string) => fold(t).replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const matches = (e: Entity) => [e.label, ...(e.aliases ?? [])].some((l) => { const w = ` ${norm(l)} `; return [...names].some((n) => n && w.includes(` ${norm(n)} `)); });

  const reasons = new Map<string, string>();
  const add = (id: string, why: string) => { if (!reasons.has(id)) reasons.set(id, why); };
  const named = entities.filter(matches);
  for (const e of named) add(e.id, `Named like ${space.name}`);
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
    for (const h of searchHits(ctx, { query: space.name, spaces: ["~"] }).filter((x) => x.lex > 0).slice(0, 20)) if (ok.has(h.id)) add(h.id, `Mentions ${space.name}`);
  } catch { /* a name with no words */ }

  const items = [...reasons.entries()].map(([id, reason]) => {
    const e = byId.get(id);
    if (e) return { id, record: "entity" as const, type: e.type, text: e.label, space: access.path(e.space), reason, updated_at: e.updated_at };
    const m = memories.find((x) => x.id === id)!;
    return { id, record: "memory" as const, type: m.kind, text: m.text, space: access.path(m.space), reason, updated_at: m.updated_at };
  }).sort((a, b) => Number(b.record === "entity") - Number(a.record === "entity") || b.updated_at.localeCompare(a.updated_at));
  return { space: access.path(space.id), total: items.length, items: items.slice(0, SUGGEST_MAX) };
}

/** The overview of one space for one person, or a not_found CFError when they can't read it. */
export function spaceOverview(cf: CF, user: string, path: string, opts: OverviewOptions = {}) {
  const conn: Connection = { user, granted: spacesForUser(cf, user).map((s) => s.path), default_write_space: "~", elicitation: false,
                             trusted_for_rules: false, client: "web" };
  const access = new Access(cf.store, conn);
  const space = access.byPath(path);
  if (!space || !access.readable.has(space.id)) throw new CFError("not_found", "That space doesn't exist or you can't see it.");
  const role = access.role(user, space.id) as Role;
  const p = access.path(space.id);
  const now = clock.now().getTime();
  const staleDays = Math.min(Math.max(Math.round(opts.staleDays ?? STALE_DAYS), 1), 365);
  const staleBefore = new Date(now - staleDays * DAY).toISOString();
  const activeAfter = new Date(now - ACTIVE_DAYS * DAY).toISOString();

  const f = figures(cf, access, user, space.id, staleBefore, activeAfter);
  const { tree, entities, memories, confirmed, links, readableEntities, about, staleStatuses, gaps } = f;
  const subSpaces = tree.filter((id) => id !== space.id).map((id) => ({ path: access.path(id), description: access.byId.get(id)!.description ?? "" }))
    .sort((a, b) => a.path.localeCompare(b.path));

  // Members: everyone with a role on the space (their own or from a parent). Emails and invites for owners only.
  const users = cf.store.users();
  const direct = new Map(cf.store.members().filter((m) => m.space === space.id).map((m) => [m.user, m.role]));
  const members = space.kind === "personal" ? [{ user, label: cf.store.user(user)?.label ?? user, role: "owner" as Role, inherited: false, you: true, email: null as string | null }]
    : users.map((u) => ({ u, r: access.role(u.id, space.id) })).filter((x) => !!x.r)
      .map(({ u, r }) => ({ user: u.id, label: u.label, role: r as Role, inherited: !direct.has(u.id), you: u.id === user,
                            email: role === "owner" ? primaryEmail(cf, u.id) ?? null : null }))
      .sort((a, b) => Number(b.you) - Number(a.you) || ["owner", "editor", "reader"].indexOf(a.role) - ["owner", "editor", "reader"].indexOf(b.role) || a.label.localeCompare(b.label));
  const invites = space.kind === "shared" && role === "owner" ? pendingSpaceInvites(cf, p).map((i) => ({ email: i.email, role: i.role })) : [];

  const ref = f.ref;
  // Entities by type, biggest groups first; inside each, the most recently updated first.
  const byType = new Map<string, Entity[]>();
  for (const e of entities) byType.set(e.type, [...(byType.get(e.type) ?? []), e]);
  const types = [...byType.entries()].map(([type, es]) => {
    const refs = es.map((e) => ({ ...ref(e), memories: about.get(e.id)?.length ?? 0 })).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    return { type, count: es.length, last_updated: refs[0].updated_at, items: refs.slice(0, TYPE_ITEMS) };
  }).sort((a, b) => b.count - a.count || a.type.localeCompare(b.type));

  // Where things stand: the space-focused brief's own lines (the same data agents get), with their age.
  const brief = contextBrief(cf.ctx(conn), { focus: `space:${p}`, max_tokens: 4000 });
  const focusItems = brief.sections.find((s) => s.name === "focus")?.items ?? [];
  const age = (id: string) => (cf.store.get(id) as Memory | undefined)?.updated_at ?? null;
  const standing = focusItems.filter((i) => i.kind === "status" || i.kind === "handoff").map((i) => {
    const m = cf.store.get(i.id) as Memory | undefined;
    const updated = age(i.id);
    return { id: i.id, kind: i.kind!, text: i.text, space: i.space, about: m?.about[0] && readableEntities.has(m.about[0]) ? m.about[0] : null,
             updated_at: updated, stale: !!updated && i.kind === "status" && updated < staleBefore };
  });
  const decisions = focusItems.filter((i) => i.kind === "decision").map((i) => ({ id: i.id, text: i.text, space: i.space, updated_at: age(i.id) }));

  // Review: what waits for this person in the tree, and how much waits in total (for anyone who may decide).
  const forYou = waitingIn(p, pendingFor(cf, user), skillsForReview(cf, user));
  const proposedInTree = memories.filter((m) => m.state === "proposed");
  const oldest = [...proposedInTree.map((m) => m.created_at), ...forYou.map((x) => x.at).filter(Boolean)].sort()[0] ?? null;

  // Skills in the tree.
  const label = (id?: string) => (id && cf.store.user(id)?.label) || "someone";
  const skills = skillRecords(cf.store, tree).filter((s) => isCurrent(s)).map((s) => {
    const vs = versions(cf.store, s.id), c = confirmedOf(vs);
    return { id: s.id, name: s.name, description: s.description, space: access.path(s.space),
             confirmed: c ? { version: c.version, by: label(c.provenance.confirmed_by?.user), at: c.provenance.confirmed_by?.at ?? c.created_at } : null,
             pending: proposedOf(vs).map((v) => v.version) };
  }).sort((a, b) => a.name.localeCompare(b.name));

  // Knowledge: refused by a product's plan (beforeKnowledge) shows as unavailable, with its message, not an error.
  let knowledge: Record<string, unknown>;
  let sourceViews: import("../knowledge/sources.js").SourceView[] = [];
  let knowledgeOk = true;
  try {
    cf.hooks.beforeKnowledge?.({ action: "read", user });
  } catch (e) {
    knowledgeOk = false;
    knowledge = { available: false, message: e instanceof CFError ? e.message : "The knowledge library isn't available.",
                  ...(e instanceof CFError && e.details ? { details: e.details } : {}) };
  }
  const canSeeSources = role !== "reader";
  if (knowledgeOk) {
    const usage = cf.knowledge.usage(tree);
    const newest = cf.knowledge.documents(tree, { limit: 5 }).map((d) => ({ id: d.id, title: d.title, space: access.path(d.space), source_kind: d.source.kind,
                                                                             updated_at: d.updated_at }));
    if (canSeeSources && cf.sources) {
      for (const id of tree) if (access.role(user, id) !== "reader") { try { sourceViews.push(...cf.sources.list(user, access.path(id))); } catch { /* not theirs to see */ } }
    }
    const notCurrent = (s: (typeof sourceViews)[number]) => {
      if (s.state !== "active") return true;
      if (!("every_minutes" in s.schedule)) return false;
      return !s.last_ok_at || now - Date.parse(s.last_ok_at) > 3 * s.schedule.every_minutes * 60_000;
    };
    const lastSync = sourceViews.map((s) => s.last_run?.finished_at).filter((x): x is string => !!x).sort().at(-1) ?? null;
    knowledge = {
      available: true, documents: usage.documents, bytes: usage.bytes, newest, writable: access.writable.has(space.id),
      sources: !canSeeSources ? null : {
        enabled: !!cf.sources, server_proposals: cf.serverProposals,
        items: sourceViews.map((s) => ({ id: s.id, kind: s.kind, name: s.name, summary: s.summary, space: s.space, state: s.state, running: s.running,
          documents: s.documents, last_ok_at: s.last_ok_at ?? null, last_run: s.last_run ? { finished_at: s.last_run.finished_at, outcome: s.last_run.outcome,
            errors: s.last_run.errors.slice(0, 3) } : null, propose: s.propose, current: !notCurrent(s) })),
        not_current: sourceViews.filter(notCurrent).length, last_sync_at: lastSync,
      },
    };
  } else sourceViews = [];

  // The graph limited to the tree, as figures; the Map page draws it (/map?space=).
  const graph = graphData(cf, user, { space: p })!;
  const recent = timeline(cf, user, { space: p, limit: 8 });

  // Getting started, for shared spaces: each step's state comes from what is really there.
  const docCount = knowledgeOk ? (knowledge!.documents as number) : 0;
  const tools = opts.connections?.(user);
  const toolReaches = tools?.filter((c) => new Access(cf.store, { ...conn, granted: c.granted }).readable.has(space.id)).length;
  const drafted = memories.some(citesDocument);
  const reviewed = confirmed.some(citesDocument);
  const drafting = cf.serverProposals ? sourceViews.some((s) => s.propose === "on_change") : drafted;
  const checklist = space.kind !== "shared" ? null : [
    { id: "describe", done: !!space.description?.trim(), available: true },
    { id: "invite", done: members.length > 1 || invites.length > 0, available: true },
    { id: "knowledge", done: docCount > 0, available: knowledgeOk },
    { id: "drafting", done: drafting, available: knowledgeOk },
    { id: "review", done: reviewed, available: knowledgeOk },
    ...(tools ? [{ id: "tools", done: (toolReaches ?? 0) > 0, available: true }] : []),
  ];

  return {
    space: { path: p, name: space.name, description: space.description ?? "", personal: space.kind === "personal",
             restricted: space.kind === "shared" && !space.inherit_members, parent: space.parent && access.readable.has(space.parent) ? access.path(space.parent) : null,
             created_at: space.created_at },
    you: { role, can_edit: role === "owner", can_write: access.writable.has(space.id) },
    members, invites, sub_spaces: subSpaces,
    standing, decisions, stale_days: staleDays,
    health: {
      freshness: f.freshness,
      coverage: { no_description: gaps.no_description.count, no_status: gaps.no_status.count, no_links: gaps.no_links.count },
      review: { for_you: forYou.length, proposed: proposedInTree.length, oldest_at: oldest },
    },
    counts: { entities: entities.length, memories: confirmed.length, links: links.length },
    types, gaps,
    review: { items: forYou.slice(0, 10), total: forYou.length },
    knowledge: knowledge!,
    skills,
    graph: { nodes: graph.nodes.filter((n) => !n.outside).length, neighbours: graph.nodes.filter((n) => n.outside).length, edges: graph.edges.filter((e) => !e.implicit).length },
    recent: recent.events as TimelineEvent[],
    checklist,
    you_connected: toolReaches === undefined ? null : toolReaches,
  };
}

/** Owners change what a space is for: the description agents read when choosing where to save (spec §4.7). */
export function setSpaceDescription(cf: CF, user: string, path: string, description: unknown) {
  if (typeof description !== "string") throw new CFError("invalid_input", "description is text");
  const text = description.replace(/\s+/g, " ").trim();
  if (text.length > 200) throw new CFError("invalid_input", "Keep it to 200 characters.");
  const access = new Access(cf.store, { user, granted: spacesForUser(cf, user).map((s) => s.path), default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "web" });
  const space = access.byPath(path);
  if (!space || !access.readable.has(space.id)) throw new CFError("not_found", "That space doesn't exist or you can't see it.");
  if (access.role(user, space.id) !== "owner") throw new CFError("forbidden_space", "Only owners of this space can change what it's for.");
  cf.store.putSpace({ ...space, description: text, updated_at: new Date(clock.now()).toISOString() });
  return { path: access.path(space.id), description: text };
}
