// Draft now (Knowledge Library §9.1: drafting on a person's request, handed to the product's onKnowledgeChanged hook)
// and freshness (§9.5: confirmed memories whose cited passage changed are listed as "source changed", never changed
// automatically; "Still true" points the citation at the passage as it is now).
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CF } from "../src/cf.js";
import { addMember, addUser, createSharedSpace, setPassword } from "../src/hosted/accounts.js";
import { createHostedApp } from "../src/hosted/server.js";
import { sourceChanged } from "../src/knowledge/freshness.js";
import type { DraftingAnswer, KnowledgeChange } from "../src/knowledge/types.js";
import { Access } from "../src/access.js";
import { buildServer } from "../src/mcp.js";
import { CFError, type Connection, type Memory } from "../src/types.js";

const changes: KnowledgeChange[] = [];
let answer: (c: KnowledgeChange) => DraftingAnswer | void = () => undefined;
const cf = new CF(undefined, { onKnowledgeChanged: (c) => { changes.push(c); return answer(c); } });
const agent = (user: string, extra: Partial<Connection> = {}): Connection =>
  ({ user, granted: ["~", "acme"], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "claude-code", ...extra });
const README = (owners: string) => `# Expense API\n\n## Deploys\n\nWe deploy on Tuesdays because the on-call engineer is around all week.\n\n## Owners\n\n${owners}\n`;
let src = "", doc = "", base = "", cookie = "", csrf = "";
let server: Server;

const sync = (owners: string, version: string) =>
  cf.knowledge.sync(src, [{ item_id: "readme", title: "Expense API README", mime: "text/markdown", version, text: README(owners) }], { by: "sarah" });
const web = (path: string, init: { method?: string; body?: unknown } = {}) => fetch(`${base}/api/v1${path}`, { method: init.method ?? "GET",
  headers: { cookie, "x-csrf-token": csrf, "content-type": "application/json" }, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) });

beforeAll(async () => {
  addUser(cf, "sarah", "Sarah Chen"); setPassword(cf, "sarah", "correct horse battery staple");
  addUser(cf, "bob", "Bob Okafor"); addUser(cf, "rob", "Rob Lind");
  createSharedSpace(cf, { path: "acme", owner: "sarah" });
  addMember(cf, "acme", "bob", "editor"); addMember(cf, "acme", "rob", "reader");
  const space = cf.ctx(agent("sarah")).access.byPath("acme")!.id;
  src = cf.knowledge.uploadSource(space, "sarah").id;
  doc = (await sync("The payments team owns the API.", "v1")).documents[0].id!;
  server = createServer();
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  server.on("request", createHostedApp(cf, { baseUrl: new URL(base), purge: false }).app);
  cookie = (await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ user: "sarah", password: "correct horse battery staple", return: "/app" }).toString() })).headers.get("set-cookie")!.split(";")[0];
  csrf = ((await (await fetch(`${base}/api/v1/me`, { headers: { cookie } })).json()) as { csrf: string }).csrf;
});
afterAll(() => server.close());

describe("Draft now (§9.1)", () => {
  it("is refused when the server doesn't draft", async () => {
    expect(() => cf.requestDrafting("sarah", { source: src })).toThrow(/doesn't draft/);
    const r = await web(`/knowledge/documents/${doc}/draft`, { method: "POST" });
    expect(r.status).toBe(403);
    expect(((await (await web(`/knowledge/documents/${doc}`)).json()) as { can_draft: boolean }).can_draft).toBe(false);
  });

  it("hands a source's documents, or one document, to the product as a request, with its answer", async () => {
    cf.serverProposals = true;
    changes.length = 0;
    expect(cf.requestDrafting("bob", { source: src })).toEqual({ queued: 1 });                 // editors may ask; no answer: all queued
    expect(changes[0]).toMatchObject({ source: src, by: "bob", trigger: "request", propose: "manual", documents: [{ id: doc, change: "requested" }] });
    expect(changes[0].documents[0].hash).toBe(cf.knowledge.document(doc)!.hash);
    answer = () => ({ queued: 0, skipped: 1, message: "Already drafted from this version." });
    const r = await web(`/knowledge/documents/${doc}/draft`, { method: "POST" });
    expect(r.status).toBe(202);
    expect(await r.json()).toEqual({ queued: 0, skipped: 1, message: "Already drafted from this version." });
    answer = () => ({ queued: 1 });
    expect(await (await web(`/knowledge/sources/${src}/draft`, { method: "POST" })).json()).toMatchObject({ queued: 1, message: expect.stringMatching(/Drafting from 1 document/) });
    expect(((await (await web(`/knowledge/documents/${doc}`)).json()) as { can_draft: boolean }).can_draft).toBe(true);
  });

  it("only for editors and owners, not for sources set to off, and the product may refuse", () => {
    expect(() => cf.requestDrafting("rob", { source: src })).toThrow(/Only editors and owners/);
    expect(() => cf.requestDrafting("sarah", { document: "doc_nope" })).toThrow(/gone/);
    answer = () => { throw new CFError("limit_exceeded", "Drafting from documents is on the Team plan."); };
    expect(() => cf.requestDrafting("sarah", { document: doc })).toThrow(/Team plan/);
    answer = () => undefined;
    const s = cf.knowledge.source(src)!;
    cf.knowledge.putSource({ ...s, propose: "off" });
    expect(() => cf.requestDrafting("sarah", { source: src })).toThrow(/set not to draft/);
    cf.knowledge.putSource(s);
  });
});

describe("source changed (§9.5)", () => {
  let owners = "", deploys = "";
  it("lists a confirmed memory whose cited passage changed, with the closest passage now; nothing else changes", async () => {
    const chunks = cf.knowledge.chunks(doc);
    const at = (w: string) => chunks.find((c) => c.text.includes(w))!.anchor;
    const save = async (text: string, chunk: string, quote: string) => {
      const r = await cf.callTool(agent("sarah"), "remember", { memories: [{ kind: "fact", text, about: ["me"], space: "acme", source: { kind: "document", id: doc, chunk, quote } }] });
      const id = (r.structuredContent as { created: { id: string }[] }).created[0].id;
      if ((cf.store.get(id) as Memory).state === "proposed") cf.confirm("sarah", id);
      return id;
    };
    owners = await save("The payments team owns the expense API.", at("payments team"), "The payments team owns the API.");
    deploys = await save("Expense API deploys happen on Tuesdays.", at("Tuesdays"), "We deploy on Tuesdays");
    const access = () => new Access(cf.store, agent("sarah"));
    expect(sourceChanged(cf, access())).toEqual([]);

    await sync("The platform team owns the API since December.", "v2");
    const list = sourceChanged(cf, access());
    expect(list.map((x) => x.id)).toEqual([owners]);                                           // the Deploys passage didn't change
    expect(list[0].citation).toMatchObject({ status: "changed", quote: "The payments team owns the API.", heading_path: ["Expense API", "Owners"],
      document: { id: doc, title: "Expense API README", space: "acme" } });
    expect(list[0].citation.passage).toContain("platform team");
    expect((cf.store.get(owners) as Memory).state).toBe("confirmed");                          // never changed on its own
    expect((cf.store.get(owners) as Memory).valid_to).toBeNull();

    // In Review (for people who can act on it), counted in the badge, and in the review_memories prompt.
    const review = await (await web("/review")).json() as { source_changed: { id: string; citation: { anchor: string } }[] };
    expect(review.source_changed.map((x) => x.id)).toEqual([owners]);
    expect(((await (await web("/me")).json()) as { counts: { review: number } }).counts.review).toBeGreaterThanOrEqual(1);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0" });
    await Promise.all([buildServer(cf, () => agent("sarah")).connect(a), client.connect(b)]);
    const prompt = await client.getPrompt({ name: "review_memories", arguments: {} });
    expect(JSON.stringify(prompt)).toContain(owners);
    expect(JSON.stringify(prompt)).toContain("source changed");
    await client.close();
  });

  it("\"Still true\" points the citation at the passage as it is now; ending is the person's choice", async () => {
    const r = await web(`/review/source-changed/${owners}`, { method: "POST", body: { action: "still_true" } });
    expect(r.status).toBe(200);
    const m = cf.store.get(owners) as Memory;
    const s = m.provenance.sources[0] as unknown as { chunk: string; hash: string; quote?: string; version?: string };
    const now = cf.knowledge.chunks(doc).find((c) => c.anchor === s.chunk)!;
    expect(s.hash).toBe(now.hash);
    expect(s.quote).toBeUndefined();
    expect(s.version).toBe(cf.knowledge.document(doc)!.hash);
    expect(sourceChanged(cf, new Access(cf.store, agent("sarah")))).toEqual([]);
    expect((await web(`/review/source-changed/${owners}`, { method: "POST", body: { action: "still_true" } })).status).toBe(404);
  });

  it("a deleted document is listed too; still true then drops that citation", async () => {
    cf.knowledge.deleteDocument(doc, "sarah");
    const list = sourceChanged(cf, new Access(cf.store, agent("sarah")));
    expect(list.map((x) => x.id).sort()).toEqual([owners, deploys].sort());
    expect(list[0].citation).toMatchObject({ status: "deleted", document: null, passage: null });
    expect(sourceChanged(cf, new Access(cf.store, agent("rob", { granted: ["~", "acme"] })))[0].writable).toBe(false);   // readers see it, can't act
    expect((await web(`/review/source-changed/${deploys}`, { method: "POST", body: { action: "still_true" } })).status).toBe(200);
    expect((cf.store.get(deploys) as Memory).provenance.sources.filter((x) => x.kind === "document")).toEqual([]);
  });
});
