// Proposals from documents (Knowledge Library §9): the change hook, system writes, dedupe, rejected stays rejected,
// edits before confirming, decisions per document, and the review API with the cited passage.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CF } from "../src/cf.js";
import { addMember, addUser, createSharedSpace, setPassword } from "../src/hosted/accounts.js";
import { pendingFor } from "../src/hosted/review.js";
import { createHostedApp } from "../src/hosted/server.js";
import type { KnowledgeChange } from "../src/knowledge/types.js";
import type { Connection, Memory } from "../src/types.js";

const changes: KnowledgeChange[] = [];
const cf = new CF(undefined, { onKnowledgeChanged: (c) => { changes.push(c); } });
const agent = (user: string, extra: Partial<Connection> = {}): Connection =>
  ({ user, granted: ["~", "acme"], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "claude-code", ...extra });
const README = "# Expense API\n\n## Deploys\n\nWe deploy on Tuesdays because the on-call engineer is around all week.\n\n## Owners\n\nThe payments team owns the API.\n";
let src = "", doc = "";
let base = "";
let server: Server;

const remember = async (memories: Record<string, unknown>[], conn = agent("sarah")) =>
  (await cf.callTool(conn, "remember", { memories })).structuredContent as { created: { id: string; state: string }[]; merged: { id: string }[];
    skipped: { code: string; details?: { reason: string } }[]; warnings: { message: string; possible_duplicate?: string }[] };
const cite = (chunk = "c1") => ({ kind: "document", id: doc, chunk });

beforeAll(async () => {
  addUser(cf, "sarah", "Sarah Chen");
  setPassword(cf, "sarah", "correct horse battery staple");
  addUser(cf, "bob", "Bob Okafor");
  addUser(cf, "rob", "Rob Lind");
  createSharedSpace(cf, { path: "acme", owner: "sarah" });
  addMember(cf, "acme", "bob", "editor");
  createSharedSpace(cf, { path: "acme/leadership", owner: "sarah", restricted: true });
  await remember([], agent("sarah"));
  await cf.callTool(agent("sarah"), "remember", { space: "acme", entities: [{ type: "repo", label: "expense-api" }] });
  const space = cf.ctx(agent("sarah")).access.byPath("acme")!.id;
  src = cf.knowledge.uploadSource(space, "sarah").id;
  const r = await cf.knowledge.sync(src, [{ item_id: "readme", title: "Expense API README", mime: "text/markdown", version: "v1", text: README }], { by: "sarah" });
  doc = r.documents[0].id!;
  server = createServer();
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  server.on("request", createHostedApp(cf, { baseUrl: new URL(base) }).app);
});
afterAll(() => server.close());

describe("onKnowledgeChanged (§9.1)", () => {
  it("tells products which documents a run added or changed, with their hashes, and stays quiet when nothing changed", async () => {
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ source: src, kind: "upload", by: "sarah", propose: "manual", documents: [{ id: doc, change: "added" }] });
    expect(changes[0].documents[0].hash).toMatch(/^sha256:|^[0-9a-f]{64}$/);
    await cf.knowledge.sync(src, [{ item_id: "readme", title: "Expense API README", mime: "text/markdown", version: "v1", text: README }], { by: "sarah" });
    expect(changes).toHaveLength(1);
  });

  it("never fails a sync when the listener throws", async () => {
    const loud = new CF(undefined, { onKnowledgeChanged: () => { throw new Error("boom"); } });
    addUser(loud, "user1", "U");
    const s = loud.knowledge.uploadSource(loud.ctx(agent("user1", { granted: ["~"] })).access.byPath("~")!.id, "user1").id;
    const r = await loud.knowledge.sync(s, [{ item_id: "a", title: "A", mime: "text/plain", version: "1", text: "Hello there." }], { by: "user1" });
    expect(r.outcome).toBe("ok");
  });
});

describe("writing proposals (§9.2, §9.4)", () => {
  it("stores the server's own drafts as actor system, proposed, even for auto-confirmed kinds", async () => {
    const r = await remember([{ kind: "fact", text: "The payments team owns the expense API.", about: ["expense-api"], space: "acme", source: cite("c2") }],
      agent("sarah", { client: "assistant", system_actor: { name: "Assistant" } }));
    expect(r.created[0].state).toBe("proposed");
    const m = cf.store.get(r.created[0].id) as Memory;
    expect(m.provenance.actor).toEqual({ kind: "system", client: "assistant", name: "Assistant" });
    expect(m.provenance.sources[0]).toMatchObject({ kind: "document", id: doc, chunk: "c2" });
    expect((m.provenance.sources[0] as { hash?: string }).hash).toBeTruthy();
  });

  it("a system write is never the person's own, even from a person client", async () => {
    const r = await remember([{ kind: "decision", text: "Deploys happen on Tuesdays.", about: ["expense-api"], space: "acme", source: cite() }],
      agent("sarah", { client: "web", system_actor: { name: "Assistant" } }));
    expect(r.created[0].state).toBe("proposed");
  });

  it("reports a near duplicate with possible_duplicate", async () => {
    const known = await remember([{ kind: "fact", text: "The expense API is owned by the payments team at Acme.", about: ["expense-api"], space: "acme" }]);
    expect(known.created[0].state).toBe("confirmed");
    const r = await remember([{ kind: "fact", text: "The expense API is owned by the payments team.", about: ["expense-api"], space: "acme", source: cite("c2") }]);
    expect(r.warnings.find((w) => w.possible_duplicate)?.possible_duplicate).toMatch(/^mem_/);
  });
});

describe("deciding (§9.4, §9.5)", () => {
  it("a rejected proposal is not offered again from the same document; different wording is", async () => {
    const p = await remember([{ kind: "decision", text: "Deploys go out on Tuesdays.", about: ["expense-api"], space: "acme", source: cite() }]);
    expect(cf.reject("rob", p.created[0].id)).toBe(false);                 // not a member
    expect(cf.reject("bob", p.created[0].id)).toBe(true);
    expect(cf.store.get(p.created[0].id)).toBeUndefined();
    const again = await remember([{ kind: "decision", text: "deploys go out  on Tuesdays.", about: ["expense-api"], space: "acme", source: cite() }]);
    expect(again.skipped[0]).toMatchObject({ code: "conflict", details: { reason: "previously_rejected" } });
    const other = await remember([{ kind: "decision", text: "Deploys go out on Tuesday mornings.", about: ["expense-api"], space: "acme", source: cite() }]);
    expect(other.created[0].state).toBe("proposed");
  });

  it("a person edits a proposal before confirming; the secrets guard applies", async () => {
    const p = await remember([{ kind: "fact", text: "Deploy reviews happen weekly.", about: ["expense-api"], space: "acme", source: cite() }]);
    const id = p.created[0].id;
    expect(() => cf.editProposal("sarah", id, { text: "The deploy token is ghp_abcdefghijklmnopqrstuvwxyz0123456789" })).toThrow(/credential/);
    expect(cf.editProposal("sarah", id, { text: "Deploy reviews happen every Tuesday.", detail: "From the README." })).toBe(true);
    expect(cf.confirm("sarah", id)).toBe(true);
    const m = cf.store.get(id) as Memory;
    expect(m).toMatchObject({ text: "Deploy reviews happen every Tuesday.", detail: "From the README.", state: "confirmed" });
    expect(m.provenance.sources[0]).toMatchObject({ kind: "document", id: doc });
    expect(m.provenance.confirmed_by).toMatchObject({ user: "sarah", via: "review_ui" });
  });

  it("confirms all from a document except rules, and rejects all", async () => {
    const r = await remember([
      { kind: "fact", text: "Expense API releases need a changelog entry.", about: ["expense-api"], space: "acme", source: cite() },
      { kind: "status", text: "Expense API v2 is in beta.", about: ["expense-api"], space: "acme", source: cite() },
      { kind: "rule", text: "Never deploy the expense API on Fridays.", about: ["expense-api"], space: "acme", source: cite() },
    ]);
    const before = cf.proposalsCiting(doc).length;
    const n = cf.decideDocument("sarah", doc, "confirm", [r.created[1].id]);
    expect(n).toBe(before - 2);                                             // the rule and the excepted status wait
    expect((cf.store.get(r.created[0].id) as Memory).state).toBe("confirmed");
    expect((cf.store.get(r.created[2].id) as Memory).state).toBe("proposed");
    expect(cf.decideDocument("bob", doc, "reject")).toBe(1);               // bob is an editor: the status, not the rule
    expect(cf.decideDocument("sarah", doc, "reject")).toBe(1);
    expect(cf.proposalsCiting(doc)).toHaveLength(0);
  });

  it("keeps the existing memory and adds the citation to it", async () => {
    const known = await remember([{ kind: "fact", text: "The on-call engineer covers deploys all week.", about: ["expense-api"], space: "acme" }]);
    const p = await remember([{ kind: "fact", text: "The on-call engineer covers all deploys during the week.", about: ["expense-api"], space: "acme", source: cite() }]);
    expect(cf.keepExisting("sarah", p.created[0].id, known.created[0].id)).toBe(true);
    const k = cf.store.get(known.created[0].id) as Memory;
    expect(k.state).toBe("confirmed");
    expect(k.provenance.sources.some((s) => s.id === doc)).toBe(true);
    expect(cf.store.get(p.created[0].id)).toBeUndefined();
    const again = await remember([{ kind: "fact", text: "The on-call engineer covers all deploys during the week.", about: ["expense-api"], space: "acme", source: cite() }]);
    expect(again.skipped[0]?.details?.reason).toBe("previously_rejected");
  });
});

describe("the review (§9.5)", () => {
  it("shows the cited passage, a possible duplicate and widening; changes in the document show as changed", async () => {
    const p = await remember([{ kind: "fact", text: "The expense API is owned by the payments team now.", about: ["expense-api"], space: "acme", source: cite("c2") }]);
    const item = pendingFor(cf, "sarah").proposed.find((x) => x.id === p.created[0].id) as unknown as Record<string, unknown> & { citation: { status: string; passage: string; document: { title: string } } };
    expect(item.citation).toMatchObject({ status: "current", anchor: "c2", document: { id: doc, title: "Expense API README", space: "acme" } });
    expect(item.citation.passage).toContain("payments team owns");
    expect((item.possible_duplicate as { id: string } | null)?.id).toBeTruthy();
    expect(item.widening).toBe(false);
    await cf.knowledge.sync(src, [{ item_id: "readme", title: "Expense API README", mime: "text/markdown", version: "v2", text: README.replace("payments team", "platform team") }], { by: "sarah" });
    const after = pendingFor(cf, "sarah").proposed.find((x) => x.id === p.created[0].id) as unknown as { citation: { status: string } };
    expect(after.citation.status).toBe("changed");
    expect(changes.at(-1)!.documents[0]).toMatchObject({ id: doc, change: "updated" });
  });

  it("flags widening: a leadership document proposed into the wider space", async () => {
    const lead = cf.ctx(agent("sarah", { granted: ["~", "acme", "acme/leadership"] })).access.byPath("acme/leadership")!.id;
    const s2 = cf.knowledge.uploadSource(lead, "sarah").id;
    const r = await cf.knowledge.sync(s2, [{ item_id: "plan", title: "Board plan", mime: "text/markdown", version: "1", text: "# Plan\n\nWe raise a Series A in spring.\n" }], { by: "sarah" });
    const p = await remember([{ kind: "fact", text: "Acme plans a Series A in spring.", about: ["expense-api"], space: "acme",
      source: { kind: "document", id: r.documents[0].id, chunk: "c1" } }], agent("sarah", { granted: ["~", "acme", "acme/leadership"] }));
    expect((pendingFor(cf, "sarah").proposed.find((x) => x.id === p.created[0].id) as { widening?: boolean }).widening).toBe(true);
    // Bob can't read the leadership document, so he can't decide on it, and doesn't see it.
    expect(pendingFor(cf, "bob").proposed.some((x) => x.id === p.created[0].id)).toBe(false);
    expect(cf.confirm("bob", p.created[0].id)).toBe(false);
  });

  it("the web API edits and confirms, keeps the existing memory, and decides per document", async () => {
    const login = await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ user: "sarah", password: "correct horse battery staple", return: "/review" }).toString() });
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    const csrf = ((await (await fetch(`${base}/api/v1/me`, { headers: { cookie } })).json()) as { csrf: string }).csrf;
    const post = (path: string, body: unknown) => fetch(`${base}/api/v1${path}`, { method: "POST", headers: { cookie, "x-csrf-token": csrf, "content-type": "application/json" }, body: JSON.stringify(body) });
    const r = await remember([
      { kind: "fact", text: "Platform reviews deploys.", about: ["expense-api"], space: "acme", source: cite() },
      { kind: "decision", text: "The platform team took over the expense API.", about: ["expense-api"], space: "acme", source: cite() },
      { kind: "fact", text: "Expense API docs live in the README.", about: ["expense-api"], space: "acme", source: cite() },
    ]);
    const review = (await (await fetch(`${base}/api/v1/review`, { headers: { cookie } })).json()) as { proposed: { id: string; citation?: unknown; seen: string }[] };
    const shown = r.created.map(({ id }) => ({ id, seen: review.proposed.find((x) => x.id === id)!.seen })), first = shown[0].seen;
    expect(review.proposed.find((x) => x.id === r.created[0].id)?.citation).toBeTruthy();
    const bad = await post(`/review/${r.created[0].id}`, { action: "confirm", text: "key AKIAIOSFODNN7EXAMPLE", seen: first });
    expect(bad.status).toBe(400);
    expect((await post(`/review/${r.created[0].id}`, { action: "confirm", text: "The platform team reviews deploys.", seen: first })).status).toBe(200);
    expect((cf.store.get(r.created[0].id) as Memory)).toMatchObject({ text: "The platform team reviews deploys.", state: "confirmed" });
    // Exactly what the page listed is decided: nothing when one of them changed or was answered since.
    const state = (i: number) => (cf.store.get(r.created[i].id) as Memory | undefined)?.state;
    expect((await post(`/review/documents/${doc}`, { action: "confirm", items: [{ ...shown[1], seen: "other" }, shown[2]] })).status).toBe(409);
    expect((await post(`/review/documents/${doc}`, { action: "confirm", items: shown })).status).toBe(409);   // the first is answered
    expect([state(1), state(2)]).toEqual(["proposed", "proposed"]);
    expect(await (await post(`/review/documents/${doc}`, { action: "confirm", items: [shown[1]] })).json()).toEqual({ ok: true, count: 1 });
    expect([state(1), state(2)]).toEqual(["confirmed", "proposed"]);
    expect((await post(`/review/documents/${doc}`, { action: "reject", items: [shown[2]] })).status).toBe(200);
    expect(state(2)).toBeUndefined();
    expect((await post(`/review/documents/${doc}`, { action: "reject", items: [shown[2]] })).status).toBe(404);
    expect((await post(`/review/documents/${doc}`, { action: "confirm" })).status).toBe(404);
  });
});

describe("sources: propose (§9.5)", () => {
  it("on_change needs a server that drafts", async () => {
    const { Sources } = await import("../src/knowledge/sources.js");
    expect(Sources).toBeTruthy();
    expect(cf.serverProposals).toBe(false);
    const block = JSON.parse(cf.readResource(agent("sarah"), "cf://server").text)["dev.contextfederation/context"].knowledge;
    expect(block.server_proposals).toBe(false);
    cf.serverProposals = true;
    expect(JSON.parse(cf.readResource(agent("sarah"), "cf://server").text)["dev.contextfederation/context"].knowledge.server_proposals).toBe(true);
    cf.serverProposals = false;
  });
});
