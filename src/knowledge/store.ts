// The knowledge library's storage and sync engine (knowledge-library.md §3, §4, §7, §11, §12).
//
// - One document per (source, item_id); a new version replaces the text, chunks and index entries in one transaction,
//   keeping the document id (§3.2, §7.2).
// - Every item goes through the same path, whether it came from an upload or (later) a connector: normalise, redact,
//   chunk, check limits and the storage hook, then store (§4).
// - Runs process one item at a time, so memory stays bounded by one document's text (at most max_document_chars).
import { isDiskFull } from "../storage.js";
import type { Store } from "../store.js";
import { CFError } from "../types.js";
import { normText, nowIso } from "../util.js";
import { monotonicFactory } from "ulid";
import { chunkText } from "./chunk.js";
import { normalise, redact, sha256Hex } from "./normalise.js";
import { type Change, KNOWLEDGE_LIMITS, PAGE_STARTS, PAGES_WITHOUT_TEXT, SourceError, type KnowledgeDocument, type KnowledgeSource, type RunReport, type SemanticRanker,
         type StoredChunk, type UpstreamItem, type KnowledgeChange } from "./types.js";

const ulid = monotonicFactory();
export const knowledgeId = (prefix: "doc" | "src") => `${prefix}_${ulid()}`;

/** A change to stored documents, offered to the product before it happens (quotas, plans). Throw a CFError to refuse:
 *  `limit_exceeded` skips the item with that code (§4.4, §12); any other code skips it with that code. */
export interface KnowledgeWrite {
  /** The person adding, re-syncing or deleting. */
  user: string;
  space: string;
  action: "add" | "update" | "delete";
  /** Change in stored bytes (§12): normalised text plus a fixed overhead per chunk for its index entries. */
  delta_bytes: number;
}
export type KnowledgeWriteHook = (w: KnowledgeWrite) => void;

export const OWNER_LEFT = "The person who connected this source is no longer an owner of the space. Another owner can take it over, with their own credential if it needs one.";

/** Chunks kept per document (§4.4). A million characters of prose make about 300; a page of nothing but one-letter
 *  headings makes 160,000, and indexing them would hold up the server for seconds. */
const MAX_CHUNKS = 10_000;

/** Bytes a document counts for (§12): its normalised text, plus 64 bytes per chunk for the chunk row and index. */
export const storedBytes = (text: string, chunks: number) => Buffer.byteLength(text, "utf8") + 64 * chunks;

interface DocRow { id: string; json: string; stored_bytes: number }
interface ChunkRow { id: number; doc: string; n: number; hash: string; start: number; end: number; tokens: number; heading_path: string; text: string }
const toChunk = (r: ChunkRow): StoredChunk & { row: number; doc: string } =>
  ({ row: r.id, doc: r.doc, anchor: `c${r.n}`, heading_path: JSON.parse(r.heading_path), start: r.start, end: r.end, hash: r.hash, tokens: r.tokens, text: r.text });

export class Knowledge {
  /** Optional semantic retrieval, fused with lexical ranking when set (MCP Spec §6.2.1). */
  semantic?: SemanticRanker;
  readonly limits = { ...KNOWLEDGE_LIMITS };
  private running = new Set<string>();
  /** Called with the ids of sources deleted with their space, so their credentials go too (§3.4, §11.1). */
  onSourcesDeleted?: (sources: string[]) => void;
  /** Called when an account is deleted, with the credentials its sources used: delete all it owned, stop its runs (§3.4). */
  onUserForgotten?: (user: string, sources: string[], credentials: string[]) => void;
  /** Called after a sync run (a source's or an upload's) that added, changed or removed documents (§9.1). */
  onChanged?: (change: KnowledgeChange) => unknown;

  constructor(readonly store: Store, private readonly beforeWrite?: () => KnowledgeWriteHook | undefined) {}

  private get db() { return this.store.db; }

  // ---- sources ----------------------------------------------------------------------------------------------------
  putSource(s: KnowledgeSource) {
    this.db.prepare("INSERT INTO kn_sources (id, space, kind, json, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET space = excluded.space, kind = excluded.kind, json = excluded.json")
      .run(s.id, s.space, s.kind, JSON.stringify(s), s.created_at);
  }
  source(id: string): KnowledgeSource | undefined {
    const r = this.db.prepare("SELECT json FROM kn_sources WHERE id = ?").get(id) as { json: string } | undefined;
    return r && JSON.parse(r.json);
  }
  sources(spaces: Iterable<string>): KnowledgeSource[] {
    const ids = [...spaces];
    if (!ids.length) return [];
    return (this.db.prepare(`SELECT json FROM kn_sources WHERE space IN (${ids.map(() => "?").join(",")}) ORDER BY created_at, id`).all(...ids) as { json: string }[])
      .map((r) => JSON.parse(r.json));
  }
  /** The space's upload source, created on first use (§6.1: at most one per space). */
  uploadSource(space: string, user: string): KnowledgeSource {
    const r = this.db.prepare("SELECT json FROM kn_sources WHERE space = ? AND kind = 'upload' ORDER BY created_at LIMIT 1").get(space) as { json: string } | undefined;
    if (r) return JSON.parse(r.json);
    const now = nowIso();
    const s: KnowledgeSource = { id: knowledgeId("src"), space, kind: "upload", name: "Uploads", config: {}, credential: null, about: [],
      schedule: { manual: true }, propose: "manual", state: "active", last_run: null, last_ok_at: null, next_run_at: null,
      created_by: user, created_at: now, updated_at: now, extensions: {} };
    this.putSource(s);
    return s;
  }
  /** The stored version of an item, so a connector fetches only what changed (§7.2, item 3). */
  version(source: string, itemId: string): string | undefined {
    return (this.db.prepare("SELECT version FROM kn_documents WHERE source = ? AND item_id = ?").get(source, itemId) as { version: string } | undefined)?.version;
  }
  /** Item ids and versions of a source's documents, in pages (bounded memory). */
  *versions(source: string): Generator<{ item_id: string; version: string }> {
    let after = "";
    for (;;) {
      const rows = this.db.prepare("SELECT item_id, version FROM kn_documents WHERE source = ? AND item_id > ? ORDER BY item_id LIMIT 500").all(source, after) as { item_id: string; version: string }[];
      if (!rows.length) return;
      yield* rows;
      after = rows[rows.length - 1].item_id;
    }
  }
  documentCount(source: string): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM kn_documents WHERE source = ?").get(source) as { n: number }).n;
  }
  isRunning(source: string) { return this.running.has(source); }
  /** The private cursor of a source (§3.1): never returned through MCP, exports or the web API. */
  cursor(source: string): unknown {
    const r = this.db.prepare("SELECT cursor FROM kn_sources WHERE id = ?").get(source) as { cursor: string | null } | undefined;
    return r?.cursor ? JSON.parse(r.cursor) : null;
  }
  setCursor(source: string, cursor: unknown) {
    this.db.prepare("UPDATE kn_sources SET cursor = ? WHERE id = ?").run(cursor == null ? null : JSON.stringify(cursor), source);
  }
  runs(source: string): RunReport[] {
    return (this.db.prepare("SELECT json FROM kn_runs WHERE source = ? ORDER BY started_at DESC, rowid DESC").all(source) as { json: string }[]).map((r) => JSON.parse(r.json));
  }
  /** Deletes a source with its documents and run reports (§7.5, §11.1). */
  deleteSource(id: string, user: string) {
    for (const d of this.db.prepare("SELECT id FROM kn_documents WHERE source = ?").all(id) as { id: string }[]) this.deleteDocument(d.id, user, { exclude: false });
    this.db.prepare("DELETE FROM kn_runs WHERE source = ?").run(id);
    this.db.prepare("DELETE FROM kn_sources WHERE id = ?").run(id);
  }

  // ---- documents --------------------------------------------------------------------------------------------------
  document(id: string): KnowledgeDocument | undefined {
    const r = this.db.prepare("SELECT json FROM kn_documents WHERE id = ?").get(id) as { json: string } | undefined;
    return r && JSON.parse(r.json);
  }
  documentByItem(source: string, itemId: string): (KnowledgeDocument & { stored_bytes: number }) | undefined {
    const r = this.db.prepare("SELECT id, json, stored_bytes FROM kn_documents WHERE source = ? AND item_id = ?").get(source, itemId) as DocRow | undefined;
    return r && { ...JSON.parse(r.json), stored_bytes: r.stored_bytes };
  }
  documentsByUrl(url: string): KnowledgeDocument[] {
    return (this.db.prepare("SELECT json FROM kn_documents WHERE url = ? ORDER BY id").all(url) as { json: string }[]).map((r) => JSON.parse(r.json));
  }
  /** Documents in the given spaces, newest first (upstream time, else fetch time). */
  documents(spaces: Iterable<string>, opts: { source?: string; limit?: number; offset?: number } = {}): KnowledgeDocument[] {
    const ids = [...spaces];
    if (!ids.length) return [];
    const where = `space IN (${ids.map(() => "?").join(",")})${opts.source ? " AND source = ?" : ""}`;
    const params: (string | number)[] = [...ids, ...(opts.source ? [opts.source] : [])];
    return (this.db.prepare(`SELECT json FROM kn_documents WHERE ${where} ORDER BY sort_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...params, opts.limit ?? -1, opts.offset ?? 0) as { json: string }[]).map((r) => JSON.parse(r.json));
  }
  /** Document count and stored bytes in the given spaces (§12). */
  usage(spaces: Iterable<string>): { documents: number; bytes: number } {
    const ids = [...spaces];
    if (!ids.length) return { documents: 0, bytes: 0 };
    const r = this.db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(stored_bytes), 0) AS b FROM kn_documents WHERE space IN (${ids.map(() => "?").join(",")})`).get(...ids) as { n: number; b: number };
    return { documents: r.n, bytes: r.b };
  }
  chunks(doc: string): (StoredChunk & { row: number; doc: string })[] {
    return (this.db.prepare("SELECT * FROM kn_chunks WHERE doc = ? ORDER BY n").all(doc) as unknown as ChunkRow[]).map(toChunk);
  }
  chunkRows(rows: number[]): (StoredChunk & { row: number; doc: string })[] {
    if (!rows.length) return [];
    const out: (StoredChunk & { row: number; doc: string })[] = [];
    for (let i = 0; i < rows.length; i += 500) {
      const part = rows.slice(i, i + 500);
      out.push(...(this.db.prepare(`SELECT * FROM kn_chunks WHERE id IN (${part.map(() => "?").join(",")})`).all(...part) as unknown as ChunkRow[]).map(toChunk));
    }
    return out;
  }

  /**
   * Deletes a document with its chunks and index entries, in this call (§11.1). Deleting a synced document by hand
   * also excludes its item from the source, or the next run would bring it back; uploads are not excluded.
   */
  deleteDocument(id: string, user: string, opts: { exclude?: boolean } = {}): boolean {
    const r = this.db.prepare("SELECT id, json, stored_bytes FROM kn_documents WHERE id = ?").get(id) as DocRow | undefined;
    if (!r) return false;
    const d = JSON.parse(r.json) as KnowledgeDocument;
    this.beforeWrite?.()?.({ user, space: d.space, action: "delete", delta_bytes: -r.stored_bytes });
    this.store.tx(() => {
      this.db.prepare("DELETE FROM kn_chunks WHERE doc = ?").run(id);
      this.db.prepare("DELETE FROM kn_documents WHERE id = ?").run(id);
      this.db.prepare("DELETE FROM kn_rejected WHERE doc = ?").run(id);
      const src = this.source(d.source.id);
      if (src && src.kind !== "upload" && opts.exclude !== false) {
        const exclude = Array.isArray(src.config.exclude) ? (src.config.exclude as string[]) : [];
        if (!exclude.includes(d.source.item_id)) this.putSource({ ...src, config: { ...src.config, exclude: [...exclude, d.source.item_id] }, updated_at: nowIso() });
      }
    });
    return true;
  }

  /** Deletes everything in these spaces (a space or account is deleted, MCP Spec §11). */
  deleteSpaces(spaces: string[]) {
    const gone = (this.db.prepare(`SELECT id FROM kn_sources WHERE space IN (${spaces.map(() => "?").join(",") || "''"})`).all(...spaces) as { id: string }[]).map((r) => r.id);
    if (gone.length) this.onSourcesDeleted?.(gone);
    for (const s of spaces) {
      this.db.prepare("DELETE FROM kn_chunks WHERE space = ?").run(s);
      this.db.prepare("DELETE FROM kn_documents WHERE space = ?").run(s);
      this.db.prepare("DELETE FROM kn_rejected WHERE space = ?").run(s);
      for (const src of this.db.prepare("SELECT id FROM kn_sources WHERE space = ?").all(s) as { id: string }[]) this.db.prepare("DELETE FROM kn_runs WHERE source = ?").run(src.id);
      this.db.prepare("DELETE FROM kn_sources WHERE space = ?").run(s);
    }
  }

  /**
   * A person's account is being deleted (§3.4): every credential they saved goes, and the sources that used one, or that
   * they set up without one, pause with `credential_owner_left` until another owner takes over. Documents stay: they
   * belong to the space. Call inside the transaction that deletes the account.
   */
  forgetUser(user: string) {
    const mine = (this.db.prepare("SELECT json FROM kn_sources").all() as { json: string }[]).map((r) => JSON.parse(r.json) as KnowledgeSource)
      .filter((s) => s.created_by === user || s.credential?.owner_user === user);
    const orphaned = mine.filter((s) => s.kind !== "upload" && (s.credential ? s.credential.owner_user === user : true));
    this.onUserForgotten?.(user, orphaned.map((s) => s.id), orphaned.flatMap((s) => (s.credential ? [s.credential.id] : [])));
    this.db.prepare("DELETE FROM kn_credentials WHERE owner_user = ?").run(user);     // also when sources are off
    for (const s of mine) {
      this.putSource({ ...s, created_by: s.created_by === user ? "" : s.created_by });
      if (orphaned.includes(s)) this.ownerLeft(s.id);
    }
  }

  /** Pauses a source whose credential owner left, dropping the credential, with a report that says so (§3.4). */
  ownerLeft(id: string) {
    const s = this.source(id);
    if (!s) return;
    const now = nowIso();
    const last = { source: id, started_at: now, finished_at: now, full_listing: false, outcome: "failed" as const,
      counts: { added: 0, updated: 0, unchanged: 0, removed: 0, failed: 0, skipped: 0 }, errors: [{ code: "credential_owner_left", message: OWNER_LEFT, item_id: null }] };
    this.db.prepare("INSERT INTO kn_runs (source, started_at, json) VALUES (?, ?, ?)").run(id, now, JSON.stringify({ ...last, documents: [] }));
    this.putSource({ ...s, credential: null, state: "paused", next_run_at: null, last_run: last, updated_at: now });
  }

  // ---- rejected proposals (§9.4) ----------------------------------------------------------------------------------
  /** Remembers that a person rejected this proposal (memory space, cited document, normalised text). */
  rejectProposal(space: string, doc: string, text: string) {
    this.db.prepare("INSERT OR REPLACE INTO kn_rejected (space, doc, text_hash, at) VALUES (?, ?, ?, ?)").run(space, doc, sha256Hex(normText(text)), nowIso());
  }
  /** Whether a person rejected this proposal before. */
  wasRejected(space: string, doc: string, text: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM kn_rejected WHERE space = ? AND doc = ? AND text_hash = ?").get(space, doc, sha256Hex(normText(text)));
  }

  // ---- sync (§7.2) -------------------------------------------------------------------------------------------------
  /**
   * One run of a source over items from its upstream: the changes since the cursor, or the complete listing when
   * `fullListing` is true (then every document the listing didn't return is removed). Items are processed one at a
   * time; processing an item twice is harmless (idempotent by item id and version).
   */
  async sync(sourceId: string, items: Iterable<UpstreamItem> | AsyncIterable<UpstreamItem>,
             opts: { fullListing?: boolean | (() => boolean); by: string; authorName?: string; errors?: RunReport["errors"] }): Promise<RunReport> {
    const src = this.source(sourceId);
    if (!src) throw new CFError("not_found", "No such source");
    if (this.running.has(sourceId)) throw new CFError("conflict", "This source is already syncing. Try again when it has finished.");
    this.running.add(sourceId);
    const full = () => typeof opts.fullListing === "function" ? opts.fullListing() : !!opts.fullListing;
    const report: RunReport = { source: src.id, started_at: nowIso(), finished_at: "", full_listing: full(), outcome: "ok",
      counts: { added: 0, updated: 0, unchanged: 0, removed: 0, failed: 0, skipped: 0 }, documents: [], errors: [] };
    const seen = new Set<string>();
    const note = (change: Change, entry: RunReport["documents"][number]) => {
      report.counts[change]++;
      if (change !== "unchanged") report.documents.push(entry);
    };
    // An upstream error ends the listing early: what was read is kept, nothing is removed, and the cursor isn't moved
    // (the caller commits it only after a complete run).
    let stopped: { code: string; message: string } | undefined;
    try {
      try {
       for await (const item of items) {
        if (!item || typeof item.item_id !== "string" || !item.item_id) { note("failed", { item_id: String(item?.item_id ?? ""), change: "failed", code: "conversion_failed", message: "Item without an id" }); continue; }
        seen.add(item.item_id);
        if (item.error) {
          const change: Change = item.error.code === "limit_exceeded" ? "skipped" : "failed";
          note(change, { item_id: item.item_id, change, code: item.error.code, message: item.error.message });
          continue;
        }
        try {
          const r = this.ingest(src, item, opts.by, opts.authorName);
          if (item.deleted && r.change === "unchanged") continue;          // already gone: nothing to report
          note(r.change, { item_id: item.item_id, ...(r.id ? { id: r.id } : {}), change: r.change, ...(r.redactions ? { redactions: r.redactions } : {}) });
        } catch (e) {
          // A nearly full disk ends a source's run, so the next one picks up these items again.
          if (isDiskFull(e) && src.kind !== "upload") throw new SourceError("upstream_unavailable", e.message);
          const code = e instanceof CFError ? (e.code === "limit_exceeded" ? "limit_exceeded" : e.code) : "conversion_failed";
          const change: Change = e instanceof CFError ? "skipped" : "failed";
          note(change, { item_id: item.item_id, change, code, message: e instanceof CFError ? e.message : "The item could not be converted." });
        }
       }
      } catch (e) {
        stopped = e instanceof SourceError ? { code: e.code, message: e.message } : { code: "upstream_unavailable", message: "The upstream couldn't be read. It will be tried again." };
        report.errors.push({ ...stopped, item_id: null });
      }
      report.full_listing = full() && !stopped;
      if (report.full_listing) {
        const gone = (this.db.prepare("SELECT id, item_id FROM kn_documents WHERE source = ?").all(src.id) as { id: string; item_id: string }[]).filter((d) => !seen.has(d.item_id));
        for (const d of gone) {
          try { this.deleteDocument(d.id, opts.by, { exclude: false }); note("removed", { item_id: d.item_id, id: d.id, change: "removed" }); }
          catch (e) { note("failed", { item_id: d.item_id, id: d.id, change: "failed", code: e instanceof CFError ? e.code : "internal_error" }); }
        }
      }
    } finally {
      this.running.delete(sourceId);
    }
    for (const e of opts.errors ?? []) report.errors.push(e);
    const c = report.counts;
    const done = c.added + c.updated + c.unchanged + c.removed;
    report.outcome = (c.failed || stopped) && !done ? "failed" : c.failed || c.skipped || stopped || report.errors.length ? "partial" : "ok";
    report.finished_at = nowIso();
    const { documents: _docs, ...last } = report;
    const now = report.finished_at;
    this.store.tx(() => {
      const cur = this.source(src.id) ?? src;
      this.putSource({ ...cur, last_run: last, ...(report.outcome !== "failed" ? { last_ok_at: now } : {}), updated_at: now });
      this.db.prepare("INSERT INTO kn_runs (source, started_at, json) VALUES (?, ?, ?)").run(src.id, report.started_at, JSON.stringify(report));
      // Keep the last 20 run reports per source (§7.3).
      this.db.prepare("DELETE FROM kn_runs WHERE source = ? AND rowid NOT IN (SELECT rowid FROM kn_runs WHERE source = ? ORDER BY started_at DESC, rowid DESC LIMIT 20)").run(src.id, src.id);
    });
    if (c.added || c.updated || c.removed) this.changed(src, report, opts.by);
    return report;
  }

  /** Tells onChanged which documents a run added, changed or removed. A listener's error never fails the run. */
  private changed(src: KnowledgeSource, report: RunReport, by: string) {
    if (!this.onChanged) return;
    const documents = report.documents.filter((d) => d.id && (d.change === "added" || d.change === "updated" || d.change === "removed"))
      .map((d) => ({ id: d.id!, change: d.change as "added" | "updated" | "removed", hash: d.change === "removed" ? null : this.document(d.id!)?.hash ?? null }));
    try { this.onChanged({ source: src.id, space: src.space, kind: src.kind, propose: src.propose, by, finished_at: report.finished_at, trigger: "sync", documents }); }
    catch { /* a listener must never break a sync */ }
  }

  /** Processes one upstream item (§7.2, item 3). Throws a CFError to skip it, anything else to fail it. */
  private ingest(src: KnowledgeSource, item: UpstreamItem, by: string, authorName?: string): { change: Change; id?: string; redactions?: number } {
    const existing = this.documentByItem(src.id, item.item_id);
    if (item.deleted) {
      if (!existing) return { change: "unchanged" };
      this.deleteDocument(existing.id, by, { exclude: false });
      return { change: "removed", id: existing.id };
    }
    if (existing && item.version !== undefined && existing.source.version === item.version) return { change: "unchanged", id: existing.id };
    const paged = Array.isArray(item.pages) ? joinPages(item.pages) : undefined;
    if (paged) item = { ...item, text: paged.text };
    if (typeof item.text !== "string") throw new Error("no text");
    const L = this.limits;
    const n = normalise(item.text);
    const version = item.version ?? `sha256:${sha256Hex(n.text)}`;
    if (existing && existing.source.version === version) return { change: "unchanged", id: existing.id };
    const originalBytes = item.bytes ?? Buffer.byteLength(item.text, "utf8");
    if (originalBytes > L.max_original_bytes) throw new CFError("limit_exceeded", `Larger than ${Math.round(L.max_original_bytes / 1048576)} MB`);
    if (!existing) {
      const count = (this.db.prepare("SELECT COUNT(*) AS n FROM kn_documents WHERE source = ?").get(src.id) as { n: number }).n;
      if (count >= L.max_documents_per_source) throw new CFError("limit_exceeded", `This source already has ${L.max_documents_per_source} documents`);
    }
    // Redact before anything is chunked, indexed or stored (§4.2), then cut at the last chunk boundary that fits (§4.4).
    const red = paged ? { text: n.text, redactions: paged.redactions, kinds: paged.kinds } : redact(n.text);
    let chunks = chunkText(red.text, L.max_chunk_tokens);
    let truncated = !!item.cut;
    const keep = chunks.findIndex((c) => c.end > L.max_document_chars);
    if (keep !== -1) { chunks = chunks.slice(0, Math.max(keep, 1)); truncated = true; }
    if (chunks.length > MAX_CHUNKS) { chunks = chunks.slice(0, MAX_CHUNKS); truncated = true; }
    const text = chunks.map((c) => c.text).join("");
    const bytes = storedBytes(text, chunks.length);
    this.beforeWrite?.()?.({ user: by, space: src.space, action: existing ? "update" : "add", delta_bytes: bytes - (existing?.stored_bytes ?? 0) });

    const now = nowIso();
    const user = this.store.user(by);
    const invisible = (item.invisible_removed ?? 0) + n.invisible_removed + (paged?.invisible ?? 0);
    const author = item.author ?? (src.kind === "upload" ? { name: authorName ?? user?.label ?? by } : undefined);
    const doc: KnowledgeDocument = {
      id: existing?.id ?? knowledgeId("doc"), space: src.space,
      source: { id: src.id, kind: src.kind, item_id: item.item_id, ...(item.url ? { url: item.url } : {}), version,
                ...(item.updated_at_source ? { updated_at_source: item.updated_at_source } : {}), fetched_at: now },
      title: (item.title ?? "").trim().slice(0, 300) || item.item_id.split("/").pop()!.slice(0, 300),
      mime: item.mime ?? "text/markdown", ...(author ? { author } : {}),
      about: [...new Set([...(src.about ?? []), ...(existing?.about ?? [])])],
      hash: `sha256:${sha256Hex(text)}`, bytes: originalBytes, chars: [...text].length, chunk_count: chunks.length, truncated,
      privacy: { redactions: red.redactions, kinds: red.kinds },
      created_at: existing?.created_at ?? now, updated_at: now,
      extensions: { ...(existing?.extensions ?? {}), ...(invisible ? { "dev.contextfederation/invisible_removed": invisible } : {}) },
    };
    if (!invisible) delete doc.extensions["dev.contextfederation/invisible_removed"];
    delete doc.extensions[PAGE_STARTS]; delete doc.extensions[PAGES_WITHOUT_TEXT];
    if (paged) {
      doc.extensions[PAGE_STARTS] = paged.starts.filter(([, at]) => at < doc.chars);
      if (paged.without) doc.extensions[PAGES_WITHOUT_TEXT] = paged.without;
    }
    const heading = (path: string[]) => [doc.title, ...path].join(" / ");
    // Text, chunks and index entries change together, so a reader never sees two versions mixed (§7.2).
    this.store.tx(() => {
      if (existing) this.db.prepare("DELETE FROM kn_chunks WHERE doc = ?").run(doc.id);
      this.db.prepare(`INSERT INTO kn_documents (id, source, item_id, space, version, sort_at, url, stored_bytes, json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                       ON CONFLICT (id) DO UPDATE SET version = excluded.version, sort_at = excluded.sort_at, url = excluded.url, space = excluded.space,
                       stored_bytes = excluded.stored_bytes, json = excluded.json`)
        .run(doc.id, src.id, item.item_id, src.space, version, doc.source.updated_at_source ?? now, item.url ?? null, bytes, JSON.stringify(doc));
      const ins = this.db.prepare("INSERT INTO kn_chunks (doc, space, n, hash, start, end, tokens, heading_path, heading, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      chunks.forEach((c, i) => ins.run(doc.id, src.space, i + 1, c.hash, c.start, c.end, c.tokens, JSON.stringify(c.heading_path), heading(c.heading_path), c.text));
    });
    return { change: existing ? "updated" : "added", id: doc.id, redactions: red.redactions };
  }
}

/**
 * The text of a paged original (§4.1): each page normalised and redacted on its own, so the offsets where pages start
 * stay true after the whole text is normalised and redacted again (both are no-ops then); pages without text are
 * skipped but keep their numbers (§4.3.7).
 */
export function joinPages(pages: string[]) {
  const parts: string[] = [];
  const starts: [number, number][] = [];
  let at = 0, redactions = 0, invisible = 0, without = 0;
  const kinds = new Set<string>();
  pages.forEach((raw, i) => {
    const n = normalise(String(raw ?? ""));
    invisible += n.invisible_removed;
    const r = redact(n.text.replace(/^\s*\n/, "").replace(/\s+$/, ""));
    if (!r.text.trim()) { without++; return; }
    redactions += r.redactions; r.kinds.forEach((x) => kinds.add(x));
    if (parts.length) at += 2;                                   // the blank line between pages
    starts.push([i + 1, at]);
    parts.push(r.text);
    at += [...r.text].length;
  });
  return { text: parts.length ? parts.join("\n\n") + "\n" : "", starts, without, redactions, kinds: [...kinds].sort(), invisible };
}
