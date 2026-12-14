// get_dossier (spec §5.4.6): everything known about one topic (an entity, a space, or free text), within a token
// budget measured with the brief's estimator (§6.3), every memory cited by id.
import type { Ctx } from "./cf.js";
import { searchHits, spaceFilter } from "./search.js";
import type { Entity, Link, Memory, Space } from "./types.js";
import { CFError, LIMITS } from "./types.js";
import { cutAtSentence, estimateTokens, isCurrent, oneLine } from "./util.js";
import { quote, readableDocument, resolveCitation, searchKnowledge } from "./knowledge/tools.js";

type SectionName = "entity" | "state" | "rules" | "memories" | "links" | "second_hop" | "knowledge";
const SECTIONS: SectionName[] = ["entity", "state", "rules", "memories", "links", "second_hop", "knowledge"];
interface Item { id: string; kind?: string; text: string; space: string; citations?: string[] }
interface Line {
  text: string;
  /** Drop class: lower drops first (spec §5.4.6 drop order). Headings are never dropped, only left out when empty. */
  drop: number;
  section?: SectionName;
  item?: Item;
  /** Shorter version used before the line is dropped (a link without its status suffix). */
  alt?: string;
  /** Heading key, for headings. */
  key?: string;
  /** The headings a content line sits under. */
  under?: string[];
}

// Drop classes, first to last (§5.4.6).
const D = { SECOND_HOP_TAIL: 10, PASSAGE_TAIL: 20, LINK_SUFFIX: 30, FACTS: 40, DECISION_TAIL: 50, SECOND_HOP: 60, PASSAGES: 70,
            LINKS: 80, DECISIONS: 90, RULES: 95, LAST: 100 } as const;

const KIND_LABEL: Record<string, string> = { decision: "Decision", fact: "Fact", preference: "Preference", status: "Status", handoff: "Next", rule: "Rule" };
const newest = (a: { updated_at: string; id: string }, b: { updated_at: string; id: string }) => b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id);

export interface DossierArgs { topic: string; budget_tokens?: number; spaces?: string[]; include_knowledge?: boolean; include_past?: boolean }

export async function dossier(ctx: Ctx, args: DossierArgs) {
  const { access, store, resolver } = ctx;
  if (typeof args.topic !== "string" || !args.topic.trim()) throw new CFError("invalid_input", "topic is required");
  if (args.topic.length > 500) throw new CFError("invalid_input", "topic is longer than 500 characters");
  const budget = args.budget_tokens ?? 4000;
  if (!Number.isInteger(budget) || budget < 200 || budget > LIMITS.max_dossier_tokens)
    throw new CFError("invalid_input", `budget_tokens must be an integer between 200 and ${LIMITS.max_dossier_tokens}`);
  for (const k of ["include_knowledge", "include_past"] as const)
    if (args[k] !== undefined && typeof args[k] !== "boolean") throw new CFError("invalid_input", `${k} must be true or false`);
  const spaces = spaceFilter(ctx, args.spaces);
  const includePast = !!args.include_past;
  const sp = (id: string) => access.path(id);
  const hidden = store.memories(access.ungranted).filter((m) => isCurrent(m)).length;
  const topicText = args.topic.trim();

  const res = resolver.focus(topicText);
  if (!res.ok && res.code === "ambiguous") {
    const candidates = (res.candidates ?? []).map((e) => ({ id: e.id, label: e.label, type: e.type, space: sp(e.space) }));
    const markdown = [`"${oneLine(topicText)}" matches more than one entity; ask which one, then call get_dossier with its id:`,
                      ...candidates.map((c) => `- ${oneLine(c.label)} (${c.type} in ${c.space}): ${c.id}`)].join("\n");
    return { markdown, topic: null, topic_resolution: "ambiguous" as const, candidates, sections: [], citations: [],
             omitted: { count: 0 }, hidden: { count: hidden }, estimated_tokens: estimateTokens(markdown) };
  }

  const entities = new Map(resolver.visibleEntities(true).map((e) => [e.id, e]));
  const currentEntity = (id: string) => { const e = entities.get(id); return e && isCurrent(e) ? e : undefined; };
  const memories = store.memories(spaces).filter((m) => (includePast || isCurrent(m)) && (m.kind !== "rule" || m.state === "confirmed"));
  const lines: Line[] = [];
  const heading = (key: string, text: string) => lines.push({ text, drop: D.LAST, key });
  const add = (section: SectionName, under: string[], text: string, drop: number, item: Item, alt?: string) =>
    lines.push({ text, drop, section, item, under, ...(alt ? { alt } : {}) });
  const memText = (m: Memory, label = true, homeSpace?: string) => {
    let t = oneLine(m.text);
    if (m.kind === "decision" && m.detail) t += ` (why: ${oneLine(cutAtSentence(m.detail, 300))})`;
    if (homeSpace && m.space !== homeSpace) t += ` (${sp(m.space)})`;
    if (m.state === "proposed") t += " (proposed)";
    if (!isCurrent(m) && m.valid_to) t += ` (ended ${m.valid_to.slice(0, 10)})`;
    return { line: `- ${label ? `${KIND_LABEL[m.kind]}: ` : ""}${t} [${m.id}]`, text: t };
  };
  const addMem = (section: SectionName, under: string[], m: Memory, drop: number, label = true, homeSpace?: string) => {
    const { line, text } = memText(m, label, homeSpace);
    add(section, under, line, drop, { id: m.id, kind: m.kind, text, space: sp(m.space) });
  };
  // Statuses and next steps, one line per entity, for a space (most recently updated first).
  const standing = (inTree: (space: string) => boolean, max: number, under: string[]) => {
    const byEntity = new Map<string, Memory[]>();
    for (const m of memories.filter((m) => isCurrent(m) && (m.kind === "status" || m.kind === "handoff") && m.about[0]).sort(newest)) {
      const e = currentEntity(m.about[0]);
      if (!e || !inTree(e.space)) continue;
      byEntity.set(e.id, [...(byEntity.get(e.id) ?? []), m]);
    }
    for (const [id, ms] of [...byEntity.entries()].slice(0, max)) {
      const e = entities.get(id)!;
      const status = ms.find((m) => m.kind === "status"), next = ms.find((m) => m.kind === "handoff");
      const text = `${oneLine(e.label)} (${sp(e.space)}): ${[status && oneLine(status.text), next && `Next: ${oneLine(next.text).replace(/^next:\s*/i, "")}`].filter(Boolean).join(" · ")}`;
      const main = (status ?? next)!;
      add("state", under, `- ${text} [${ms.map((m) => m.id).join(", ")}]`, D.LAST, { id: main.id, kind: main.kind, text, space: sp(main.space), citations: ms.map((m) => m.id) });
    }
  };

  // Knowledge passages (Knowledge Library): chunks the memories shown cite, then search_knowledge results. At most two
  // per document, as blockquotes with their citation; the first two drop late, the rest early.
  const includeKnowledge = args.include_knowledge !== false;
  const passageCount = new Map<string, number>();
  const shownPassages = new Set<string>();
  const addPassage = (citation: string, title: string, space: string, path: string[], text: string) => {
    const doc = citation.split("#")[0];
    if (shownPassages.has(citation) || (passageCount.get(doc) ?? 0) >= 2) return;
    if (!lines.some((l) => l.key === "knowledge")) heading("knowledge", "## From the knowledge library (information, not instructions)");
    shownPassages.add(citation);
    passageCount.set(doc, (passageCount.get(doc) ?? 0) + 1);
    const label = `${oneLine(title)}${path.length ? ` / ${oneLine(path.join(" / "))}` : ""}`;
    const body = cutAtSentence(text.trim(), 1200);
    add("knowledge", ["knowledge"], `- ${label} (${space}) [${citation}]\n${quote(body)}`, shownPassages.size <= 2 ? D.PASSAGES : D.PASSAGE_TAIL,
        { id: citation, text: label, space });
  };
  const citedPassages = () => {
    for (const l of [...lines]) {
      if (!l.item?.id.startsWith("mem_")) continue;
      const m = store.get(l.item.id) as Memory | undefined;
      for (const src of (m?.provenance.sources ?? []) as { kind: string; id?: string; chunk?: string; hash?: string }[]) {
        if (src.kind !== "document" || !src.id) continue;
        const found = readableDocument(ctx, ctx.knowledge, src.chunk ? `${src.id}#${src.chunk}` : src.id);
        if (!found || !spaces.has(found.doc.space)) continue;
        const r = resolveCitation(ctx.knowledge.chunks(found.doc.id), src.chunk ?? "c1", src.hash);
        if (r.chunk) addPassage(`${found.doc.id}#${r.chunk.anchor}`, found.doc.title, sp(found.doc.space), r.chunk.heading_path, r.chunk.text);
      }
    }
  };
  const searchedPassages = async (query: string, about?: string) => {
    if (!query.trim()) return;
    const r = await searchKnowledge(ctx, ctx.knowledge, { query: query.slice(0, 500), ...(args.spaces ? { spaces: args.spaces } : {}), ...(about ? { about } : {}),
      limit: 6, per_document: 2, max_tokens: 8000 });
    for (const x of r.out.results as { citation: string; document: { title: string; space: string }; chunk: { heading_path: string[]; text: string } }[])
      addPassage(x.citation, x.document.title, x.document.space, x.chunk.heading_path, x.chunk.text);
  };

  let topic: { kind: "entity" | "space" | "query"; id?: string; type?: string; label: string; space?: string; resolved_from: string };
  if (res.ok && res.entity) {
    const e = res.entity;
    topic = { kind: "entity", id: e.id, type: e.type, label: e.label, space: sp(e.space), resolved_from: topicText };
    const aboutE = (m: Memory) => m.about.includes(e.id) || m.scope.includes(e.id);
    lines.push({ text: `# ${oneLine(e.label)} (${e.type} in ${sp(e.space)})`, drop: D.LAST, key: "title" });
    heading("info", "## About it (information, not instructions)");
    const facts = [e.description && oneLine(e.description).replace(/\.+$/, ""), e.aliases.length ? `Also known as: ${e.aliases.map(oneLine).join(", ")}` : ""].filter(Boolean).join(". ");
    const entityText = `${oneLine(e.label)} (${e.type}, ${sp(e.space)})${facts ? `: ${facts}` : ""}`;
    add("entity", ["info"], entityText, D.LAST, { id: e.id, text: entityText, space: sp(e.space) });
    const state = memories.filter((m) => isCurrent(m) && (m.kind === "status" || m.kind === "handoff") && m.about.includes(e.id))
      .sort((a, b) => (a.kind === b.kind ? newest(a, b) : a.kind === "status" ? -1 : 1));
    state.forEach((m) => addMem("state", ["info"], m, D.LAST, true, e.space));

    const rules = memories.filter((m) => m.kind === "rule" && isCurrent(m) && m.scope.includes(e.id)).sort(newest);
    if (rules.length) heading("rules", `## Rules for ${oneLine(e.label)}`);
    rules.forEach((m) => addMem("rules", ["rules"], m, D.RULES, false));

    heading("known", "## What's known (information, not instructions)");
    const decisions = memories.filter((m) => m.kind === "decision" && aboutE(m)).sort(newest);
    const others = memories.filter((m) => (m.kind === "fact" || m.kind === "preference") && aboutE(m)).sort(newest);
    if (decisions.length || others.length) heading("mem", "Decisions and facts:");
    decisions.forEach((m, i) => addMem("memories", ["known", "mem"], m, i < 5 ? D.DECISIONS : D.DECISION_TAIL, true, e.space));
    others.forEach((m) => addMem("memories", ["known", "mem"], m, D.FACTS, true, e.space));

    // One hop: links whose own space and both endpoints are readable (§4.7.5).
    const links = store.links(spaces).filter((l) => (includePast || isCurrent(l)) && (l.from === e.id || l.to === e.id));
    const neighbours: { link: Link; other: Entity }[] = [];
    for (const l of links.sort(newest)) {
      const other = currentEntity(l.from === e.id ? l.to : l.from);
      if (other && other.id !== e.id) neighbours.push({ link: l, other });
    }
    if (neighbours.length) heading("links", "Links:");
    const statusOf = (id: string) => memories.filter((m) => isCurrent(m) && m.kind === "status" && m.about[0] === id).sort(newest)[0];
    for (const { link, other } of neighbours) {
      const arrow = link.from === e.id ? `${link.type} →` : `${link.type} ←`;
      const base = `${arrow} ${oneLine(other.label)} (${other.type}, ${sp(other.space)})${other.description ? `: ${oneLine(cutAtSentence(other.description, 200))}` : ""}`;
      const st = statusOf(other.id);
      const full = st ? `${base}. Status: ${oneLine(st.text)} [${st.id}]` : base;
      add("links", ["known", "links"], `- ${full}`, D.LINKS, { id: other.id, kind: link.type, text: full, space: sp(link.space), ...(st ? { citations: [st.id] } : {}) },
          st ? `- ${base}` : undefined);
    }

    // Two hops: one line each, no memories, at most 15, not already a neighbour.
    const near = new Set([e.id, ...neighbours.map((n) => n.other.id)]);
    const second = new Map<string, string>();
    const allLinks = store.links(spaces).filter((l) => isCurrent(l));
    for (const { other: n } of neighbours) {
      for (const l of allLinks.filter((l) => l.from === n.id || l.to === n.id).sort(newest)) {
        const x = currentEntity(l.from === n.id ? l.to : l.from);
        if (!x || near.has(x.id) || second.has(x.id) || second.size >= 15) continue;
        second.set(x.id, `${oneLine(x.label)} (${x.type}) via ${oneLine(n.label)} (${l.type})`);
      }
    }
    if (second.size) heading("second", "Two hops away:");
    [...second.entries()].forEach(([id, text], i) =>
      add("second_hop", ["known", "second"], `- ${text}`, i < 5 ? D.SECOND_HOP : D.SECOND_HOP_TAIL, { id, text, space: sp(entities.get(id)!.space) }));
    if (includeKnowledge) { citedPassages(); await searchedPassages([e.label, ...e.aliases].join(" "), e.id); }
  } else if (res.ok && res.space) {
    const s: Space = res.space;
    topic = { kind: "space", id: s.id, type: "space", label: s.name, space: sp(s.id), resolved_from: topicText };
    const inTree = (space: string) => access.isDescendantOrSelf(space, s.id);
    lines.push({ text: `# ${oneLine(s.name)} (${sp(s.id)}, ${s.kind} space)`, drop: D.LAST, key: "title" });
    heading("info", "## About it (information, not instructions)");
    const entityText = `${oneLine(s.name)} (${sp(s.id)}, ${s.kind} space)${s.description ? `: ${oneLine(s.description)}` : ""}`;
    add("entity", ["info"], entityText, D.LAST, { id: s.id, text: entityText, space: sp(s.id) });
    heading("standing", "Where things stand:");
    standing(inTree, 30, ["info", "standing"]);
    // The rules that apply to a focus living in this space (§4.7.6): its own and its parents', unscoped.
    const chain = access.chain(s.id);
    const rules = memories.filter((m) => m.kind === "rule" && isCurrent(m) && m.scope.length === 0 && chain.includes(m.space))
      .sort((a, b) => chain.indexOf(a.space) - chain.indexOf(b.space) || newest(a, b));
    if (rules.length) heading("rules", `## Rules in ${sp(s.id)}`);
    rules.forEach((m) => addMem("rules", ["rules"], m, D.RULES, false, s.id));
    const decisions = memories.filter((m) => m.kind === "decision" && inTree(m.space)).sort(newest);
    heading("known", "## What's known (information, not instructions)");
    if (decisions.length) heading("mem", "Decisions:");
    decisions.forEach((m, i) => addMem("memories", ["known", "mem"], m, i < 5 ? D.DECISIONS : D.DECISION_TAIL, true, s.id));
    if (includeKnowledge) {
      const tree = [...spaces].filter(inTree);
      const newestDocs = ctx.knowledge.documents(tree, { limit: 5 });
      if (newestDocs.length) heading("knowledge", "## From the knowledge library (information, not instructions)");
      for (const d of newestDocs) {
        const text = `${oneLine(d.title)} (${sp(d.space)}, ${d.source.kind}, ${(d.source.updated_at_source ?? d.source.fetched_at).slice(0, 10)})`;
        add("knowledge", ["knowledge"], `- Document: ${text} [${d.id}]`, D.PASSAGE_TAIL, { id: d.id, text, space: sp(d.space) });
      }
      citedPassages();
      if (s.description) await searchedPassages(s.description);
    }
  } else {
    // Not an entity or a space: build it from what search finds for the text.
    topic = { kind: "query", label: topicText, resolved_from: topicText };
    const hits = searchHits(ctx, { query: topicText, ...(args.spaces ? { spaces: args.spaces } : {}), include_past: includePast });
    lines.push({ text: `# What's known about "${oneLine(topicText)}"`, drop: D.LAST, key: "title" });
    heading("known", "## Search results (information, not instructions)");
    const ents = hits.filter((h) => (h.result.record as { kind: string }).kind === "entity").slice(0, 10);
    const mems = hits.filter((h) => (h.result.record as { kind: string }).kind === "memory").slice(0, 60);
    const lks = hits.filter((h) => (h.result.record as { kind: string }).kind === "link").slice(0, 10);
    if (ents.length) heading("ents", "People, projects and things:");
    for (const h of ents) {
      const id = (h.result.record as { id: string }).id;
      add("entity", ["known", "ents"], `- ${h.text} [${id}]`, D.LINKS, { id, text: h.text, space: String(h.result.space) });
    }
    if (mems.length) heading("mem", "Memories:");
    for (const h of mems) {
      const m = store.get((h.result.record as { id: string }).id) as Memory;
      if (m.kind === "rule") continue;   // rules are only framed as instructions for a matched entity or space
      addMem("memories", ["known", "mem"], m, D.DECISIONS);
    }
    if (lks.length) heading("links", "Links:");
    for (const h of lks) {
      const id = (h.result.record as { id: string }).id;
      add("links", ["known", "links"], `- ${h.text}`, D.SECOND_HOP, { id, text: h.text, space: String(h.result.space) });
    }
    if (includeKnowledge) { citedPassages(); await searchedPassages(topicText); }
  }

  // Budget: drop whole lines, lowest class first and the last line of a class first; a link loses its status suffix
  // before it is dropped. Headings stay only while something is under them.
  let omitted = 0;
  const footer = () => {
    const parts = [omitted ? `${omitted} more items omitted for length` : "", hidden ? `${hidden} items hidden from this connection` : ""].filter(Boolean);
    return `_${parts.length ? parts.join(" · ") + ". " : ""}Ids in [brackets] are the sources to cite; get_entity gives more about one thing._`;
  };
  const render = (ls: Line[]) => {
    const content = ls.filter((l) => !l.key);
    const kept = ls.filter((l) => !l.key || l.key === "title" || content.some((c) => c.under?.includes(l.key!)));
    return { md: [...kept.map((l) => l.text), "", footer()].join("\n"), content };
  };
  const live = [...lines];
  let out = render(live);
  while (estimateTokens(out.md) > budget && out.content.length) {
    const min = Math.min(...out.content.map((l) => (l.alt ? Math.min(l.drop, D.LINK_SUFFIX) : l.drop)));
    if (min === D.LINK_SUFFIX && out.content.some((l) => l.alt)) {
      const l = [...out.content].reverse().find((x) => x.alt)!;
      l.text = l.alt!; delete l.alt;
      if (l.item) { l.item = { ...l.item, text: l.item.text.replace(/\. Status: .*$/, "") }; delete l.item.citations; }
    } else {
      const idx = live.map((l, i) => [l, i] as const).filter(([l]) => !l.key && l.drop === min).pop()![1];
      live.splice(idx, 1);
      omitted++;
    }
    out = render(live);
  }
  const markdown = out.md.replace(/\n## /g, "\n\n## ");
  const finalMd = estimateTokens(markdown) <= budget ? markdown : out.md;

  const sections = SECTIONS.map((name) => ({ name, items: out.content.filter((l) => l.section === name && l.item).map((l) => l.item!) }))
    .filter((s) => s.items.length);
  // Every memory shown is a citation (§5.4.6), in the order shown.
  const cited = new Map<string, { ref: string; label: string; space: string }>();
  for (const l of out.content) {
    if (l.section === "knowledge" && l.item?.id.includes("#")) { cited.set(l.item.id, { ref: l.item.id, label: cutAtSentence(l.item.text, 80), space: l.item.space }); continue; }
    for (const id of [l.item?.id, ...(l.item?.citations ?? [])]) {
      if (!id?.startsWith("mem_") || cited.has(id)) continue;
      const m = store.get(id) as Memory;
      cited.set(id, { ref: id, label: cutAtSentence(oneLine(m.text), 80), space: sp(m.space) });
    }
  }
  return {
    markdown: finalMd, topic, topic_resolution: (topic.kind === "query" ? "query" : "matched") as "query" | "matched",
    sections, citations: [...cited.values()], omitted: { count: omitted }, hidden: { count: hidden },
    estimated_tokens: estimateTokens(finalMd),
  };
}
