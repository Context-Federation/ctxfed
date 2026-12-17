// Freshness (Knowledge Library §9.5): a confirmed memory whose cited passage changed or went in a later sync is listed
// as "source changed", with the passage as it is now. Nothing is ended or changed automatically: a person checks it and
// either ends the memory or marks it still true, which points its citation at the current passage.
import type { Access } from "../access.js";
import type { CF } from "../cf.js";
import type { Memory } from "../types.js";
import { isCurrent, nowIso } from "../util.js";
import { resolveCitation } from "./tools.js";
import type { StoredChunk } from "./types.js";

type DocSource = Memory["provenance"]["sources"][number] & { chunk?: string; hash?: string; version?: string; quote?: string };

export interface SourceChanged {
  id: string;
  kind: string;
  text: string;
  space: string;
  about: string | null;
  /** Whether this person may mark it still true or end it (they can write in its space). */
  writable: boolean;
  citation: {
    document: { id: string; title: string; url: string | null; space: string; source_kind: string } | null;
    status: "changed" | "deleted";
    /** The anchor it cited, and the closest passage now (§5.2): same heading path, else the first. */
    cited_anchor: string | null;
    anchor: string | null;
    heading_path: string[];
    passage: string | null;
    /** What it quoted when it was saved, if anything. */
    quote: string | null;
  };
}

const PASSAGE_CHARS = 1500;

const docSources = (m: Memory) => m.provenance.sources.filter((x) => x.kind === "document" && typeof x.id === "string") as DocSource[];
const split = (s: DocSource) => { const [doc, fromId] = s.id!.split("#"); return { doc, anchor: s.chunk ?? fromId ?? null }; };

/** Confirmed, current memories this person can read whose cited passage changed or was deleted, newest first. */
export function sourceChanged(cf: CF, access: Access, opts: { limit?: number } = {}): SourceChanged[] {
  const chunksOf = new Map<string, StoredChunk[]>();
  const chunks = (doc: string) => { let c = chunksOf.get(doc); if (!c) { c = cf.knowledge.chunks(doc); chunksOf.set(doc, c); } return c; };
  const out: SourceChanged[] = [];
  const memories = cf.store.memories([...access.readable]).filter((m) => m.state === "confirmed" && isCurrent(m) && docSources(m).length)
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  for (const m of memories) {
    for (const src of docSources(m)) {
      const { doc: docId, anchor } = split(src);
      const doc = cf.knowledge.document(docId);
      let item: SourceChanged["citation"] | undefined;
      if (!doc) {
        // Shown as a deleted document, without a title (§5.2).
        item = { document: null, status: "deleted", cited_anchor: anchor, anchor: null, heading_path: [], passage: null,
          quote: typeof src.quote === "string" ? src.quote : null };
      } else if (access.readable.has(doc.space) && anchor && src.hash) {
        const r = resolveCitation(chunks(doc.id), anchor, src.hash);
        if (r.status === "changed") {
          const text = r.chunk?.text ?? null;
          item = { document: { id: doc.id, title: doc.title, url: doc.source.url ?? null, space: access.path(doc.space), source_kind: doc.source.kind },
            status: "changed", cited_anchor: anchor, anchor: r.chunk?.anchor ?? null, heading_path: r.chunk?.heading_path ?? [],
            passage: text && text.length > PASSAGE_CHARS ? `${text.slice(0, PASSAGE_CHARS)}…` : text, quote: typeof src.quote === "string" ? src.quote : null };
        }
      }
      if (!item) continue;
      const about = m.about[0] ? cf.store.get(m.about[0]) as { label?: string } | undefined : undefined;
      out.push({ id: m.id, kind: m.kind, text: m.text, space: access.path(m.space), about: about?.label ?? null, writable: access.writable.has(m.space), citation: item });
      break;                                                         // one entry per memory
    }
    if (opts.limit && out.length >= opts.limit) break;
  }
  return out;
}

/**
 * "Still true": a person who can write in the memory's space checked it against the document as it is now. Its
 * citations of changed passages now point at the current passage (anchor, hash and version; the old quote is dropped),
 * and citations of deleted documents are removed. Returns false when there was nothing to update.
 */
export function markSourceChecked(cf: CF, access: Access, memoryId: string): boolean {
  const m = cf.store.get(memoryId) as Memory | undefined;
  if (!m || !memoryId.startsWith("mem_") || m.state !== "confirmed" || !isCurrent(m) || !access.writable.has(m.space)) return false;
  let changed = false;
  const sources = m.provenance.sources.flatMap((s) => {
    if (s.kind !== "document" || typeof s.id !== "string") return [s];
    const src = s as DocSource;
    const { doc: docId, anchor } = split(src);
    const doc = cf.knowledge.document(docId);
    if (!doc) { changed = true; return []; }
    if (!access.readable.has(doc.space) || !anchor || !src.hash) return [s];
    const r = resolveCitation(cf.knowledge.chunks(doc.id), anchor, src.hash);
    if (r.status !== "changed" || !r.chunk) return [s];
    changed = true;
    const { quote: _q, ...rest } = src;
    return [{ ...rest, id: doc.id, chunk: r.chunk.anchor, hash: r.chunk.hash, version: doc.hash }];
  });
  if (!changed) return false;
  cf.store.put("memory", { ...m, provenance: { ...m.provenance, sources }, updated_at: nowIso() });
  return true;
}
