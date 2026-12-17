// Records of the Knowledge Library (knowledge-library.md §3, §7.3, §8.6).

export interface KnowledgeSource {
  id: string;
  space: string;
  /** Profile (§6): "upload" so far; connectors add their own kinds. */
  kind: string;
  name: string;
  config: Record<string, unknown>;
  credential: null | { id: string; kind: string; account: string; scopes: string[]; owner_user: string };
  about: string[];
  schedule: { every_minutes: number } | { manual: true };
  propose: "off" | "manual" | "on_change";
  state: "active" | "paused" | "error" | "disabled";
  last_run?: Omit<RunReport, "documents"> | null;
  last_ok_at?: string | null;
  next_run_at?: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  extensions: Record<string, unknown>;
}

export interface KnowledgeDocument {
  id: string;
  space: string;
  source: { id: string; kind: string; item_id: string; url?: string; version: string; updated_at_source?: string; fetched_at: string };
  title: string;
  mime: string;
  author?: { name: string };
  about: string[];
  hash: string;
  bytes: number;
  chars: number;
  chunk_count: number;
  truncated: boolean;
  privacy: { redactions: number; kinds: string[] };
  created_at: string;
  updated_at: string;
  extensions: Record<string, unknown>;
}

export interface StoredChunk { anchor: string; heading_path: string[]; start: number; end: number; hash: string; tokens: number; text: string }

export type Change = "added" | "updated" | "unchanged" | "removed" | "failed" | "skipped";

export interface RunReport {
  source: string;
  started_at: string;
  finished_at: string;
  full_listing: boolean;
  outcome: "ok" | "partial" | "failed";
  counts: Record<Change, number>;
  documents: { item_id: string; id?: string; change: Change; redactions?: number; code?: string; message?: string }[];
  errors: { code: string; message: string; item_id: string | null }[];
}

/** One item from an upstream (or an upload), as a sync run sees it (§7.2). */
export interface UpstreamItem {
  item_id: string;
  deleted?: boolean;
  title?: string;
  mime?: string;
  version?: string;
  url?: string;
  author?: { name: string };
  updated_at_source?: string;
  /** Normalised or raw text; normalised again on ingest. */
  text?: string;
  /** Size of the original in bytes, when known (defaults to the text's UTF-8 size). */
  bytes?: number;
  /** The text was cut while reading (beyond what the server keeps). */
  cut?: boolean;
  invisible_removed?: number;
  /** The item could not be read (too large, not text): reported in the run, nothing stored. */
  error?: { code: string; message: string };
}

/** What a server advertises (§4.4, §8.6). */
export const KNOWLEDGE_LIMITS = {
  max_original_bytes: 25 * 1024 * 1024,
  max_document_chars: 1_000_000,
  max_chunk_tokens: 800,
  max_documents_per_source: 10_000,
};

/** Semantic retrieval (MCP Spec §6.2.1) plugs in here: given the readable spaces (and the documents a filter allows, if
 *  any), it returns chunk row ids with similarity scores above its floor; search fuses them with the lexical ranking
 *  (reciprocal rank fusion). Built in: SemanticIndex.ranker() (src/embeddings), when embeddings are on. */
export interface SemanticRanker {
  name: string;
  rank(query: string, spaces: string[], limit: number, docs?: string[]): Promise<{ chunk: number; score: number }[]>;
}

/** An upstream error that ends a run early (Knowledge Library §7.3 codes: source_auth, not_found,
 *  upstream_rate_limited, upstream_unavailable, …). Its message is shown to the space's editors and owners, so it never
 *  carries a credential or a raw upstream body. */
export class SourceError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = "SourceError"; }
}

/**
 * What a sync run changed (Knowledge Library §9.1), offered to CFHooks.onKnowledgeChanged after the run is saved: the
 * documents added, updated or removed, each with its content hash (null when removed). Products use it to draft
 * proposals in the background; `propose` is the source's setting (§9.5).
 */
export interface KnowledgeChange {
  source: string;
  space: string;
  kind: string;
  propose: KnowledgeSource["propose"];
  /** The person the run ran as (the credential's owner, or the uploader). */
  by: string;
  finished_at: string;
  /** "sync": after a sync run (the default). "request": a person asked to draft now (Draft now), see CF.requestDrafting. */
  trigger?: "sync" | "request";
  documents: { id: string; change: "added" | "updated" | "removed" | "requested"; hash: string | null }[];
}

/** What a product answers to a drafting request (trigger "request"): how many documents it will draft, and a message for the person. */
export interface DraftingAnswer {
  queued: number;
  /** Documents left out, e.g. because this version was already drafted from. */
  skipped?: number;
  message?: string;
}
