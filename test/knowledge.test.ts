// The knowledge library (knowledge-library.md): normalisation, redaction, chunking, sync, access, search, citations,
// storage hook, the web API and the CLI import.
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CF, type KnowledgeOp } from "../src/cf.js";
import { addMember, addUser, createSharedSpace, setPassword } from "../src/hosted/accounts.js";
import { createHostedApp } from "../src/hosted/server.js";
import { chunkHash, chunkText } from "../src/knowledge/chunk.js";
import { importPath } from "../src/knowledge/cli.js";
import { normalise, readText, redact } from "../src/knowledge/normalise.js";
import { CFError, type Connection } from "../src/types.js";

vi.setConfig({ testTimeout: 30_000 });   // uploads of PDF, HTML and ZIP files start a process

const RUNBOOK = "# Deployment runbook\n\n## Releases\n\nDeploys go out on Tuesday mornings once the release checklist is green.\n\n## Rollback\n\nTo roll back, redeploy the previous image tag from the registry and tell the on-call channel.\n";

function world(hooks: ConstructorParameters<typeof CF>[1] = {}) {
  const cf = new CF(undefined, hooks);
  addUser(cf, "sarah", "Sarah Chen"); addUser(cf, "rob", "Rob Diaz"); addUser(cf, "mia", "Mia Park");
  createSharedSpace(cf, { path: "acme", owner: "sarah" });
  createSharedSpace(cf, { path: "acme/leadership", owner: "sarah", restricted: true });
  addMember(cf, "acme", "rob", "reader");
  const conn = (user: string, granted: string[]): Connection => ({ user, granted, default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "test" });
  const space = (user: string, path: string) => cf.ctx(conn(user, [path])).access.byPath(path)!.id;
  const ingest = (user: string, path: string, items: { item_id: string; text?: string; version?: string; deleted?: boolean; title?: string }[], full = false) =>
    cf.knowledge.sync(cf.knowledge.uploadSource(space(user, path), user).id, items, { by: user, fullListing: full });
  return { cf, conn, space, ingest };
}

describe("normalisation, redaction and chunking (§4)", () => {
  it("normalises line ends, NFC and control characters, and removes and counts invisible characters", () => {
    const n = normalise("Café\r\nzero​width‮flip\u0007 tag\u{E0041}\rend");
    expect(n.text).toBe("Café\nzerowidthflip tag\nend");
    expect(n.invisible_removed).toBe(3);
  });

  it("replaces secrets with [REDACTED:kind:hash8] and reports their kinds", () => {
    const r = redact("key AKIAIOSFODNN7EXAMPLE and ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(r.redactions).toBe(2);
    expect(r.kinds).toEqual(["aws_access_key", "github_token"]);
    expect(r.text).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(r.text).toMatch(/\[REDACTED:aws_access_key:[0-9a-f]{8}\]/);
  });

  it("chunks contiguously and completely, at headings, within the limit, the same way twice (KP1)", () => {
    const long = `# Guide\n\n${Array.from({ length: 300 }, (_, i) => `Step ${i} is described in this sentence.`).join(" ")}\n\n\`\`\`\ncode block\n\`\`\`\n\n## Next\n\n- one\n- two\n`;
    for (const text of [RUNBOOK, long, "", "no headings at all", "\n\n# A\n## B\n\nx"]) {
      const a = chunkText(text, 100), b = chunkText(text, 100);
      expect(a.map((c) => c.text).join("")).toBe(text);
      expect(a).toEqual(b);
      for (const c of a) expect(c.tokens).toBeLessThanOrEqual(100);
      a.forEach((c, i) => { expect(c.anchor).toBe(`c${i + 1}`); if (i) expect(c.start).toBe(a[i - 1].end); });
    }
    const r = chunkText(RUNBOOK);
    expect(r.map((c) => c.heading_path)).toEqual([["Deployment runbook", "Releases"], ["Deployment runbook", "Rollback"]]);
    expect(r[1].hash).toBe(chunkHash("## Rollback   \n\nTo roll back, redeploy the previous image tag from the registry and tell the on-call channel."));
    // Long sections split at sentence ends, never inside a word.
    const parts = chunkText(long, 100);
    expect(parts.length).toBeGreaterThan(5);
    for (const c of parts.slice(0, -2)) expect(c.text).toMatch(/[.\s]$/);
  });

  it("reads a stream with a byte limit, hashing every byte and keeping a bounded amount of text", async () => {
    async function* gen(n: number) { for (let i = 0; i < n; i++) yield new TextEncoder().encode(`line ${i} of the file\r\n`); }
    const r = await readText(gen(1000), { maxBytes: 1_000_000, keepChars: 500 });
    expect(r.cut).toBe(true);
    expect(r.text.length).toBe(500);
    expect(r.text).not.toContain("\r");
    expect(r.bytes).toBeGreaterThan(18_000);
    expect(r.sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    await expect(readText(gen(1000), { maxBytes: 1000, keepChars: 500 })).rejects.toThrow(/larger than/);
    await expect(readText([new Uint8Array([0x25, 0x50, 0, 1])], { maxBytes: 1000, keepChars: 500 })).rejects.toThrow(/binary/);
  });
});

describe("sync, access and search (§7, §8, §10)", () => {
  it("adds, keeps unchanged, updates in place, and removes on deletion or a full listing", async () => {
    const { cf, ingest } = world();
    const r1 = await ingest("sarah", "acme", [{ item_id: "a.md", text: RUNBOOK, version: "1" }, { item_id: "b.md", text: "# B\n\nBee.\n", version: "1" }]);
    expect(r1.counts).toMatchObject({ added: 2 });
    const id = r1.documents[0].id!;
    expect((await ingest("sarah", "acme", [{ item_id: "a.md", text: RUNBOOK, version: "1" }])).counts.unchanged).toBe(1);
    const r3 = await ingest("sarah", "acme", [{ item_id: "a.md", text: RUNBOOK.replace("Tuesday", "Friday"), version: "2" }]);
    expect(r3.documents[0]).toMatchObject({ id, change: "updated" });
    expect(cf.knowledge.chunks(id)[0].text).toContain("Friday");
    const r4 = await ingest("sarah", "acme", [{ item_id: "a.md", text: RUNBOOK, version: "2" }], true);
    expect(r4.counts).toMatchObject({ unchanged: 1, removed: 1 });
    expect((await ingest("sarah", "acme", [{ item_id: "a.md", deleted: true }])).counts.removed).toBe(1);
    expect(cf.knowledge.usage([cf.knowledge.uploadSource(cf.ctx({ user: "sarah", granted: ["acme"], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "t" }).access.byPath("acme")!.id, "sarah").space]).documents).toBe(0);
    expect(cf.store.db.prepare("SELECT COUNT(*) AS n FROM kn_chunks").get()).toEqual({ n: 0 });
    // Run reports are kept with the source.
    expect(cf.knowledge.runs(r1.source)).toHaveLength(5);
  });

  it("filters by access before ranking: scores and counts don't depend on unreadable documents", async () => {
    const { cf, conn, ingest } = world();
    await ingest("sarah", "acme", [{ item_id: "deploy.md", text: RUNBOOK }]);
    const before = await cf.callTool(conn("rob", ["acme"]), "search_knowledge", { query: "previous image tag" });
    // Many documents with the same words in a space Rob can't read.
    await ingest("sarah", "acme/leadership", Array.from({ length: 20 }, (_, i) => ({ item_id: `l${i}.md`, text: `# Secret ${i}\n\nThe previous image tag plan ${i}.\n` })));
    const after = await cf.callTool(conn("rob", ["acme"]), "search_knowledge", { query: "previous image tag" });
    expect(after.structuredContent).toEqual(before.structuredContent);
    expect(JSON.stringify(after)).not.toContain("Secret");
    // Sarah through a connection granted only ~: hidden counts readable-but-ungranted documents, whatever the query.
    const a = await cf.callTool(conn("sarah", ["~"]), "search_knowledge", { query: "previous image tag" });
    const b = await cf.callTool(conn("sarah", ["~"]), "search_knowledge", { query: "nothing matches this" });
    expect((a.structuredContent as { hidden: unknown }).hidden).toEqual({ count: 21 });
    expect((b.structuredContent as { hidden: unknown }).hidden).toEqual({ count: 21 });
    // Unreadable is not found, never forbidden.
    const doc = cf.knowledge.documents([cf.ctx(conn("sarah", ["acme/leadership"])).access.byPath("acme/leadership")!.id])[0];
    const g = await cf.callTool(conn("rob", ["acme"]), "get_document", { id: doc.id });
    expect((g.structuredContent as { error: { code: string } }).error.code).toBe("not_found");
  });

  it("ranks exact identifiers first, caps passages per document, lists documents without a query", async () => {
    const { cf, conn, ingest } = world();
    await ingest("sarah", "acme", [
      { item_id: "eng.md", title: "Tickets", text: "# Tickets\n\nENG-142 is the ticket for the login bug.\n\n# Other\n\nA ticket about tickets and more tickets.\n" },
      { item_id: "many.md", text: Array.from({ length: 6 }, (_, i) => `# Part ${i}\n\nticket notes ${i}\n`).join("\n") },
    ]);
    const s = await cf.callTool(conn("sarah", ["acme"]), "search_knowledge", { query: "ENG-142 ticket" });
    const sc = s.structuredContent as { results: { document: { id: string }; chunk: { text: string } }[] };
    expect(sc.results[0].chunk.text).toContain("ENG-142");
    const perDoc = new Map<string, number>();
    for (const r of sc.results) perDoc.set(r.document.id, (perDoc.get(r.document.id) ?? 0) + 1);
    expect(Math.max(...perDoc.values())).toBeLessThanOrEqual(3);
    const list = await cf.callTool(conn("sarah", ["acme"]), "search_knowledge", {});
    expect((list.structuredContent as { documents: unknown[] }).documents).toHaveLength(2);
    const narrow = await cf.callTool(conn("sarah", ["acme"]), "search_knowledge", { query: "ticket", limit: 1 });
    expect(narrow.structuredContent).toMatchObject({ truncated: true });
    expect((await cf.callTool(conn("sarah", ["acme"]), "search_knowledge", { query: "x", limit: 99 })).isError).toBe(true);
  });

  it("reads chunk ranges with an outline and where to continue, and resolves citations after a change (§5.2, §8.2)", async () => {
    const { cf, conn, ingest } = world();
    const text = Array.from({ length: 12 }, (_, i) => `# Section ${i + 1}\n\n${"Words in this section. ".repeat(40)}\n`).join("\n");
    const r = await ingest("sarah", "acme", [{ item_id: "big.md", text, version: "1" }]);
    const id = r.documents[0].id!;
    const c = conn("sarah", ["acme"]);
    const part = (await cf.callTool(c, "get_document", { id, max_tokens: 1000 })).structuredContent as { chunks: { anchor: string }[]; outline?: unknown[]; next_chunk: string; total_chunks: number };
    expect(part.total_chunks).toBe(12);
    expect(part.chunks.length).toBeLessThan(12);
    expect(part.outline?.length).toBeGreaterThan(0);
    expect(part.next_chunk).toBe(`c${part.chunks.length + 1}`);
    const range = (await cf.callTool(c, "get_document", { id, chunks: "c3-c4,c9" })).structuredContent as { chunks: { anchor: string }[] };
    expect(range.chunks.map((x) => x.anchor)).toEqual(["c3", "c4", "c9"]);
    const c5 = cf.knowledge.chunks(id)[4];
    // A new version with a section added at the top: the cited passage moved.
    await ingest("sarah", "acme", [{ item_id: "big.md", text: `# Intro\n\nNew.\n\n${text}`, version: "2" }]);
    const moved = (await cf.callTool(c, "get_document", { id: `${id}#c5`, hash: c5.hash, around: 0 })).structuredContent as { citation_status: string; chunks: { anchor: string }[] };
    expect(moved).toMatchObject({ citation_status: "moved", chunks: [{ anchor: "c6" }] });
    const changed = (await cf.callTool(c, "get_document", { id: `${id}#c5`, hash: "sha256:0000000000000000", around: 0 })).structuredContent as { citation_status: string };
    expect(changed.citation_status).toBe("changed");
    expect((await cf.callTool(c, "get_document", { id, chunks: "c9-c2" })).isError).toBe(true);
  });

  it("checks and completes document citations in remember, and keeps such memories proposed (§9.2)", async () => {
    const { cf, conn, ingest } = world();
    const r = await ingest("sarah", "acme/leadership", [{ item_id: "plan.md", text: RUNBOOK }]);
    const doc = r.documents[0].id!;
    const ok = await cf.callTool(conn("sarah", ["~", "acme"]), "remember", { memories: [{ kind: "fact", text: "Deploys are on Tuesdays.", space: "~",
      source: { kind: "document", id: doc, chunk: "c1" } }] });
    // acme/leadership is restricted and not granted to this connection: as if it didn't exist.
    expect((ok.structuredContent as { skipped: { code: string }[] }).skipped[0].code).toBe("not_found");
    const good = await cf.callTool(conn("sarah", ["~", "acme", "acme/leadership"]), "remember", { memories: [{ kind: "fact", text: "Deploys are on Tuesdays.", space: "~",
      source: { kind: "document", id: `${doc}#c1` } }] });
    const created = (good.structuredContent as { created: { id: string; state: string }[] }).created[0];
    expect(created.state).toBe("proposed");
    const m = cf.store.get(created.id) as unknown as { provenance: { sources: { hash: string; version: string; chunk: string }[] } };
    expect(m.provenance.sources[0]).toMatchObject({ chunk: "c1", hash: cf.knowledge.chunks(doc)[0].hash, version: expect.any(String) });
  });

  it("offers every write to the storage hook, which can refuse it (§12)", async () => {
    const ops: KnowledgeOp[] = [];
    let used = 0;
    const { cf, conn, ingest } = world({ beforeKnowledge: (op) => {
      ops.push(op);
      if (op.action === "read" && op.user === "rob") throw new CFError("unsupported", "The knowledge library is part of another plan.");
      if (op.action !== "read") { if (used + op.delta_bytes > 600) throw new CFError("limit_exceeded", "Knowledge storage is full."); used += op.delta_bytes; }
    } });
    const r = await ingest("sarah", "acme", [{ item_id: "a.md", text: RUNBOOK }, { item_id: "b.md", text: RUNBOOK.repeat(3) }]);
    expect(r.counts).toMatchObject({ added: 1, skipped: 1 });
    expect(r.documents[1]).toMatchObject({ change: "skipped", code: "limit_exceeded" });
    expect(r.outcome).toBe("partial");
    expect(ops[0]).toMatchObject({ action: "add", user: "sarah", delta_bytes: expect.any(Number) });
    cf.knowledge.deleteDocument(r.documents[0].id!, "sarah");
    expect(ops.at(-1)).toMatchObject({ action: "delete", delta_bytes: -(ops[0] as { delta_bytes: number }).delta_bytes });
    const denied = await cf.callTool(conn("rob", ["acme"]), "search_knowledge", { query: "x" });
    expect(denied.structuredContent).toMatchObject({ error: { code: "unsupported", message: expect.stringContaining("plan") } });
  });

  it("fuses a semantic ranker over readable chunks only", async () => {
    const { cf, conn, ingest } = world();
    await ingest("sarah", "acme", [{ item_id: "a.md", text: "# Cats\n\nFelines sleep a lot.\n" }, { item_id: "b.md", text: "# Dogs\n\nDogs bark at cats.\n" }]);
    await ingest("sarah", "acme/leadership", [{ item_id: "c.md", text: "# Hidden\n\nCats rule the board.\n" }]);
    const rows = cf.store.db.prepare("SELECT id, text FROM kn_chunks").all() as { id: number; text: string }[];
    cf.knowledge.semantic = { name: "fake", rank: async () => rows.map((r) => ({ chunk: r.id, score: r.text.includes("Felines") || r.text.includes("Hidden") ? 0.9 : 0.1 })) };
    const s = await cf.callTool(conn("rob", ["acme"]), "search_knowledge", { query: "cats" });
    const texts = (s.structuredContent as { results: { chunk: { text: string } }[] }).results.map((x) => x.chunk.text);
    expect(texts.join(" ")).not.toContain("Hidden");
    expect(texts[0]).toContain("Felines");
  });

  it("deletes documents with their space", async () => {
    const { cf, ingest } = world();
    await ingest("sarah", "acme/leadership", [{ item_id: "a.md", text: RUNBOOK }]);
    const { deleteSharedSpace } = await import("../src/hosted/accounts.js");
    deleteSharedSpace(cf, "sarah", "acme/leadership");
    expect(cf.store.db.prepare("SELECT COUNT(*) AS n FROM kn_documents").get()).toEqual({ n: 0 });
    expect(cf.store.db.prepare("SELECT COUNT(*) AS n FROM kn_fts WHERE kn_fts MATCH 'redeploy'").get()).toEqual({ n: 0 });
  });

  it("adds passages to a dossier", async () => {
    const { cf, conn, ingest } = world();
    const c = conn("sarah", ["~", "acme"]);
    await cf.callTool(c, "remember", { entities: [{ type: "system", label: "Image registry", space: "acme" }] });
    const r = await ingest("sarah", "acme", [{ item_id: "deploy.md", text: RUNBOOK }]);
    cf.knowledge.putSource({ ...cf.knowledge.source(r.source)! });
    const d = await cf.callTool(c, "get_dossier", { topic: "Image registry" });
    const sc = d.structuredContent as { sections: { name: string; items: { id: string }[] }[]; citations: { ref: string }[] };
    expect(sc.sections.find((s) => s.name === "knowledge")?.items[0].id).toMatch(/^doc_.*#c2$/);
    expect(sc.citations.map((x) => x.ref)).toContain(sc.sections.find((s) => s.name === "knowledge")!.items[0].id);
    const off = await cf.callTool(c, "get_dossier", { topic: "Image registry", include_knowledge: false });
    expect((off.structuredContent as { sections: { name: string }[] }).sections.map((s) => s.name)).not.toContain("knowledge");
    // Where the hook refuses reading the library, the dossier leaves knowledge out and keeps the rest.
    (cf.hooks as { beforeKnowledge?: (op: KnowledgeOp) => void }).beforeKnowledge = (op) => { if (op.action === "read") throw new CFError("unsupported", "Not on this plan."); };
    const gated = await cf.callTool(c, "get_dossier", { topic: "Image registry" });
    expect(gated.isError).toBeFalsy();
    expect((gated.structuredContent as { sections: { name: string }[] }).sections.map((s) => s.name)).not.toContain("knowledge");
  });
});

describe("imports (§6.1)", () => {
  it("imports a folder from the CLI, storing only changed files, and mirrors deletions", async () => {
    const { cf } = world();
    const dir = mkdtempSync(join(tmpdir(), "cf-kn-"));
    mkdirSync(join(dir, "runbooks")); mkdirSync(join(dir, "node_modules"));
    writeFileSync(join(dir, "README.md"), "# Readme\n\nHello.\n");
    writeFileSync(join(dir, "runbooks", "deploy.md"), RUNBOOK);
    writeFileSync(join(dir, "notes.txt"), "Plain notes.\n");
    writeFileSync(join(dir, "image.png"), "not text");
    writeFileSync(join(dir, "node_modules", "x.md"), "# dependency\n");
    const r1 = await importPath(cf, "sarah", dir, "acme");
    expect(r1.counts).toMatchObject({ added: 3, failed: 0 });
    expect(r1.documents.map((d) => d.item_id).sort()).toEqual(["README.md", "notes.txt", "runbooks/deploy.md"]);
    writeFileSync(join(dir, "README.md"), "# Readme\n\nHello again.\n");
    const r2 = await importPath(cf, "sarah", dir, "acme");
    expect(r2.counts).toMatchObject({ updated: 1, unchanged: 2 });
    const { rmSync } = await import("node:fs");
    rmSync(join(dir, "notes.txt"));
    expect((await importPath(cf, "sarah", dir, "acme", { mirror: true })).counts).toMatchObject({ removed: 1, unchanged: 2 });
    await expect(importPath(cf, "rob", dir, "acme")).rejects.toThrow(/editors and owners/);
  });

  it("uploads, lists, reads and deletes through the web API", async () => {
    const { cf } = world();
    setPassword(cf, "sarah", "correct horse battery staple"); setPassword(cf, "rob", "correct horse battery staple");
    const server = createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    server.on("request", createHostedApp(cf, { baseUrl: new URL(base) }).app);
    const login = async (user: string) => (await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ user, password: "correct horse battery staple", return: "/app" }).toString() })).headers.get("set-cookie")!.split(";")[0];
    const sarah = await login("sarah"), rob = await login("rob");
    const csrf = async (cookie: string) => ((await (await fetch(`${base}/api/v1/me`, { headers: { cookie } })).json()) as { csrf: string; features: string[] });
    const s = await csrf(sarah), r = await csrf(rob);
    expect(s.features).toContain("knowledge");
    const put = (cookie: string, token: string, name: string, body: string, space = "acme") =>
      fetch(`${base}/api/v1/knowledge/documents?space=${encodeURIComponent(space)}&name=${encodeURIComponent(name)}`, { method: "PUT", headers: { cookie, "x-csrf-token": token, "content-type": "application/octet-stream" }, body });
    const up = await put(sarah, s.csrf, "deploy.md", RUNBOOK + "Token: AKIAIOSFODNN7EXAMPLE\n");
    const upBody = await up.json() as { ok: boolean; change: string; id: string; redactions: number; message: string };
    expect(upBody).toMatchObject({ ok: true, change: "added", redactions: 1 });
    expect(upBody.message).toContain("We took out 1 password or key before saving. Change it where it is used, because it was in a file.");
    expect(await (await put(sarah, s.csrf, "deploy.md", RUNBOOK + "Token: AKIAIOSFODNN7EXAMPLE\n")).json()).toMatchObject({ change: "unchanged" });
    const office = await put(sarah, s.csrf, "slides.pptx", "PK");
    expect(office.status).toBe(403);
    expect((await office.json() as { message: string }).message).toMatch(/save it as PDF/i);
    expect((await put(sarah, s.csrf, "broken.pdf", "%PDF-1.7")).status).toBe(400);
    expect((await put(rob, r.csrf, "x.md", "# x")).status).toBe(403);
    const json = await fetch(`${base}/api/v1/knowledge/documents`, { method: "POST", headers: { cookie: sarah, "x-csrf-token": s.csrf, "content-type": "application/json" },
      body: JSON.stringify({ space: "acme", name: "notes/team.txt", text: "Team notes about the offsite." }) });
    expect(await json.json()).toMatchObject({ ok: true, change: "added" });
    const list = await (await fetch(`${base}/api/v1/knowledge?space=acme`, { headers: { cookie: rob } })).json() as { documents: { id: string; item_id: string }[]; writable: boolean };
    expect(list.documents.map((d) => d.item_id).sort()).toEqual(["deploy.md", "notes/team.txt"]);
    expect(list.writable).toBe(false);
    const found = await (await fetch(`${base}/api/v1/knowledge?space=acme&q=offsite`, { headers: { cookie: rob } })).json() as { results: unknown[] };
    expect(found.results).toHaveLength(1);
    const one = await (await fetch(`${base}/api/v1/knowledge/documents/${upBody.id}`, { headers: { cookie: rob } })).json() as { chunks: { text: string }[] };
    expect(JSON.stringify(one)).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(one.chunks).toHaveLength(2);
    expect((await fetch(`${base}/api/v1/knowledge/documents/${upBody.id}`, { method: "DELETE", headers: { cookie: rob, "x-csrf-token": r.csrf } })).status).toBe(403);
    expect((await fetch(`${base}/api/v1/knowledge/documents/${upBody.id}`, { method: "DELETE", headers: { cookie: sarah, "x-csrf-token": s.csrf } })).status).toBe(200);
    expect((await fetch(`${base}/api/v1/knowledge/documents/${upBody.id}`, { headers: { cookie: sarah } })).status).toBe(404);
    server.close();
  });
});
