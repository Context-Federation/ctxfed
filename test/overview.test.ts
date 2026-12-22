// The space overview (GET /api/v1/spaces/:path/overview), the list of spaces, the description edit, and the graph's space
// filter: what each member sees, that nothing from a sub-space they can't read is counted or named, and a product's plan
// refusal shown as unavailable rather than an error.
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
    expect(rob.members.map((m: { label: string; role: string }) => `${m.label}:${m.role}`)).toEqual(["Rob Diaz:editor", "Mia Park:reader", "Sarah Chen:owner"]);     // you first, then by name
    // Addresses, invitations and who is where else are for the people who manage it.
    expect(rob.members.every((m: object) => !("email" in m) && !("also_in" in m))).toBe(true);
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

  it("gives where things stand, what it knows about with old statuses marked, and nothing of what they can't read", async () => {
    const { api, close } = await setup();
    const o = (await api("rob", overview)).body;
    const by = Object.fromEntries(o.standing.map((s: { text: string }) => [s.text, s]));
    expect(by["Checkout is in beta with five merchants."]).toMatchObject({ kind: "status", about: { label: "Checkout" }, by: "Sarah Chen", stale: false });
    expect(by["Payouts are blocked on the bank."]).toMatchObject({ stale: true });
    expect(o.standing.at(-1)).toMatchObject({ kind: "decision", text: "We use Stripe for card payments." });
    expect(o.things.map((t: { label: string; type: string; memories: number; stale: boolean }) => [t.label, t.type, t.memories, t.stale]).sort()).toEqual([["Checkout", "project", 1, false], ["Payouts", "project", 1, true], ["Stripe", "organization", 1, false]]);
    // Homelab is in Sarah's personal space: Rob sees neither it nor the link to it.
    expect(JSON.stringify(o)).not.toMatch(/Homelab|Acquisition/);
    close();
  });

  it("gives a project's next step its own line, right after its status, and says how many of your tools read the space", async () => {
    const { cf, api, close } = await setup();
    const payouts = cf.store.entities(cf.store.spaces().map((s) => s.id)).find((e) => e.label === "Payouts")!.id;
    await cf.callTool(conn("rob", ["novapay"]), "remember", { memories: [{ kind: "handoff", text: "Call the bank on Monday.", about: [payouts], space: "novapay" }] });
    const o = (await api("rob", overview)).body, texts = o.standing.map((s: { text: string }) => s.text);
    expect(texts.indexOf("Call the bank on Monday.")).toBe(texts.indexOf("Payouts are blocked on the bank.") + 1);
    expect(o.standing.filter((s: { kind: string }) => s.kind === "handoff")).toHaveLength(1);
    expect(o.standing.at(-1).kind).toBe("decision");
    expect(o.tools).toBe(0);
    close();
  });

  it("shows what somebody can really do, and where it comes from, when the space around it gives them more", async () => {
    const { cf, api, close } = await setup();
    createSharedSpace(cf, { path: "novapay/family", owner: "sarah" });
    addMember(cf, "novapay/family", "rob", "reader");
    const rob = async () => (await api("sarah", "/spaces/novapay%2Ffamily/overview")).body.members.find((m: { user: string }) => m.user === "rob");
    expect(await rob()).toMatchObject({ role: "editor", direct: "reader", inherited: false, through: { name: "novapay", role: "editor" } });
    const set = async (role: string) => (await api("sarah", "/spaces/novapay%2Ffamily/members/rob", { method: "PUT", body: { role } })).body.message;
    expect(await set("reader")).toBe("Rob Diaz can still add and edit in family, through novapay.");
    expect(await set("owner")).toBe("Rob Diaz is an owner of family now.");
    expect((await api("sarah", "/spaces/novapay/members/mia", { method: "PUT", body: { role: "editor" } })).body.message).toBe("Mia Park can add and edit in novapay now.");
    close();
  });

  it("shows sources to editors and owners, not readers, and counts documents", async () => {
    const { api, close } = await setup();
    expect((await api("rob", "/knowledge/documents", { method: "POST", body: { space: "novapay", name: "runbook.md", text: "# Deploys\n\nWe deploy on Tuesdays." } })).status).toBe(200);
    const rob = (await api("rob", overview)).body;
    expect(rob.knowledge).toMatchObject({ available: true, documents: 1, sources: { enabled: false, items: [] } });
    expect(rob.knowledge.updated_at).toBeTruthy();
    const mia = (await api("mia", overview)).body;
    expect(mia.knowledge).toMatchObject({ available: true, documents: 1, sources: null });
    close();
  });

  it("lets only owners describe the space, and says what waits for whom", async () => {
    const { api, cf, close } = await setup();
    expect((await api("rob", "/spaces/novapay", { method: "PATCH", body: { description: "Payments team" } })).status).toBe(403);
    expect((await api("sarah", "/spaces/novapay", { method: "PATCH", body: { description: "x".repeat(201) } })).status).toBe(400);
    expect((await api("sarah", "/spaces/novapay", { method: "PATCH", body: { description: "  Payments   team " } })).body).toMatchObject({ ok: true, description: "Payments team" });
    await cf.callTool(conn("rob", ["novapay"]), "remember", { entities: [{ handle: "d", type: "system", label: "Deploys" }], memories: [{ kind: "rule", text: "Never deploy on Fridays.", about: ["d"], space: "novapay" }] });
    expect((await api("sarah", overview)).body.review).toMatchObject({ total: 1, items: [{ what: "proposal", kind: "rule", text: "Never deploy on Fridays.", space: "novapay" }] });
    expect((await api("mia", overview)).body.review).toEqual({ total: 0, items: [] });
    const row = async (user: string) => (await api(user, "/spaces")).body.spaces.find((x: { path: string }) => x.path === "novapay");
    expect(await row("sarah")).toMatchObject({ needs_you: 1, people: { count: 2, names: ["Mia Park", "Rob Diaz"] }, invited: 0, role: "owner" });
    expect(await row("mia")).toMatchObject({ needs_you: 0, role: "reader" });
    close();
  });

  it("shows knowledge refused by a product's plan as unavailable, with its message", async () => {
    const hooks: CFHooks = { beforeKnowledge: (op) => { if (op.action === "read" && op.user === "rob") throw new CFError("unsupported", "Knowledge is part of the Team plan.", { upgrade_to: "team" }); } };
    const { api, close } = await setup(hooks);
    const o = await api("rob", overview);
    expect(o.status).toBe(200);
    expect(o.body.knowledge).toEqual({ available: false, message: "Knowledge is part of the Team plan.", details: { upgrade_to: "team" } });
    expect((await api("sarah", overview)).body.knowledge.available).toBe(true);
    close();
  });

  it("a plan closes documents to AI tools and for adding, never for a person to open here", async () => {
    let open = true;
    const no = new CFError("unsupported", "Adding documents, and AI tools reading them, is part of the Team plan.", { upgrade_to: "team" });
    const { cf, api, close } = await setup({ beforeKnowledge: (op) => { if (!open && op.action !== "delete" && !(op.action === "read" && op.via === "web")) throw no; } });
    const src = cf.knowledge.uploadSource(cf.store.spaces().find((s) => s.slug === "novapay")!.id, "sarah");
    await cf.knowledge.sync(src.id, [{ item_id: "r.md", title: "Runbook", mime: "text/markdown", text: "# Runbook\n\nRestart the ledger first.\n" }], { by: "sarah" });
    open = false;
    const list = await api("rob", "/knowledge?space=novapay");
    expect(list).toMatchObject({ status: 200, body: { closed: { message: no.message, details: { upgrade_to: "team" } } } });
    const doc = list.body.documents[0].id;
    expect(JSON.stringify((await api("rob", `/knowledge/documents/${doc}`)).body)).toContain("Restart the ledger first.");
    expect((await api("rob", overview)).body.knowledge).toMatchObject({ available: true, documents: 1 });
    const tool = await cf.callTool(conn("rob", ["novapay"]), "search_knowledge", { query: "ledger" });
    expect(tool.isError).toBe(true); expect(JSON.stringify(tool)).not.toContain("Restart the ledger");
    close();
  });

  it("tells the owner what a product adds when somebody is taken out, and a product when somebody leaves", async () => {
    const heard: string[] = [];
    const { cf, close } = await setup();
    close();
    const server = createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, novapay = cf.store.spaces().find((s) => s.slug === "novapay")!.id;
    server.on("request", createHostedApp(cf, { baseUrl: new URL(base), onMemberGone: (e) => { heard.push(`${e.by} ${e.user} ${e.space === novapay}`); return { text: "They still have a seat.", link: { to: "/billing#people", label: "See people" } }; } }).app);
    const out = async (by: string, who: string) => {
      const cookie = (await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ user: by, password: PW, return: "/app" }).toString() })).headers.get("set-cookie")!.split(";")[0];
      const { csrf } = await (await fetch(`${base}/api/v1/me`, { headers: { cookie } })).json() as { csrf: string };
      return await (await fetch(`${base}/api/v1/spaces/novapay/members/${who}`, { method: "DELETE", headers: { cookie, "x-csrf-token": csrf } })).json() as Record<string, unknown>;
    };
    const told = await out("sarah", "rob");
    expect(told.message).toMatch(/Rob Diaz.*They still have a seat\.$/); expect(told.link).toEqual({ to: "/billing#people", label: "See people" });
    expect(JSON.stringify(await out("mia", "mia"))).not.toContain("seat");                                // nobody hears about their own
    expect(heard).toEqual(["sarah rob true", "mia mia true"]);
    server.close();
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

describe("spaces inside a space, the list of spaces and moving personal items", () => {
  it("creates sub-spaces under a space the person owns, restricted ones too, and lets inherited owners invite", async () => {
    const { cf, api, close } = await setup();
    const mk = (user: string, body: Record<string, unknown>) => api(user, "/spaces", { method: "POST", body });
    expect((await mk("sarah", { name: "engineering", parent: "novapay", description: "Repos and runbooks" })).status).toBe(200);
    const lead = await mk("sarah", { name: "leadership", parent: "novapay", restricted: true });
    expect(lead.status).toBe(200);
    expect(lead.body.message).toMatch(/Only the people you add see it/);
    // Only owners of the parent add spaces inside it; a root can't be restricted.
    expect((await mk("rob", { name: "sales", parent: "novapay" })).status).toBe(403);
    expect((await mk("sarah", { name: "solo", restricted: true })).status).toBe(400);
    expect((await mk("sarah", { name: "engineering", parent: "novapay" })).body).toMatchObject({ message: "novapay/engineering is taken. Try another name", suggestion: "engineering-2" });
    const spaces = cf.store.spaces();
    const eng = spaces.find((s) => s.slug === "engineering")!, ld = spaces.find((s) => s.slug === "leadership")!;
    expect([eng.inherit_members, ld.inherit_members]).toEqual([true, false]);
    expect(eng.description).toBe("Repos and runbooks");
    // Rob (editor of novapay) sees engineering, not leadership.
    const robs = (await api("rob", "/spaces")).body.spaces.map((s: { path: string }) => s.path);
    expect(robs).toContain("novapay/engineering");
    expect(robs).not.toContain("novapay/leadership");
    // Sarah owns engineering through novapay: she can invite to it without a role of her own there.
    expect((await api("sarah", `/spaces/${encodeURIComponent("novapay/engineering")}/invites`, { method: "POST", body: { email: "ana@example.com", role: "reader" } })).status).toBe(200);
    expect((await api("rob", `/spaces/${encodeURIComponent("novapay/engineering")}/invites`, { method: "POST", body: { email: "x@example.com" } })).status).toBe(403);
    close();
  });

  it("lists only the spaces a person can see, with who is in them", async () => {
    const { api, close } = await setup();
    const of = async (user: string) => (await api(user, "/spaces")).body;
    expect((await of("sarah")).spaces.map((s: { path: string }) => s.path)).toEqual(["~", "novapay", "novapay/board"]);
    const rob = await of("rob");
    expect(rob.spaces.map((s: { path: string }) => s.path)).toEqual(["~", "novapay"]);
    expect(JSON.stringify(rob)).not.toMatch(/board/);
    close();
  });

  it("suggests personal items that look like the space's to its owners, never the family, and moves nothing by itself", async () => {
    const { cf, api, close } = await setup();
    await cf.callTool(conn("sarah", ["~"]), "remember", {
      entities: [{ handle: "n", type: "organization", label: "NovaPay Ltd" }, { handle: "l", type: "project", label: "Ledger" }, { handle: "g", type: "project", label: "Garden" }, { handle: "w", type: "topic", label: "Invoices" },
                 { handle: "p", type: "person", label: "Jonas" }, { handle: "s", type: "person", label: "Ida" }, { handle: "k", type: "person", label: "Kai" }, { handle: "h", type: "person", label: "Vera" }, { handle: "b", type: "person", label: "Omar" }],
      links: [{ from: "k", type: "Son_of", to: "me" }, { from: "me", type: "sister_in_law_of", to: "h" }, { from: "b", type: "business_partner_of", to: "me" }, { from: "l", type: "part_of", to: "n" }, { from: "p", type: "partner_of", to: "me" }, { from: "s", type: "sibling_of", to: "p" }, { from: "s", type: "works_at", to: "n" }],
      memories: [{ kind: "status", text: "Ledger is waiting for the audit.", about: ["l"] }, { kind: "fact", text: "The garden needs new soil.", about: ["g"] },
                 { kind: "preference", text: "Prefers short stand-ups.", about: ["me"] }, { kind: "fact", text: "Novapay invoices are paid within 30 days.", about: ["w"] },
                 { kind: "fact", text: "Ida got the NovaPay discount.", about: ["w", "s"] }, { kind: "fact", text: "The company picnic is in June.", about: ["g"] },
                 { kind: "fact", text: "Kai's school is next to NovaPay.", about: ["k"] }, { kind: "fact", text: "Vera applied at NovaPay.", about: ["h"] }, { kind: "fact", text: "Omar knows NovaPay well.", about: ["b"] }] });
    const r = await api("sarah", "/spaces/novapay/move-suggestions");
    expect(r.status).toBe(200);
    const texts = r.body.items.map((i: { text: string }) => i.text);
    expect(texts).toEqual(expect.arrayContaining(["NovaPay Ltd", "Ledger", "Ledger is waiting for the audit.", "Novapay invoices are paid within 30 days."]));
    expect(texts).not.toContain("Garden");
    expect(texts).not.toContain("The garden needs new soil.");
    expect(texts).not.toContain("Prefers short stand-ups.");
    expect(r.body.items.find((i: { text: string }) => i.text === "Ledger").reason).toBe("Linked to NovaPay Ltd");
    // Nobody asked to share the partner's sister, though she works there; and words of the space's description ("the
    // company …") pull nothing in.
    expect(texts).toContain("Omar knows NovaPay well.");
    for (const t of ["Jonas", "Ida", "Ida got the NovaPay discount.", "The company picnic is in June.", "Kai's school is next to NovaPay.", "Vera applied at NovaPay."]) expect(texts).not.toContain(t);
    // Owners only; never someone else's personal items.
    expect((await api("rob", "/spaces/novapay/move-suggestions")).status).toBe(403);
    expect((await api("eve", "/spaces/novapay/move-suggestions")).status).toBe(404);
    expect((await api("sarah", "/spaces/~/move-suggestions")).status).toBe(400);
    // A space inside it is for its own subject: what looks like the space around it is offered there, not here.
    createSharedSpace(cf, { path: "novapay/garden", owner: "sarah" });
    expect((await api("sarah", "/spaces/novapay%2Fgarden/move-suggestions")).body.items.map((i: { text: string }) => i.text).sort()).toEqual(["Garden", "The company picnic is in June.", "The garden needs new soil."]);
    // Nothing has moved. Without the person's confirmation, the bulk move waits in Review as one group.
    const ids = r.body.items.map((i: { id: string }) => i.id);
    expect(ids.every((id: string) => cf.store.get(id)!.space === cf.store.user("sarah")!.root_space)).toBe(true);
    const b = await api("sarah", "/bulk", { method: "POST", body: { ids, move_to: "novapay" } });
    expect(b.status).toBe(200);
    expect(b.body.moved.proposed).toBe(ids.length);
    expect(b.body.review_group).toBeTruthy();
    // Waiting moves aren't suggested again.
    expect((await api("sarah", "/spaces/novapay/move-suggestions")).body.items).toEqual([]);
    close();
  });
});
