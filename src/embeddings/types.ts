// Embedding providers for hybrid search (MCP Spec §6.2.1). Optional: a server without one is lexical only and behaves
// exactly as before. The model and its dimensions are implementation-defined.

/** Turns text into unit-length vectors. Queries and passages may be embedded differently (some models want a prefix). */
export interface Embedder {
  /** Names the model and its settings. Vectors made under different ids are never compared (§6.2.1, item 6). */
  readonly model: string;
  /**
   * Embeds texts, in order. `priority: "query"` jumps ahead of background work. Rejects with EmbedderUnavailable when
   * the provider can't answer now (not started, over its memory cap, too little free memory); search then answers
   * lexically.
   */
  embed(texts: string[], kind: "query" | "passage", opts?: { priority?: "query" | "background"; timeoutMs?: number }): Promise<Float32Array[]>;
  /** Whether background embedding may run now (memory and disk guards). */
  backgroundAllowed?(): boolean;
  /** A line for logs and the admin page. */
  status?(): Record<string, unknown>;
  close?(): Promise<void>;
}

export class EmbedderUnavailable extends Error {
  constructor(message: string) { super(message); this.name = "EmbedderUnavailable"; }
}
