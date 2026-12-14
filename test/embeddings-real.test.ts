// The real local model (multilingual-e5-small, int8 ONNX), end to end: download on first use, the worker process, and
// hybrid search. Slow (downloads about 135 MB once) and needs the optional onnxruntime-node package, so it is skipped
// unless CF_TEST_REAL_EMBEDDINGS=1. CF_EMBEDDINGS_CACHE picks the model cache (default: a folder under the temp dir).
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CF } from "../src/cf.js";
import { addUser, createSharedSpace } from "../src/hosted/accounts.js";
import { LocalEmbedder } from "../src/embeddings/local.js";

const on = process.env.CF_TEST_REAL_EMBEDDINGS === "1";

describe.skipIf(!on)("local embedding model (slow, CF_TEST_REAL_EMBEDDINGS=1)", () => {
  it("finds memories by meaning (in the top two), in English and Swedish, and nothing for noise", { timeout: 300_000 }, async () => {
    const cf = new CF();
    addUser(cf, "sarah", "Sarah Chen");
    createSharedSpace(cf, { path: "acme", owner: "sarah" });
    const conn = { user: "sarah", granted: ["acme", "~"], default_write_space: "acme", elicitation: false, trusted_for_rules: true, client: "t" };
    const embedder = new LocalEmbedder({ cacheDir: process.env.CF_EMBEDDINGS_CACHE ?? join(tmpdir(), "ctxfed-models"), idleMinutes: 0 });
    const index = cf.enableEmbeddings(embedder, { background: false, queryTimeoutMs: 120_000 });
    const texts = ["Sarah prefers dark mode in every editor.", "The expense API is written in Go.", "Tom is Sarah's brother.",
      "Löner betalas ut den 25:e varje månad.", "Lunch on Fridays is at the Thai place.", "Kafka was replaced by NATS last year."];
    const r = await cf.callTool(conn, "remember", { memories: texts.map((text) => ({ kind: "fact", text })) });
    const ids = (r.structuredContent as { created: { id: string }[] }).created.map((c) => c.id);
    await index.drain();
    expect(index.pending()).toEqual({ records: 0, chunks: 0 });
    const top = async (query: string) => ((await cf.callTool(conn, "search", { query })).structuredContent as { results: { record: { id: string } }[] }).results.map((x) => x.record.id);
    expect((await top("what theme does she like in her code editor")).slice(0, 2)).toContain(ids[0]);
    expect((await top("who is her sibling")).slice(0, 2)).toContain(ids[2]);
    expect((await top("when are salaries paid")).slice(0, 2)).toContain(ids[3]);
    expect((await top("what does the team eat at the end of the week")).slice(0, 2)).toContain(ids[4]);
    expect(await top("quantum chromodynamics lattice")).toEqual([]);
    expect(embedder.status()).toMatchObject({ state: "ready" });
    expect((embedder.status().peak_rss_mb as number)).toBeLessThan(400);
    await embedder.close();
  });
});
