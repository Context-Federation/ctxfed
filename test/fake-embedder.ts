// A fast, offline stand-in for an embedding model, for tests: words are folded to a few hand-made concepts
// ("ship", "deploy" and "production" mean the same thing), then hashed into a unit vector. Cosine similarity is then
// the share of concepts two texts have in common.
import type { Embedder } from "../src/embeddings/types.js";
import { EmbedderUnavailable } from "../src/embeddings/types.js";

const CONCEPTS: Record<string, string> = {
  ship: "deploy", ships: "deploy", shipping: "deploy", deploy: "deploy", deploys: "deploy", deployed: "deploy", deployment: "deploy",
  release: "deploy", releases: "deploy", production: "deploy", prod: "deploy",
  cat: "feline", cats: "feline", feline: "feline", felines: "feline", kitten: "feline",
  funding: "funding", round: "funding", raise: "funding", series: "funding", investors: "funding",
};
const STOP = new Set(["how", "do", "we", "to", "the", "a", "an", "of", "on", "in", "is", "are", "when", "does", "what", "and", "or", "for", "about", "fact", "status", "query", "passage"]);
const DIMS = 256;

export function concepts(text: string): string[] {
  return [...new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w && !STOP.has(w)).map((w) => CONCEPTS[w] ?? w.replace(/s$/, "")))];
}

function vector(text: string): Float32Array {
  const v = new Float32Array(DIMS);
  for (const c of concepts(text)) {
    let h = 2166136261;
    for (const ch of c) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
    v[(h >>> 0) % DIMS] += 1;
  }
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / n);
}

export class FakeEmbedder implements Embedder {
  model = "fake-concepts-256";
  calls: { texts: string[]; kind: string; priority?: string }[] = [];
  /** Make it fail, as an unavailable service would. */
  down = false;
  async embed(texts: string[], kind: "query" | "passage", opts: { priority?: "query" | "background" } = {}) {
    if (this.down) throw new EmbedderUnavailable("down for the test");
    this.calls.push({ texts, kind, priority: opts.priority });
    return texts.map(vector);
  }
}

/** Index options that suit the fake: an absolute floor, no anchor sentences. */
export const FAKE_INDEX = { floor: 0.25, anchorMargin: null, background: false } as const;
