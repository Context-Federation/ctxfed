// Search (spec §6.2): lexical, whole-token matching with light suffix handling,
// exact identifier wins, decision intent, focus boost. Ranking is not normative;
// the fixtures are.
import type { Ctx } from "./cf.js";
import { repoKey } from "./resolve.js";
import type { Entity, Link, Memory, MemoryKind } from "./types.js";
import { CFError, MEMORY_KINDS } from "./types.js";
import { fold, oneEdit, related, tokens } from "./text.js";
import { estimateTokens, isCurrent, oneLine } from "./util.js";

const DECISION_WORDS = new Set(["why", "decide", "decided", "decision", "chose", "choose", "chosen", "rationale", "reason"]);
// Query words that ask for a kind of memory ("status", "decisions", "rules", "what's next").
const KIND_WORDS: Record<string, MemoryKind> = { status: "status", decision: "decision", decid: "decision", rule: "rule",
  preference: "preference", prefer: "preference", handoff: "handoff", next: "handoff" };
export { tokens };

const KIND_LABEL: Record<MemoryKind, string> = {
  rule: "Rule", preference: "Preference", fact: "Fact", decision: "Decision", status: "Status", handoff: "Next",
};

export interface SearchArgs {
  query: string; focus?: string; spaces?: string[]; kinds?: MemoryKind[]; entity_types?: string[];
  include_past?: boolean; limit?: number; max_tokens?: number;
}
export type SearchHit = { score: number; space: string; result: Record<string, unknown>; text: string; updated: string };

/** Readable spaces, narrowed to the given subtrees (a `spaces` filter, as in search). */
export function spaceFilter(ctx: Ctx, paths?: string[]): Set<string> {
  const { access } = ctx;
  if (!paths?.length) return new Set(access.readable);
  const spaces = new Set<string>();
  for (const p of paths) {
    const s = typeof p === "string" ? access.byPath(p) : undefined;
    if (!s || !access.readable.has(s.id)) throw new CFError("forbidden_space", `Space "${p}" is not readable through this connection`);
    for (const id of access.readable) if (access.isDescendantOrSelf(id, s.id)) spaces.add(id);
  }
  return spaces;
}

export function search(ctx: Ctx, args: SearchArgs) {
  const limit = Math.min(Math.max(args.limit ?? 8, 1), 25);
  const maxTokens = args.max_tokens ?? 1500;
  const hits = searchHits(ctx, args);
  const results: Record<string, unknown>[] = [];
  let used = 0, truncated = hits.length > limit;
  for (const h of hits.slice(0, limit)) {
    const cost = estimateTokens(h.text) + 8;
    if (used + cost > maxTokens) { truncated = true; break; }
    used += cost;
    results.push({ ...h.result, score: Math.round(h.score * 100) / 100 });
  }
  // The hidden count must not depend on the query (§4.7.3): a per-query count would let a connection limited to some
  // spaces learn, keyword by keyword, what the user's other spaces contain. It is the brief's figure: current memories
  // in spaces the user can read but this connection isn't granted.
  const hidden = ctx.store.memories(ctx.access.ungranted).filter((m) => isCurrent(m)).length;
  return { results, truncated, hidden: { count: hidden } };
}

/** Every record search would return for the query, best first, without the limit or token budget (a bulk `query`
 *  selection uses this too, spec §5.4.4.1). */
export function searchHits(ctx: Ctx, args: SearchArgs): SearchHit[] {
  const { access, store, resolver } = ctx;
  if (typeof args.query !== "string" || !args.query.trim()) throw new CFError("invalid_input", "query is required");
  if (args.kinds?.some((k) => !MEMORY_KINDS.includes(k))) throw new CFError("invalid_input", "unknown kind in kinds");

  const spaces = spaceFilter(ctx, args.spaces);
  // The focus may be an entity or a whole space (§6.1); a space boosts records in its subtree and its parents.
  const focus = args.focus ? resolver.focus(args.focus) : undefined;
  const focusEnt = focus?.ok ? focus.entity : undefined;
  const focusSpace = focus?.ok ? focus.space : undefined;
  const focusChain = focusEnt ? access.chain(focusEnt.space) : focusSpace ? access.chain(focusSpace.id) : [];

  const raw = fold(args.query);
  const qTokens = [...new Set(tokens(raw))];
  const decisionIntent = raw.split(/[^a-z]+/).some((w) => DECISION_WORDS.has(w));
  const content = qTokens.filter((t) => !DECISION_WORDS.has(t));
  const askedKinds = new Set(qTokens.map((t) => KIND_WORDS[t]).filter(Boolean));
  const identifiers = raw.split(/\s+/).filter((w) => /[-_./]/.test(w) || /^[\p{L}\p{N}]+$/u.test(w));

  const entsAll = store.entities([...spaces, ...access.ungranted]);
  const labelOf = new Map(resolver.visibleEntities(true).map((e) => [e.id, e]));
  const includePast = !!args.include_past;

  // Per query word: 1 for the word itself, 0.6 for a one-letter typo of a longer word, 0.5 for a related word.
  const overlap = (text: string) => {
    const t = new Set(tokens(text));
    let score = 0;
    for (const q of content) {
      if (t.has(q)) { score += 1; continue; }
      if (q.length >= 5 && [...t].some((w) => w.length >= 5 && oneEdit(q, w))) { score += 0.6; continue; }
      const rel = related(q);
      if (rel.size && [...t].some((w) => rel.has(w))) score += 0.5;
    }
    return score;
  };

  const hits: SearchHit[] = [];

  const scoreEntity = (e: Entity) => {
    let s = overlap([e.label, e.slug ?? "", ...e.aliases, e.description ?? ""].join(" "));
    const keys = [e.slug, fold(e.label), ...e.aliases.map((a) => fold(a))].filter(Boolean) as string[];
    if (identifiers.some((w) => keys.includes(w) || (repoKey(w) && keys.some((k) => repoKey(k) === repoKey(w))))) s += 10;
    return s;
  };
  const scoreMemory = (m: Memory) => {
    // The subject's name, aliases and description count at half weight: "my wife" finds memories about the person described as "my partner".
    const aboutText = m.about.map((id) => { const e = labelOf.get(id); return e ? [e.label, ...e.aliases, e.description ?? ""].join(" ") : ""; }).join(" ");
    let s = overlap(`${m.text} ${m.detail ?? ""} ${m.key ?? ""}`) + 0.5 * overlap(aboutText);
    if (askedKinds.has(m.kind)) s += 1;
    if (s > 0 && decisionIntent && m.kind === "decision") s += 3;
    return s;
  };
  const boost = (space: string, about: string[] = [], scope: string[] = []) => {
    if (focusSpace) return access.isDescendantOrSelf(space, focusSpace.id) ? 2 : focusChain.includes(space) ? 1 : 0;
    if (!focusEnt) return 0;
    if (about.includes(focusEnt.id) || scope.includes(focusEnt.id)) return 2;
    return focusChain.includes(space) ? 1 : 0;
  };

  // Memories
  if (!args.entity_types?.length) {
    for (const m of store.memories([...spaces])) {
      if (!includePast && !isCurrent(m)) continue;
      if (args.kinds?.length && !args.kinds.includes(m.kind)) continue;
      // Records scoped to other projects are excluded unless the query names them (§6.2).
      if (focusEnt && m.scope.length && !m.scope.includes(focusEnt.id) && !m.scope.some((id) => overlap(labelOf.get(id)?.label ?? ""))) continue;
      const s = scoreMemory(m);
      if (s <= 0) continue;
      if (!spaces.has(m.space)) continue;
      const detail = m.detail ? ` (why: ${oneLine(m.detail)})` : "";
      const rendered = `${KIND_LABEL[m.kind]}: ${oneLine(m.text)}${detail}${m.state === "proposed" ? " (proposed)" : ""}${m.valid_to && !isCurrent(m) ? ` (ended ${m.valid_to.slice(0, 10)})` : ""}`;
      const subject = labelOf.get(m.about[0]);
      hits.push({
        score: s + boost(m.space, m.about, m.scope), space: m.space, text: rendered, updated: m.updated_at,
        result: {
          record: { kind: "memory", id: m.id }, rendered, space: access.path(m.space),
          ...(subject ? { entity: { id: subject.id, type: subject.type, label: subject.label, ...(subject.slug ? { slug: subject.slug } : {}) } } : {}),
          memory: { kind: m.kind, text: m.text, ...(m.detail ? { detail: m.detail } : {}), scope: m.scope, state: m.state, valid_to: m.valid_to },
        },
      });
    }
  }
  // Entities
  if (!args.kinds?.length) {
    for (const e of entsAll) {
      if (!includePast && !isCurrent(e)) continue;
      if (args.entity_types?.length && !args.entity_types.includes(e.type)) continue;
      const s = scoreEntity(e);
      if (s <= 0) continue;
      if (!spaces.has(e.space)) continue;
      const rendered = `${oneLine(e.label)} (${e.type})${e.description ? `: ${oneLine(e.description)}` : ""}`;
      hits.push({
        score: s + boost(e.space, [e.id]), space: e.space, text: rendered, updated: e.updated_at,
        result: { record: { kind: "entity", id: e.id }, rendered, space: access.path(e.space),
                  entity: { id: e.id, type: e.type, label: e.label, ...(e.slug ? { slug: e.slug } : {}) } },
      });
    }
    // Links: visible only if the link and both endpoints are readable (§4.7.5)
    for (const l of store.links(spaces) as Link[]) {
      if (!includePast && !isCurrent(l)) continue;
      const a = labelOf.get(l.from), b = labelOf.get(l.to);
      if (!a || !b) continue;
      const via = `${a.label} ${l.type} → ${b.label}`;
      const s = overlap(`${via} ${l.type.replace(/_/g, " ")}`) * 0.5;
      if (s < 1) continue;
      hits.push({ score: s, space: l.space, text: via, updated: l.updated_at,
                  result: { record: { kind: "link", id: l.id }, rendered: via, space: access.path(l.space), via } });
    }
  }

  // Best match first; among equals, the most recently updated (newer information tends to be the one that's true now).
  hits.sort((x, y) => y.score - x.score || y.updated.localeCompare(x.updated) || String((x.result.record as { id: string }).id).localeCompare(String((y.result.record as { id: string }).id)));
  return hits;
}
