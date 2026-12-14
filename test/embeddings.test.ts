// Hybrid search (MCP Spec §6.2.1) with a fake embedder: fast and offline. The local ONNX provider's process handling is
// tested with a stand-in worker script; the real model only in the optional slow test (embeddings-real.test.ts).
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CF, extensionBlock } from "../src/cf.js";
import { addMember, addUser, createSharedSpace } from "../src/hosted/accounts.js";
import { exportBundle } from "../src/bundle.js";
import { cosine, packVector } from "../src/embeddings/index.js";
import { LocalEmbedder } from "../src/embeddings/local.js";
import { UnigramTokenizer } from "../src/embeddings/tokenizer.js";
import { embeddingsFromEnv } from "../src/embeddings/env.js";
import type { Connection } from "../src/types.js";
import { FAKE_INDEX, FakeEmbedder } from "./fake-embedder.js";

type Out = { results: { record: { id: string }; rendered: string; score: number }[]; hidden: { count: number }; truncated: boolean; warnings?: { code: string }[] };

function world(semantic = true) {
  const cf = new CF();
  addUser(cf, "sarah", "Sarah Chen"); addUser(cf, "rob", "Rob Diaz");
  createSharedSpace(cf, { path: "acme", owner: "sarah" });
  createSharedSpace(cf, { path: "acme/leadership", owner: "sarah", restricted: true });
  addMember(cf, "acme", "rob", "reader");
  const conn = (user: string, granted: string[], write = granted[0]): Connection =>
    ({ user, granted, default_write_space: write, elicitation: false, trusted_for_rules: true, client: "test" });
  const embedder = new FakeEmbedder();
  const index = semantic ? cf.enableEmbeddings(embedder, FAKE_INDEX) : undefined;
  const remember = async (user: string, space: string, memories: Record<string, unknown>[]) => {
    const r = await cf.callTool(conn(user, [space, "~"], space), "remember", { memories });
    return (r.structuredContent as { created: { id: string }[] }).created.map((c) => c.id);
  };
  const search = async (user: string, granted: string[], args: Record<string, unknown>) =>
    (await cf.callTool(conn(user, granted), "search", args)).structuredContent as Out;
  return { cf, conn, embedder, index, remember, search };
}
const ids = (o: Out) => o.results.map((r) => r.record.id);

describe("off by default", () => {
  it("advertises lexical search only, writes no vectors and ranks as before", async () => {
    expect(extensionBlock().search_modes).toEqual(["lexical"]);
    const off = world(false), on = world(true);
    for (const w of [off, on]) await w.remember("sarah", "acme", [{ kind: "fact", text: "Deploys go out on Tuesday mornings." }, { kind: "fact", text: "Lunch is at noon." }]);
    expect(off.cf.store.db.prepare("SELECT COUNT(*) AS n FROM emb_records").get()).toEqual({ n: 0 });
    const r = await off.search("sarah", ["acme"], { query: "how do we ship to production" });
    expect(r.results).toEqual([]);
    expect(r).not.toHaveProperty("warnings");
    expect(JSON.parse(off.cf.readResource(off.conn("sarah", ["acme"]), "cf://server").text)["dev.contextfederation/context"].search_modes).toEqual(["lexical"]);
    expect(JSON.parse(on.cf.readResource(on.conn("sarah", ["acme"]), "cf://server").text)["dev.contextfederation/context"].search_modes).toEqual(["lexical", "semantic"]);
    const lexical = await off.search("sarah", ["acme"], { query: "lunch" });
    expect(lexical.results).toHaveLength(1);
  });

  it("stays off without CF_EMBEDDINGS, and with an unknown value", async () => {
    const cf = new CF();
    const logs: string[] = [];
    expect(await embeddingsFromEnv(cf, { db: ":memory:", env: {}, log: (s) => logs.push(s) })).toBeUndefined();
    expect(await embeddingsFromEnv(cf, { db: ":memory:", env: { CF_EMBEDDINGS: "cloud" }, log: (s) => logs.push(s) })).toBeUndefined();
    expect(cf.semantic).toBeUndefined();
    expect(logs.join(" ")).toContain("stays lexical");
  });
});

describe("hybrid search (§6.2.1)", () => {
  it("finds a memory by meaning, in the background, after it is embedded", async () => {
    const w = world();
    const [deploys] = await w.remember("sarah", "acme", [{ kind: "fact", text: "Deploys go out on Tuesday mornings." }, { kind: "fact", text: "Lunch is at noon." }]);
    // Not embedded yet: found lexically only (item 8), and the write didn't wait.
    expect(ids(await w.search("sarah", ["acme"], { query: "how do we ship to production" }))).toEqual([]);
    await w.index!.drain();
    const r = await w.search("sarah", ["acme"], { query: "how do we ship to production" });
    expect(ids(r)).toEqual([deploys]);
    expect(w.embedder.calls.some((c) => c.kind === "passage" && c.priority === "background")).toBe(true);
    expect(w.embedder.calls.some((c) => c.kind === "query" && c.priority === "query")).toBe(true);
  });

  it("returns nothing when nothing matches by words or above the floor (item 4)", async () => {
    const w = world();
    await w.remember("sarah", "acme", [{ kind: "fact", text: "Deploys go out on Tuesday mornings." }]);
    await w.index!.drain();
    expect((await w.search("sarah", ["acme"], { query: "zeppelin hovercraft" })).results).toEqual([]);
  });

  it("keeps exact identifier matches first (item 3)", async () => {
    const w = world();
    const r = await w.cf.callTool(w.conn("sarah", ["acme"]), "remember", {
      entities: [{ handle: "r", type: "repo", label: "acme/deploy-tool", slug: "deploy-tool" }],
      memories: [{ kind: "fact", text: "Releases ship to production after review." }, { kind: "fact", text: "The deploy-tool repo has a README.", about: ["$r"] }],
    });
    const created = (r.structuredContent as { created: { id: string; handle?: string }[] }).created;
    await w.index!.drain();
    const out = await w.search("sarah", ["acme"], { query: "deploy-tool" });
    expect(out.results[0].record.id).toBe(created.find((c) => c.handle === "r")!.id);
  });

  it("ranks only readable candidates: no result, score or count depends on unreadable records (items 1 and 2)", async () => {
    const w = world();
    await w.remember("sarah", "acme/leadership", [{ kind: "status", text: "Series B funding round closes in March." }]);
    await w.remember("sarah", "acme", [{ kind: "fact", text: "Lunch is at noon." }]);
    await w.index!.drain();
    const a = await w.search("rob", ["acme", "~"], { query: "when does the funding round close" });
    const b = await w.search("rob", ["acme", "~"], { query: "zeppelin hovercraft" });
    expect(JSON.stringify(a)).not.toContain("Series B");
    expect(a.results).toEqual([]);
    expect(a.hidden).toEqual(b.hidden);
    // Sarah reads it, but through a connection not granted that space: hidden, not searched, same count either way.
    const s1 = await w.search("sarah", ["acme"], { query: "funding round" });
    const s2 = await w.search("sarah", ["acme"], { query: "lunch" });
    expect(JSON.stringify(s1)).not.toContain("Series B");
    expect(s1.hidden).toEqual(s2.hidden);
    expect(s1.hidden.count).toBe(1);
    // Granted: found by meaning.
    const s3 = await w.search("sarah", ["acme", "acme/leadership"], { query: "when do investors pay" });
    expect(JSON.stringify(s3)).toContain("Series B");
  });

  it("applies the filters to semantic candidates (item 5)", async () => {
    const w = world();
    await w.remember("sarah", "acme", [{ kind: "decision", text: "We deploy with blue-green switches." }]);
    await w.index!.drain();
    expect((await w.search("sarah", ["acme"], { query: "ship to production", kinds: ["fact"] })).results).toEqual([]);
    expect((await w.search("sarah", ["acme"], { query: "ship to production", entity_types: ["person"] })).results).toEqual([]);
    expect((await w.search("sarah", ["acme"], { query: "ship to production", kinds: ["decision"] })).results).toHaveLength(1);
  });

  it("re-embeds changed text, deletes vectors with their record, and never exports them (item 6)", async () => {
    const w = world();
    const [id] = await w.remember("sarah", "acme", [{ kind: "fact", key: "cadence", text: "Lunch is at noon." }]);
    await w.index!.drain();
    const row = () => w.cf.store.db.prepare("SELECT hash, updated FROM emb_records WHERE id = ?").get(id) as { hash: string; updated: string } | undefined;
    const before = row()!;
    const rec = w.cf.store.get(id)!;
    w.cf.store.put("memory", { ...rec, text: "Deploys go out on Tuesday mornings.", updated_at: "2030-01-01T00:00:00.000Z" } as never);
    // Stale vectors aren't used: the record changed after its vector was made.
    expect((await w.search("sarah", ["acme"], { query: "ship to production" })).results).toEqual([]);
    expect(w.index!.pending().records).toBe(1);
    await w.index!.drain();
    expect(row()!.hash).not.toBe(before.hash);
    expect(ids(await w.search("sarah", ["acme"], { query: "ship to production" }))).toEqual([id]);
    expect(JSON.stringify(exportBundle(w.cf, "sarah"))).not.toMatch(/emb_|vec/);
    await w.cf.callTool(w.conn("sarah", ["acme"]), "forget", { ref: id, mode: "delete" });
    expect(row()).toBeUndefined();
  });

  it("pauses semantic ranking while a model change re-embeds everything (item 6)", async () => {
    const w = world();
    await w.remember("sarah", "acme", [{ kind: "fact", text: "Deploys go out on Tuesday mornings." }, { kind: "fact", text: "Lunch is at noon." }]);
    await w.index!.drain();
    w.embedder.model = "fake-concepts-v2";
    const r = await w.search("sarah", ["acme"], { query: "ship to production" });
    expect(r.results).toEqual([]);
    expect(r.warnings?.[0].code).toBe("semantic_unavailable");
    await w.index!.drain();
    expect(w.cf.store.db.prepare("SELECT COUNT(*) AS n FROM emb_records WHERE model != ?").get("fake-concepts-v2")).toEqual({ n: 0 });
    expect((await w.search("sarah", ["acme"], { query: "ship to production" })).results).toHaveLength(1);
  });

  it("answers lexically with a warning when the embedder is down, never failing (item 7)", async () => {
    const w = world();
    await w.remember("sarah", "acme", [{ kind: "fact", text: "Lunch is at noon." }]);
    await w.index!.drain();
    w.embedder.down = true;
    const res = await w.cf.callTool(w.conn("sarah", ["acme"]), "search", { query: "lunch" });
    expect(res.isError).toBeUndefined();
    const out = res.structuredContent as Out;
    expect(out.results).toHaveLength(1);
    expect(out.warnings).toEqual([{ code: "semantic_unavailable", message: expect.stringContaining("words only") }]);
    expect((res.content[0] as { text: string }).text).toContain("words only");
  });

  it("selects records for remember.bulk by words only (§5.4.4.1)", async () => {
    const w = world();
    await w.remember("sarah", "acme", [{ kind: "fact", text: "Deploys go out on Tuesday mornings." }]);
    await w.index!.drain();
    const bulk = async (query: string) => ((await w.cf.callTool(w.conn("sarah", ["acme", "~"]), "remember", { bulk: [{ select: { query }, add_about: ["me"] }], dry_run: true }))
      .structuredContent as { bulk: { matched: number }[] }).bulk[0]?.matched ?? 0;
    expect(await bulk("ship to production")).toBe(0);
    expect(await bulk("deploys")).toBe(1);
  });

  it("ranks knowledge chunks by meaning within readable spaces, and falls back when down", async () => {
    const w = world();
    const space = (path: string) => w.cf.ctx(w.conn("sarah", [path])).access.byPath(path)!.id;
    const ingest = (path: string, items: { item_id: string; text: string }[]) =>
      w.cf.knowledge.sync(w.cf.knowledge.uploadSource(space(path), "sarah").id, items, { by: "sarah" });
    await ingest("acme", [{ item_id: "runbook.md", text: "# Runbook\n\nReleases go out every Tuesday after the review.\n" }, { item_id: "lunch.md", text: "# Lunch\n\nSoup on Fridays.\n" }]);
    await ingest("acme/leadership", [{ item_id: "secret.md", text: "# Board\n\nWe deploy the new pricing in May.\n" }]);
    await w.index!.drain();
    expect(w.index!.pending()).toEqual({ records: expect.any(Number), chunks: 0 });
    const k = await w.cf.callTool(w.conn("rob", ["acme"]), "search_knowledge", { query: "how do we ship to production" });
    const text = JSON.stringify(k.structuredContent);
    expect(text).toContain("Releases go out");
    expect(text).not.toContain("pricing");
    expect(text).not.toContain("Soup");
    w.embedder.down = true;
    const down = await w.cf.callTool(w.conn("rob", ["acme"]), "search_knowledge", { query: "soup" });
    expect(down.isError).toBeUndefined();
    expect(down.structuredContent).toMatchObject({ warnings: [{ code: "semantic_unavailable" }] });
    expect(JSON.stringify(down.structuredContent)).toContain("Soup");
    // Deleting the document deletes its chunks' vectors.
    const doc = w.cf.knowledge.documents([space("acme")]).find((d) => d.source.item_id === "runbook.md")!;
    w.cf.knowledge.deleteDocument(doc.id, "sarah");
    expect((w.cf.store.db.prepare("SELECT COUNT(*) AS n FROM emb_chunks e LEFT JOIN kn_chunks c ON c.id = e.id WHERE c.id IS NULL").get() as { n: number }).n).toBe(0);
  });
});

describe("vectors", () => {
  it("stores int8 vectors whose cosine similarity matches float32", () => {
    const a = new Float32Array([0.6, 0.8, 0]), b = new Float32Array([0.8, 0.6, 0]);
    expect(cosine(a, packVector(b))).toBeCloseTo(0.96, 2);
    expect(cosine(a, packVector(a))).toBeCloseTo(1, 3);
    expect(cosine(new Float32Array(2), packVector(a))).toBe(-1);   // another model's dimensions are never compared
  });
});

describe("unigram tokenizer", () => {
  it("picks the most probable split, marks word starts and fuses unknown characters", () => {
    const pieces = ["<s>", "<pad>", "</s>", "<unk>", "▁", "▁de", "ploy", "▁deploy", "s", "▁t", "u", "e", "▁tue", "d", "a", "y"];
    const scores = new Float32Array(pieces.map((p) => (p.length > 3 ? -2 : -5)));
    const t = new UnigramTokenizer(pieces, scores, { bos: 0, eos: 2, unk: 3, reserved: 4 });
    const id = (p: string) => pieces.indexOf(p);
    expect(t.encode("deploys")).toEqual([0, id("▁deploy"), id("s"), 2]);
    expect(t.encode("  Tue day")).toEqual([0, id("▁"), 3, id("u"), id("e"), id("▁"), id("d"), id("a"), id("y"), 2]);
    expect(t.encode("xqz")).toEqual([0, id("▁"), 3, 2]);
    expect(t.encode("deploys deploys deploys", 4)).toHaveLength(4);
  });
});

describe("local provider process handling (stand-in worker)", () => {
  const dir = mkdtempSync(join(tmpdir(), "cf-emb-"));
  const worker = join(dir, "worker.mjs");
  // Answers after a short delay; reports a resident size given by the first text when it starts with "rss:".
  writeFileSync(worker, `
    process.on("message", (m) => {
      if (m.t !== "embed") return;
      const rss = m.texts[0].startsWith("rss:") ? Number(m.texts[0].slice(4)) : 100;
      setTimeout(() => process.send({ t: "result", id: m.id, vectors: m.texts.map(() => new Float32Array([1, 0])), rss }), 30);
    });
    process.on("disconnect", () => process.exit(0));
    process.send({ t: "ready", rss: 90 });
  `);
  const make = (o: Partial<ConstructorParameters<typeof LocalEmbedder>[0]> = {}) =>
    new LocalEmbedder({ cacheDir: dir, workerPath: worker, memAvailableMb: () => 2000, idleMinutes: 0, log: () => {}, ...o });

  it("starts lazily, answers, and puts queries ahead of background work", async () => {
    const e = make();
    expect(e.status().state).toBe("off");
    const order: string[] = [];
    const bg = [1, 2, 3].map((i) => e.embed([`bg${i}`], "passage", { priority: "background" }).then(() => order.push(`bg${i}`)));
    const q = e.embed(["q"], "query").then(() => order.push("q"));
    await Promise.all([...bg, q]);
    expect(order.indexOf("q")).toBeLessThanOrEqual(1);
    expect(e.status().state).toBe("ready");
    await e.close();
  });

  it("stops the worker above its memory cap and stays off for a while", async () => {
    const e = make({ maxMb: 200 });
    await e.embed(["rss:150"], "passage");
    await expect(e.embed(["rss:300"], "passage")).rejects.toThrow(/over the 200 MB cap/);
    expect(e.status()).toMatchObject({ state: "cooldown", reason: expect.stringContaining("over the 200 MB cap") });
    await expect(e.embed(["x"], "query")).rejects.toThrow(/off for now/);
    expect(e.backgroundAllowed()).toBe(false);
    await e.close();
  });

  it("doesn't start, and pauses background work, when little memory is available", async () => {
    let avail = 200;
    const e = make({ minFreeMb: 150, memAvailableMb: () => avail });
    expect(e.backgroundAllowed()).toBe(false);
    await expect(e.embed(["x"], "passage", { priority: "background" })).rejects.toThrow(/paused/);
    await expect(e.embed(["x"], "query")).rejects.toThrow(/not started/);
    avail = 1000;
    await expect(e.embed(["x"], "query")).resolves.toHaveLength(1);
    await e.close();
  });

  it("gives up on a query after its timeout", async () => {
    const e = make();
    await expect(e.embed(["x"], "query", { timeoutMs: 5 })).rejects.toThrow(/timed out|not ready/);
    await e.close();
  });
});
