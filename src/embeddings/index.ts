// The semantic index (MCP Spec §6.2.1): vectors for memories, entities and knowledge chunks in SQLite, kept up to date
// in the background, and brute-force cosine similarity over the readable candidates only.
//
// Scale: brute force reads every readable vector per query (384 bytes each as int8). That is a few milliseconds per
// thousand vectors; past about 200,000 readable vectors per query (or once queries pass ~100 ms) an approximate index
// (sqlite-vec, HNSW) should replace it, still filtered by space before the top-k.
import { createHash } from "node:crypto";
import type { Store } from "../store.js";
import type { Entity, Memory } from "../types.js";
import type { SemanticRanker } from "../knowledge/types.js";
import { diskFreeMb } from "./model.js";
import { type Embedder, EmbedderUnavailable } from "./types.js";

export interface SemanticIndexOptions {
  /** Background pass interval (default 30 s). */
  intervalMs?: number;
  /** Texts per embedding request (default 16). */
  batch?: number;
  /** Items embedded per background pass at most (default 512), so a large backfill is spread out. */
  maxPerPass?: number;
  /** A semantic-only candidate needs at least this cosine similarity (default 0.75 for the local model). */
  floor?: number;
  /** Also require this margin over the query's similarity to a few generic sentences (default 0.01; null: off). */
  anchorMargin?: number | null;
  /** Wait at most this long for a query's embedding before answering lexically (default 3000 ms). */
  queryTimeoutMs?: number;
  /** Background embedding pauses when the database's disk has less free space than this, in MB (default 500). */
  minFreeDiskMb?: number;
  /** The database file's directory, for the disk guard. */
  dataDir?: string;
  log?: (msg: string) => void;
}

/** Generic sentences: how similar a query is to them is its background level (small models rate everything 0.7+). */
const ANCHORS = ["The weather is nice today.", "This is a sentence.", "Please see the attached file.", "Thanks, see you tomorrow.",
  "Item number 42.", "Lorem ipsum dolor sit amet.", "The meeting notes are below.", "It was mentioned last week."];

/** Vectors are stored as int8 (a quarter of float32); cosine similarity barely changes. */
export function packVector(v: Float32Array): Uint8Array {
  let max = 0;
  for (const x of v) max = Math.max(max, Math.abs(x));
  const s = max ? 127 / max : 0;
  const q = new Int8Array(v.length);
  for (let i = 0; i < v.length; i++) q[i] = Math.round(v[i] * s);
  return new Uint8Array(q.buffer);
}
/** Cosine similarity of a unit query vector with a stored int8 vector. */
export function cosine(q: Float32Array, blob: Uint8Array): number {
  const v = new Int8Array(blob.buffer, blob.byteOffset, blob.byteLength);
  if (v.length !== q.length) return -1;
  let dot = 0, n = 0;
  for (let i = 0; i < v.length; i++) { dot += q[i] * v[i]; n += v[i] * v[i]; }
  return n ? dot / Math.sqrt(n) : 0;
}

const hashOf = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

/** What is embedded for a memory (§6.2.1): kind, text, detail and the labels of its subjects. */
export function memoryText(m: Memory, label: (id: string) => string | undefined): string {
  const about = m.about.map(label).filter(Boolean).join(", ");
  return [`${m.kind}: ${m.text}`, m.detail ?? "", about ? `About: ${about}` : ""].filter(Boolean).join("\n");
}
/** What is embedded for an entity: label, aliases, type and description. */
export function entityText(e: Entity): string {
  return [`${e.label} (${e.type})`, e.aliases.length ? `Also: ${e.aliases.join(", ")}` : "", e.description ?? ""].filter(Boolean).join("\n");
}

export type SemanticAnswer = { ok: true; hits: { id: string; score: number }[] } | { ok: false; reason: string };

export class SemanticIndex {
  private timer?: NodeJS.Timeout;
  private kickTimer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private anchors?: Float32Array[];
  private queries = new Map<string, Float32Array>();
  private pausedFor = "";
  private readonly o: SemanticIndexOptions & { intervalMs: number; batch: number; maxPerPass: number; floor: number; queryTimeoutMs: number; minFreeDiskMb: number };

  constructor(readonly store: Store, readonly embedder: Embedder, opts: SemanticIndexOptions = {}) {
    this.o = { intervalMs: 30_000, batch: 16, maxPerPass: 512, floor: 0.75, queryTimeoutMs: 3000, minFreeDiskMb: 500, anchorMargin: 0.01, ...opts };
  }

  get model() { return this.embedder.model; }
  private get db() { return this.store.db; }
  private log(msg: string) { (this.o.log ?? ((s: string) => console.error(s)))(`embeddings: ${msg}`); }

  /** Starts background embedding: now, every interval, and shortly after kick(). */
  start() {
    if (this.timer) return;
    this.timer = setInterval(() => void this.pass(), this.o.intervalMs);
    this.timer.unref();
    this.kick();
  }
  async stop() {
    clearInterval(this.timer); clearTimeout(this.kickTimer);
    this.timer = undefined;
    await this.running;
  }
  /** Something changed: embed it soon (debounced). */
  kick() {
    clearTimeout(this.kickTimer);
    this.kickTimer = setTimeout(() => void this.pass(), 1000);
    this.kickTimer.unref();
  }

  /** Embeds everything pending now, pass after pass (tests, and `ctxfed embeddings backfill`). Stops when a pass makes
   *  no progress (paused or unavailable). */
  async drain(): Promise<{ records: number; chunks: number }> {
    let before = this.pending();
    for (;;) {
      if (!before.records && !before.chunks) return before;
      await this.pass();
      const after = this.pending();
      if (after.records + after.chunks >= before.records + before.chunks) return after;
      before = after;
    }
  }

  /** Records and chunks that still need a vector from the current model. */
  pending(): { records: number; chunks: number } {
    const r = this.db.prepare(`SELECT COUNT(*) AS n FROM records r LEFT JOIN emb_records e ON e.id = r.id
      WHERE r.type IN ('memory', 'entity') AND (e.id IS NULL OR e.model != ? OR e.updated != json_extract(r.json, '$.updated_at'))`).get(this.model) as { n: number };
    const c = this.db.prepare("SELECT COUNT(*) AS n FROM kn_chunks c LEFT JOIN emb_chunks e ON e.id = c.id WHERE e.id IS NULL OR e.model != ?").get(this.model) as { n: number };
    return { records: r.n, chunks: c.n };
  }

  status() {
    return { model: this.model, pending: this.pending(), ...(this.pausedFor ? { paused: this.pausedFor } : {}), provider: this.embedder.status?.() };
  }

  /** One background pass, bounded by maxPerPass. Never runs twice at once. */
  pass(): Promise<void> {
    if (this.running) return this.running;
    this.running = this.runPass().catch((e: Error) => {
      if (!(e instanceof EmbedderUnavailable)) this.log(`background pass failed: ${e.message}`);
    }).finally(() => { this.running = undefined; });
    return this.running;
  }

  private guard(): string {
    if (this.embedder.backgroundAllowed && !this.embedder.backgroundAllowed()) return "little memory available";
    if (this.o.dataDir && diskFreeMb(this.o.dataDir) < this.o.minFreeDiskMb) return "little disk space left";
    return "";
  }

  private async runPass() {
    let done = 0;
    while (done < this.o.maxPerPass) {
      const why = this.guard();
      if (why) { if (why !== this.pausedFor) this.log(`background embedding paused: ${why}`); this.pausedFor = why; return; }
      if (this.pausedFor) { this.log("background embedding resumed"); this.pausedFor = ""; }
      const n = (await this.recordBatch()) || (await this.chunkBatch());
      if (!n) return;
      done += n;
    }
    this.kick();          // more to do: carry on soon, after other work had its turn
  }

  private async recordBatch(): Promise<number> {
    const rows = this.db.prepare(`SELECT r.id, r.json, e.hash AS hash, e.model AS model FROM records r LEFT JOIN emb_records e ON e.id = r.id
      WHERE r.type IN ('memory', 'entity') AND (e.id IS NULL OR e.model != ? OR e.updated != json_extract(r.json, '$.updated_at'))
      ORDER BY r.id LIMIT ?`).all(this.model, this.o.batch) as { id: string; json: string; hash: string | null; model: string | null }[];
    if (!rows.length) return 0;
    const label = (id: string) => { const r = this.store.get(id) as Entity | undefined; return r && "label" in r ? r.label : undefined; };
    const items = rows.map((r) => {
      const rec = JSON.parse(r.json) as Memory | Entity;
      const text = r.id.startsWith("mem_") ? memoryText(rec as Memory, label) : entityText(rec as Entity);
      return { id: r.id, updated: rec.updated_at, text, hash: hashOf(text), same: r.model === this.model && r.hash === hashOf(text) };
    });
    const touch = this.db.prepare("UPDATE emb_records SET updated = ? WHERE id = ?");
    for (const it of items.filter((i) => i.same)) touch.run(it.updated, it.id);       // e.g. only a helpful count changed
    const todo = items.filter((i) => !i.same);
    if (todo.length) {
      const vecs = await this.embedder.embed(todo.map((t) => t.text), "passage", { priority: "background" });
      const put = this.db.prepare("INSERT OR REPLACE INTO emb_records (id, model, hash, updated, vec) SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM records WHERE id = ?)");
      this.store.tx(() => todo.forEach((t, i) => put.run(t.id, this.model, t.hash, t.updated, packVector(vecs[i]), t.id)));
    }
    return rows.length;
  }

  private async chunkBatch(): Promise<number> {
    const rows = this.db.prepare(`SELECT c.id, c.heading, c.text FROM kn_chunks c LEFT JOIN emb_chunks e ON e.id = c.id
      WHERE e.id IS NULL OR e.model != ? ORDER BY c.id LIMIT ?`).all(this.model, Math.max(1, Math.floor(this.o.batch / 2))) as { id: number; heading: string; text: string }[];
    if (!rows.length) return 0;
    // Each chunk is prefixed with its document title and heading path (§6.2.1).
    const vecs = await this.embedder.embed(rows.map((r) => `${r.heading}\n${r.text}`), "passage", { priority: "background" });
    const put = this.db.prepare("INSERT OR REPLACE INTO emb_chunks (id, model, vec) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM kn_chunks WHERE id = ?)");
    this.store.tx(() => rows.forEach((r, i) => put.run(r.id, this.model, packVector(vecs[i]), r.id)));
    return rows.length;
  }

  /** Re-embedding after a model change is in progress: vectors of another model exist (§6.2.1, item 6). */
  private modelChanging(table: "emb_records" | "emb_chunks"): boolean {
    return !!this.db.prepare(`SELECT 1 FROM ${table} WHERE model != ? LIMIT 1`).get(this.model);
  }

  private async queryVector(query: string): Promise<{ q: Float32Array; floor: number }> {
    let q = this.queries.get(query);
    if (!q) {
      [q] = await this.embedder.embed([query], "query", { priority: "query", timeoutMs: this.o.queryTimeoutMs });
      this.queries.set(query, q);
      if (this.queries.size > 64) this.queries.delete(this.queries.keys().next().value!);
    }
    let floor = this.o.floor;
    if (this.o.anchorMargin != null) {
      this.anchors ??= await this.embedder.embed(ANCHORS, "passage", { priority: "query", timeoutMs: this.o.queryTimeoutMs });
      let a = -1;
      for (const v of this.anchors) { let d = 0; for (let i = 0; i < v.length; i++) d += v[i] * q[i]; a = Math.max(a, d); }
      floor = Math.max(floor, a + this.o.anchorMargin);
    }
    return { q, floor };
  }

  /**
   * Semantic ranking of the given records (already narrowed to readable, filtered candidates by the caller), with their
   * current `updated_at`: a vector made before the record last changed isn't used. Best first, above the floor.
   */
  async rankRecords(query: string, candidates: Map<string, string>, limit = 50): Promise<SemanticAnswer> {
    if (this.modelChanging("emb_records")) return { ok: false, reason: "re-embedding after a model change" };
    let qv: { q: Float32Array; floor: number };
    try { qv = await this.queryVector(query); } catch (e) { return { ok: false, reason: (e as Error).message }; }
    const ids = [...candidates.keys()];
    const hits: { id: string; score: number }[] = [];
    for (let i = 0; i < ids.length; i += 500) {
      const part = ids.slice(i, i + 500);
      const rows = this.db.prepare(`SELECT id, updated, vec FROM emb_records WHERE model = ? AND id IN (${part.map(() => "?").join(",")})`)
        .all(this.model, ...part) as { id: string; updated: string; vec: Uint8Array }[];
      for (const r of rows) {
        if (candidates.get(r.id) !== r.updated) continue;
        const s = cosine(qv.q, r.vec);
        if (s >= qv.floor) hits.push({ id: r.id, score: s });
      }
    }
    hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    return { ok: true, hits: hits.slice(0, limit) };
  }

  /** The knowledge library's semantic ranker: chunks in the given spaces (and documents, if given) only. */
  ranker(): SemanticRanker {
    return {
      name: this.model,
      rank: async (query, spaces, limit, docs) => {
        if (!spaces.length || (docs && !docs.length)) return [];
        if (this.modelChanging("emb_chunks")) throw new EmbedderUnavailable("re-embedding after a model change");
        const { q, floor } = await this.queryVector(query);
        const where = `c.space IN (${spaces.map(() => "?").join(",")})${docs ? ` AND c.doc IN (${docs.map(() => "?").join(",")})` : ""}`;
        const out: { chunk: number; score: number }[] = [];
        for (const r of this.db.prepare(`SELECT e.id, e.vec FROM emb_chunks e JOIN kn_chunks c ON c.id = e.id WHERE e.model = ? AND ${where}`)
          .iterate(this.model, ...spaces, ...(docs ?? [])) as Iterable<{ id: number; vec: Uint8Array }>) {
          const s = cosine(q, r.vec);
          if (s >= floor) out.push({ chunk: r.id, score: s });
        }
        return out.sort((a, b) => b.score - a.score || a.chunk - b.chunk).slice(0, limit);
      },
    };
  }
}
