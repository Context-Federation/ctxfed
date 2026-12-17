// The space overview (GET /api/v1/spaces/:path/overview), its description edit, and the graph's space filter:
// what each member sees, that nothing from a sub-space they can't read is counted or named, the checklist's ticks
// from real state, and a product's plan refusal shown as unavailable rather than an error.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { CF, type CFHooks } from "../src/cf.js";
import { addMember, addUser, createSharedSpace, setPassword } from "../src/hosted/accounts.js";
import { createHostedApp } from "../src/hosted/server.js";
import { CFError, type Connection, type Memory } from "../src/types.js";

const PW = "correct horse battery staple";
const conn = (user: string, granted: string[]): Connection => ({ user, granted, default_write_space: granted[0], elicitation: false, trusted_for_rules: false, client: "https://claude.ai/x" });

async function setup(hooks: CFHooks = {}) {
  const cf = new CF(undefined, hooks);
  for (const [id, name] of [["sarah", "Sarah Chen"], ["rob", "Rob Diaz"], ["mia", "Mia Park"], ["eve", "Eve Stone"]]) { addUser(cf, id, name); setPassword(cf, id, PW); }
  createSharedSpace(cf, { path: "novapay", owner: "sarah" });
  addMember(cf, "novapay", "rob", "editor");
  addMember(cf, "novapay", "mia", "reader");
  createSharedSpace(cf, { path: "novapay/board", owner: "sarah", restricted: true });
  await cf.callTool(conn("sarah", ["novapay"]), "remember", {
    entities: [{ handle: "p", type: "project", label: "Checkout", description: "The new checkout flow" }, { handle: "q", type: "project", label: "Payouts" },
               { handle: "o", type: "organization", label: "Stripe" }],
    links: [{ from: "p", type: "uses", to: "o" }],
    memories: [{ kind: "status", text: "Checkout is in beta with five merchants.", about: ["p"] }, { kind: "status", text: "Payouts are blocked on the bank.", about: ["q"] },
               { kind: "decision", text: "We use Stripe for card payments.", about: ["o"] }] });
  await cf.callTool(conn("sarah", ["novapay/board"]), "remember", {
    entities: [{ handle: "s", type: "project", label: "Secret Acquisition" }],
    memories: [{ kind: "status", text: "Acquisition talks are at term sheet.", about: ["s"] }] });
  // Sarah's own project elsewhere, linked from Checkout: a neighbour outside the space.
  await cf.callTool(conn("sarah", ["~"]), "remember", { entities: [{ handle: "h", type: "project", label: "Homelab" }], memories: [{ kind: "fact", text: "Homelab runs on a Mac mini.", about: ["h"] }] });
  const ents = cf.store.entities(cf.store.spaces().map((s) => s.id));
  const id = (l: string) => ents.find((e) => e.label === l)!.id;
  await cf.callTool(conn("sarah", ["novapay", "~"]), "remember", { links: [{ from: id("Checkout"), type: "related_to", to: id("Homelab") }] });
  // Payouts' status is 45 days old.
  const old = cf.store.memories(cf.store.spaces().map((s) => s.id)).find((m) => m.text.startsWith("Payouts")) as Memory;
  const d45 = new Date(Date.now() - 45 * 86_400_000).toISOString();
  cf.store.put("memory", { ...old, created_at: d45, updated_at: d45 });

  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  server.on("request", createHostedApp(cf, { baseUrl: new URL(base) }).app);
  const login = async (user: string) => (await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ user, password: PW, return: "/app" }).toString() })).headers.get("set-cookie")!.split(";")[0];
  const cookies = Object.fromEntries(await Promise.all(["sarah", "rob", "mia", "eve"].map(async (u) => [u, await login(u)] as const)));
  const api = async (user: string, path: string, init: { method?: string; body?: unknown } = {}) => {
    const cookie = cookies[user];
    const csrf = ((await (await fetch(`${base}/api/v1/me`, { headers: { cookie } })).json()) as { csrf: string }).csrf;
    const r = await fetch(`${base}/api/v1${path}`, { method: init.method ?? "GET", headers: { cookie, "content-type": "application/json", "x-csrf-token": csrf },
      body: init.body === undefined ? undefined : JSON.stringify(init.body) });
    return { status: r.status, body: await r.json() as Record<string, any> };
  };
  return { cf, api, close: () => server.close() };
}

const overview = "/spaces/novapay/overview";

describe("space overview", () => {
  it("shows a space to its members only, and nothing from a sub-space they can't read", async () => {
    const { api, close } = await setup();
    expect((await api("eve", overview)).status).toBe(404);
    expect((await api("eve", "/spaces/nowhere/overview")).status).toBe(404);
    expect((await api("rob", "/spaces/novapay%2Fboard/overview")).status).toBe(404);

    const rob = (await api("rob", overview)).body;
    expect(rob.you).toMatchObject({ role: "editor", can_edit: false, can_write: true });
    expect(rob.members.map((m: { label: string; role: string }) => `${m.label}:${m.role}`)).toEqual(["Rob Diaz:editor", "Sarah Chen:owner", "Mia Park:reader"]);
    expect(rob.members.every((m: { email: string | null }) => m.email === null)).toBe(true);
    expect(rob.invites).toEqual([]);
    expect(rob.counts.entities).toBe(3);
    expect(rob.sub_spaces).toEqual([]);
    // Not counted, not named: the restricted sub-space and everything in it.
    expect(JSON.stringify(rob)).not.toMatch(/Acquisition|board/);

    const sarah = (await api("sarah", overview)).body;
    expect(sarah.counts.entities).toBe(4);
    expect(sarah.sub_spaces.map((s: { path: string }) => s.path)).toEqual(["novapay/board"]);
    expect(sarah.you.can_edit).toBe(true);
    close();
  });

  it("gives where things stand from the space brief, types with freshness, gaps and review", async () => {
    const { api, close } = await setup();
    const o = (await api("rob", overview)).body;
    expect(o.standing.map((s: { text: string }) => s.text)).toEqual(expect.arrayContaining(["Checkout: Checkout is in beta with five merchants.", "Payouts: Payouts are blocked on the bank."]));
    expect(o.standing.find((s: { text: string }) => s.text.startsWith("Payouts")).stale).toBe(true);
    expect(o.standing.find((s: { text: string }) => s.text.startsWith("Checkout")).stale).toBe(false);
    expect(o.decisions.map((d: { text: string }) => d.text)).toContain("We use Stripe for card payments.");
    expect(o.types.map((t: { type: string; count: number }) => `${t.type}:${t.count}`)).toEqual(["project:2", "organization:1"]);
    expect(o.types[0].last_updated).toBeTruthy();
    expect(o.gaps.stale_status.items.map((i: { label: string }) => i.label)).toEqual(["Payouts"]);
    expect(o.gaps.no_description.items.map((i: { label: string }) => i.label)).toEqual(["Payouts", "Stripe"]);
    expect(o.gaps.no_status.count).toBe(0);
    expect(o.gaps.no_links.items.map((i: { label: string }) => i.label)).toEqual(["Payouts"]);
    expect(o.health.freshness).toEqual({ active_projects: 2, fresh: 1, stale_statuses: 1 });
    // A shorter threshold makes both stale.
    expect((await api("rob", `${overview}?stale_days=1`)).body.health.freshness.stale_statuses).toBe(1);
    // Homelab is in Sarah's personal space: Rob sees neither it nor the link to it.
    expect(o.graph).toEqual({ nodes: 3, neighbours: 0, edges: 1 });
    expect(o.recent.length).toBeGreaterThan(0);
    expect(o.recent.every((e: { record: { space: string } }) => e.record.space === "novapay")).toBe(true);
    close();
  });

  it("shows sources to editors and owners, not readers, and counts documents", async () => {
    const { api, close } = await setup();
    expect((await api("rob", "/knowledge/documents", { method: "POST", body: { space: "novapay", name: "runbook.md", text: "# Deploys\n\nWe deploy on Tuesdays." } })).status).toBe(200);
    const rob = (await api("rob", overview)).body;
    expect(rob.knowledge).toMatchObject({ available: true, documents: 1, sources: { enabled: false, items: [] } });
    expect(rob.knowledge.newest[0].title).toBe("runbook");
    const mia = (await api("mia", overview)).body;
    expect(mia.knowledge).toMatchObject({ available: true, documents: 1, sources: null });
    close();
  });

  it("ticks the getting-started steps from real state, and lets owners describe the space", async () => {
    const { api, cf, close } = await setup();
    const steps = async () => Object.fromEntries((await api("sarah", overview)).body.checklist.map((s: { id: string; done: boolean }) => [s.id, s.done]));
    expect(await steps()).toEqual({ describe: false, invite: true, knowledge: false, drafting: false, review: false, tools: false });

    expect((await api("rob", "/spaces/novapay", { method: "PATCH", body: { description: "Payments team" } })).status).toBe(403);
    expect((await api("sarah", "/spaces/novapay", { method: "PATCH", body: { description: "x".repeat(201) } })).status).toBe(400);
    const saved = await api("sarah", "/spaces/novapay", { method: "PATCH", body: { description: "  Payments   team " } });
    expect(saved.body).toMatchObject({ ok: true, description: "Payments team" });

    await api("sarah", "/knowledge/documents", { method: "POST", body: { space: "novapay", name: "runbook.md", text: "# Deploys\n\nWe deploy on Tuesdays." } });
    const doc = cf.knowledge.documents(cf.store.spaces().map((s) => s.id))[0];
    // An agent drafts a memory from the document (proposed), then a person confirms it.
    const r = await cf.callTool(conn("rob", ["novapay"]), "remember", { memories: [{ kind: "fact", text: "Deploys happen on Tuesdays.", about: [(cf.store.entities(cf.store.spaces().map((s) => s.id)).find((e) => e.label === "Checkout"))!.id],
      source: { kind: "document", id: doc.id, chunk: "c1" } }] });
    expect(r.isError).toBeFalsy();
    const id = (r.structuredContent as { created: { id: string }[] }).created[0].id;
    let s = await steps();
    expect(s).toMatchObject({ describe: true, knowledge: true, drafting: true });
    // Drafted from a document: always proposed (Knowledge Library §9.3), and listed for the owner to review.
    expect((cf.store.get(id) as Memory).state).toBe("proposed");
    expect(s.review).toBe(false);
    const o = (await api("sarah", overview)).body;
    expect(o.review.items.find((i: { id: string }) => i.id === id)).toMatchObject({ what: "proposal", from_document: true });
    expect((await api("sarah", `/review/${id}`, { method: "POST", body: { action: "confirm" } })).status).toBe(200);
    s = await steps();
    expect(s.review).toBe(true);
    // Personal spaces have no checklist.
    expect((await api("sarah", "/spaces/~/overview")).body.checklist).toBeNull();
    close();
  });

  it("shows knowledge refused by a product's plan as unavailable, with its message", async () => {
    const hooks: CFHooks = { beforeKnowledge: (op) => { if (op.action === "read" && op.user === "rob") throw new CFError("unsupported", "Knowledge is part of the Team plan.", { upgrade_to: "team" }); } };
    const { api, close } = await setup(hooks);
    const o = await api("rob", overview);
    expect(o.status).toBe(200);
    expect(o.body.knowledge).toEqual({ available: false, message: "Knowledge is part of the Team plan.", details: { upgrade_to: "team" } });
    expect(o.body.checklist.filter((s: { available: boolean }) => !s.available).map((s: { id: string }) => s.id)).toEqual(["knowledge", "drafting", "review"]);
    expect((await api("sarah", overview)).body.knowledge.available).toBe(true);
    close();
  });

  it("limits the graph to a space, with neighbours one link away marked outside", async () => {
    const { api, close } = await setup();
    const g = (await api("sarah", "/graph?space=novapay")).body;
    expect(g.space).toBe("novapay");
    const labels = g.nodes.map((n: { label: string; outside?: boolean }) => `${n.label}${n.outside ? " (outside)" : ""}`).sort();
    expect(labels).toEqual(["Checkout", "Homelab (outside)", "Payouts", "Secret Acquisition", "Stripe"]);
    expect(JSON.stringify((await api("rob", "/graph?space=novapay")).body)).not.toMatch(/Acquisition|Homelab/);
    expect((await api("eve", "/graph?space=novapay")).status).toBe(404);
    close();
  });
});
