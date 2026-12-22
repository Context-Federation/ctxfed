// The graph view: people, projects, organisations and how they connect, with what you've saved about each.
// Read-only. Data comes from /graph/data.json; drawing happens in the browser (Cytoscape.js, served from here).
import { Access } from "../access.js";
import type { CF } from "../cf.js";
import type { Entity, Link, Memory } from "../types.js";
import { isCurrent } from "../util.js";

const MAX_NODES = 1500;

export interface GraphData {
  nodes: { id: string; label: string; type: string; space: string; me: boolean;
           memories: { id: string; kind: string; text: string; proposed: boolean }[];
           /** With a space filter: a neighbour one link away, in another readable space (drawn faded). */
           outside?: boolean }[];
  edges: { id: string; source: string; target: string; type: string; implicit?: boolean }[];
  spaces: string[];
  truncated: boolean;
  /** The space the graph is limited to (with its readable sub-spaces), if any. */
  space?: string;
}

/**
 * Everything this user can read (by membership), shaped for drawing. With `space`: only the entities in that space and
 * its readable sub-spaces, plus their neighbours one link away in other readable spaces, marked `outside`.
 * A space the user can't read gives undefined.
 */
export function graphData(cf: CF, user: string): GraphData;
export function graphData(cf: CF, user: string, opts: { space?: string }): GraphData | undefined;
export function graphData(cf: CF, user: string, opts: { space?: string } = {}): GraphData | undefined {
  const u = cf.store.user(user);
  if (!u) throw new Error("no such user");
  const access = new Access(cf.store, { user, granted: [], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "graph" });
  const readable = [...access.byId.keys()].filter((id) => access.role(user, id));
  const all = cf.store.entities(readable).filter((e: Entity) => isCurrent(e));
  const allIds = new Set(all.map((e) => e.id));
  const allLinks = cf.store.links(readable).filter((l: Link) => isCurrent(l) && allIds.has(l.from) && allIds.has(l.to));
  let entities = all;
  const outside = new Set<string>();
  if (opts.space !== undefined) {
    const root = access.byPath(opts.space);
    if (!root || !readable.includes(root.id)) return undefined;
    const inTree = new Set(all.filter((e) => access.isDescendantOrSelf(e.space, root.id)).map((e) => e.id));
    for (const l of allLinks) {
      if (inTree.has(l.from) && !inTree.has(l.to)) outside.add(l.to);
      if (inTree.has(l.to) && !inTree.has(l.from)) outside.add(l.from);
    }
    entities = all.filter((e) => inTree.has(e.id) || outside.has(e.id));
  }
  const memories = cf.store.memories(readable).filter((m: Memory) => isCurrent(m));
  const byId = new Map(entities.map((e) => [e.id, e]));
  const mems = new Map<string, GraphData["nodes"][number]["memories"]>();
  for (const m of memories) {
    const about = m.about.filter((a) => byId.has(a));
    for (const a of about.length ? about : [u.me]) {
      const item = { id: m.id, kind: m.kind, text: m.text, proposed: m.state === "proposed" }, there = mems.get(a);
      if (there) there.push(item); else mems.set(a, [item]);
    }
  }
  // Keep the most connected entities when there are too many to draw.
  const degree = new Map<string, number>();
  // With a space filter, links between two neighbours outside it aren't drawn: only links that touch the space.
  const links = allLinks.filter((l) => byId.has(l.from) && byId.has(l.to) && !(outside.has(l.from) && outside.has(l.to)));
  for (const l of links) for (const x of [l.from, l.to]) degree.set(x, (degree.get(x) ?? 0) + 1);
  const score = (e: Entity) => (e.id === u.me ? 1e9 : (outside.has(e.id) ? 0 : 1e6) + (degree.get(e.id) ?? 0) * 3 + (mems.get(e.id)?.length ?? 0));
  const kept = [...entities].sort((a, b) => score(b) - score(a)).slice(0, MAX_NODES);
  const keep = new Set(kept.map((e) => e.id));
  const edges: GraphData["edges"] = links.filter((l) => keep.has(l.from) && keep.has(l.to)).map((l) => ({ id: l.id, source: l.from, target: l.to, type: l.type }));
  // "You" otherwise floats alone: link you to what your memories mention, faintly, unless a real link already exists.
  if (keep.has(u.me)) {
    const linked = new Set(edges.flatMap((e) => [e.source === u.me ? e.target : "", e.target === u.me ? e.source : ""]));
    const mentioned = new Set<string>();
    for (const m of memories) for (const a of m.about) if (a !== u.me && keep.has(a) && !linked.has(a) && !outside.has(a)) mentioned.add(a);
    for (const a of mentioned) edges.push({ id: `mention_${a}`, source: u.me, target: a, type: "mentioned", implicit: true });
  }
  return {
    nodes: kept.map((e) => ({ id: e.id, label: e.id === u.me ? u.label : e.label, type: e.id === u.me ? "you" : e.type,
                              space: access.path(e.space), me: e.id === u.me, memories: mems.get(e.id) ?? [], ...(outside.has(e.id) ? { outside: true } : {}) })),
    edges,
    spaces: [...new Set(kept.map((e) => access.path(e.space)))].sort(),
    truncated: entities.length > kept.length,
    ...(opts.space !== undefined ? { space: opts.space } : {}),
  };
}
