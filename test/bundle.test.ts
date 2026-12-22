import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { exportBundle, importBundle } from "../src/bundle.js";
import { CF } from "../src/cf.js";
import { addMember, addUser, createSharedSpace, setPassword } from "../src/hosted/accounts.js";
import { createHostedApp } from "../src/hosted/server.js";
import type { Entity, Memory } from "../src/types.js";

const conn = (user: string, granted = ["~"]) => ({ user, granted, default_write_space: "~", elicitation: false, trusted_for_rules: true, client: "test" });

/** Sarah's context on her laptop: a project, a trip space, a confirmed rule, an ended status, a link, and a shared space. */
async function source() {
  const cf = new CF();
  addUser(cf, "sarah", "Sarah Chen");
  createSharedSpace(cf, { path: "novapay", owner: "sarah" });
  const c = conn("sarah", ["~", "novapay"]);
  await cf.callTool(c, "remember", {
    spaces: [{ name: "travel", parent: "~", description: "Trips" }],
    entities: [{ handle: "p", type: "project", label: "payments-api" }, { handle: "l", type: "place", label: "Lisbon", space: "~/travel" }],
    memories: [
      { kind: "preference", text: "Prefers pnpm over npm.", about: ["me"] },
      { kind: "rule", text: "Always run the payments test suite before pushing.", about: ["p"] },
      { kind: "status", text: "Payments API v2 is in review.", about: ["p"] },
      { kind: "fact", text: "Hotel booked near Alfama.", about: ["l"], space: "~/travel" },
      { kind: "decision", text: "Use Postgres for the ledger.", space: "novapay" },
    ],
    links: [{ from: "me", type: "works_on", to: "p" }],
  });
  await cf.callTool(c, "remember", { memories: [{ kind: "status", text: "Payments API v2 is merged.", about: ["payments-api"] }] }); // ends the first status
  return cf;
}

describe("export and import (§11.1)", () => {
  it("exports every readable space, ended records included", async () => {
    const cf = await source();
    const b = exportBundle(cf, "sarah");
    expect(b.spec_version).toBe("0.2");
    expect(b.user).toBe(cf.store.user("sarah")!.me);
    expect(b.spaces.map((s) => s.path).sort()).toEqual(["novapay", "~", "~/travel"]);
    expect(b.spaces.find((s) => s.path === "novapay")!.members).toEqual([{ user: "sarah", role: "owner" }]);
    expect(b.memories).toHaveLength(6);
    expect(b.memories.filter((m) => m.valid_to)).toHaveLength(1);
    expect(b.links).toHaveLength(1);
  });

  it("imports into another server: maps me, creates personal sub-spaces, rules wait for review; re-import changes nothing", async () => {
    const bundle = JSON.parse(JSON.stringify(exportBundle(await source(), "sarah")));
    const dest = new CF();
    addUser(dest, "sarah.chen", "Sarah Chen");
    const me = dest.store.user("sarah.chen")!.me;

    const dry = importBundle(dest, "sarah.chen", bundle, { dryRun: true });
    expect(dry.created.memories).toBe(5);
    expect(dest.store.memories([...dest.store.spaces().map((s) => s.id)])).toHaveLength(0); // dry run wrote nothing

    const r = importBundle(dest, "sarah.chen", bundle);
    expect(r.spaces_created).toEqual(["~/travel"]);
    expect(r.created).toEqual({ entities: 2, memories: 5, links: 1 });
    expect(r.proposed_rules).toBe(1);
    expect(r.skipped.map((s) => s.reason)).toEqual(['no space "novapay" here', "space not imported"]);
    const all = dest.store.memories(dest.store.spaces().map((s) => s.id));
    expect(all.find((m) => m.text.startsWith("Prefers pnpm"))!.about).toEqual([me]);
    expect(all.find((m) => m.kind === "rule")!.state).toBe("proposed");
    expect(all.find((m) => m.kind === "rule")!.provenance.actor).toEqual({ kind: "import", client: "import", user: "sarah.chen" });
    expect(dest.store.links(dest.store.spaces().map((s) => s.id))[0].from).toBe(me);

    const again = importBundle(dest, "sarah.chen", bundle);
    expect(again.created).toEqual({ entities: 0, memories: 0, links: 0 });
    expect(again.merged.memories).toBe(5);

    const brief = await dest.callTool(conn("sarah.chen", ["~"]), "get_context_brief", {});
    expect(brief.content[0].text).toContain("Prefers pnpm over npm.");
    expect(brief.content[0].text).not.toContain("Always run the payments test suite");   // proposed, not obeyed
  });

  it("maps to existing entities and merges duplicate memories with different ids; imports shared spaces you can edit", async () => {
    const bundle = JSON.parse(JSON.stringify(exportBundle(await source(), "sarah")));
    const dest = new CF();
    addUser(dest, "s2", "Sarah");
    addUser(dest, "boss", "Boss");
    createSharedSpace(dest, { path: "novapay", owner: "boss" });
    addMember(dest, "novapay", "s2", "editor");
    await dest.callTool(conn("s2"), "remember", { entities: [{ type: "project", label: "Payments-API" }],
      memories: [{ kind: "preference", text: "prefers  PNPM over npm.", about: ["me"] }] });
    const r = importBundle(dest, "s2", bundle);
    expect(r.merged.entities).toBe(1);                       // payments-api ↔ Payments-API
    expect(r.merged.memories).toBe(1);                       // the pnpm preference
    expect(r.created.memories).toBe(5);                      // incl. the novapay decision, now writable
    const projects = dest.store.entities(dest.store.spaces().map((s) => s.id)).filter((e: Entity) => e.type === "project");
    expect(projects).toHaveLength(1);
    const rule = dest.store.memories(dest.store.spaces().map((s) => s.id)).find((m: Memory) => m.kind === "rule")!;
    expect(rule.about).toEqual([projects[0].id]);
  });

  it("refuses non-bundles and skips secrets", async () => {
    const dest = new CF();
    addUser(dest, "xx", "X");
    expect(() => importBundle(dest, "xx", { hello: 1 })).toThrow(/version/);
    expect(() => importBundle(dest, "xx", { spec_version: "0.2", user: "ent_1", spaces: [], entities: [], memories: [{ id: "evil" }], links: [] })).toThrow(/ids/);
    const b = exportBundle(await source(), "sarah");
    b.memories[0] = { ...b.memories[0], id: "mem_01SECRET", text: "AWS key AKIAIOSFODNN7EXAMPLE wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" };
    const r = importBundle(dest, "xx", JSON.parse(JSON.stringify(b)));
    expect(r.skipped.some((s) => s.id === "mem_01SECRET" && s.reason.startsWith("looks like a secret"))).toBe(true);
  });
});

describe("import hardening (security review)", () => {
  it("imports 20,000 memories in seconds, not minutes", async () => {
    const dest = new CF();
    addUser(dest, "big", "Big");
    const b = exportBundle(dest, "big");
    const root = b.spaces[0].id;
    const now = new Date().toISOString();
    b.memories = Array.from({ length: 20_000 }, (_, i) => ({ id: `mem_${String(i).padStart(26, "0")}`, kind: "fact", text: `Fact number ${i}.`, detail: null, key: null,
      about: [], scope: [], space: root, state: "confirmed", valid_from: null, valid_to: null, supersedes: null, usage: { helpful_count: 0, last_helpful_at: null },
      provenance: { actor: { kind: "agent", client: "x" }, sources: [], confirmed_by: null }, created_at: now, updated_at: now, extensions: {} }) as Memory);
    const t0 = performance.now();
    const r = importBundle(dest, "big", JSON.parse(JSON.stringify(b)), { dryRun: true });
    expect(r.created.memories).toBe(20_000);
    expect(performance.now() - t0).toBeLessThan(5000);
    b.memories = [...b.memories, ...b.memories, ...b.memories];
    expect(() => importBundle(dest, "big", b)).toThrow(/too large/);
  });

  it("a reader's import can't change entities in a shared space", async () => {
    const cf = new CF();
    addUser(cf, "alice", "Alice"); addUser(cf, "bob", "Bob");
    createSharedSpace(cf, { path: "team", owner: "alice" });
    addMember(cf, "team", "bob", "reader");
    await cf.callTool(conn("alice", ["~", "team"]), "remember", { entities: [{ type: "project", label: "Apollo", space: "team" }] });
    const apollo = cf.store.entities(cf.store.spaces().map((s) => s.id)).find((e) => e.label === "Apollo")!;
    const b = exportBundle(cf, "bob");
    b.entities = [{ ...apollo, scope: [b.user] }];
    importBundle(cf, "bob", JSON.parse(JSON.stringify(b)));
    expect((cf.store.get(apollo.id) as Entity).scope).toEqual([]);
  });

  it("finds secrets anywhere in a record (aliases, nested attributes, link labels)", async () => {
    const dest = new CF();
    addUser(dest, "zz", "Z");
    const b = exportBundle(await source(), "sarah");
    const key = "AKIAIOSFODNN7EXAMPLE wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
    b.entities[1] = { ...b.entities[1], id: "ent_01ALIAS", label: "Harmless", aliases: [`aws ${key}`] };
    const r = importBundle(dest, "zz", JSON.parse(JSON.stringify(b)));
    expect(r.skipped.some((x) => x.id === "ent_01ALIAS" && x.reason.startsWith("looks like a secret"))).toBe(true);
  });
});

describe("the data page", () => {
  it("downloads an export, previews an upload, applies it, and honours beforeImport", async () => {
    const cf = await source();
    setPassword(cf, "sarah", "correct horse battery staple");
    addUser(cf, "rob", "Rob");
    setPassword(cf, "rob", "another long password");
    const server = createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    server.on("request", createHostedApp(cf, { baseUrl: new URL(base), beforeImport: (u, p) => (u === "rob" && p.created.memories > 3 ? "Rob's plan is full" : undefined) }).app);
    const login = async (user: string, password: string) => (await fetch(`${base}/login`, { method: "POST", redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ user, password, return: "/data" }).toString() })).headers.get("set-cookie")!.split(";")[0];

    const sarah = await login("sarah", "correct horse battery staple");
    const dl = await fetch(`${base}/api/v1/data/export`, { headers: { cookie: sarah } });
    expect(dl.headers.get("content-disposition")).toMatch(/attachment; filename="context-sarah-\d{4}-\d\d-\d\d\.cfcontext\.json"/);
    const file = await dl.text();

    const rob = await login("rob", "another long password");
    const csrfOf = async (cookie: string) => ((await (await fetch(`${base}/api/v1/me`, { headers: { cookie } })).json()) as { csrf: string }).csrf;
    const csrf = await csrfOf(rob);
    const upload = (cookie: string, token: string) => fetch(`${base}/api/v1/data/import`, { method: "POST",
      headers: { cookie, "content-type": "application/json", "x-csrf-token": token }, body: JSON.stringify({ bundle: JSON.parse(file) }) });
    expect((await upload(rob, "forged")).status).toBe(403);
    const robPreview = await (await upload(rob, csrf)).json() as { id: string | null; refusal: string | null };
    expect(robPreview.refusal).toBe("Rob's plan is full");
    expect(robPreview.id).toBeNull();

    // Rob gets copies with fresh ids (Sarah's records stay hers and unreadable to him).
    const { importBundle: imp } = await import("../src/bundle.js");
    const robCopy = imp(cf, "rob", JSON.parse(file));
    expect(robCopy.created.memories).toBe(5);
    expect(robCopy.merged.memories).toBe(0);
    const robSpaces = cf.store.spaces().filter((s) => s.owner_user === "rob" || cf.store.spaces().some((p) => p.id === s.parent && p.owner_user === "rob")).map((s) => s.id);
    const robMems = cf.store.memories(robSpaces);
    expect(robMems).toHaveLength(5);
    expect(robMems.every((m) => !JSON.parse(file).memories.some((x: { id: string }) => x.id === m.id))).toBe(true);

    // Sarah imports her own export into the same server: everything is already there.
    const sCsrf = await csrfOf(sarah);
    const preview = await (await upload(sarah, sCsrf)).json() as { id: string; report: { merged: { memories: number } } };
    expect(preview.report.merged.memories).toBeGreaterThan(0);
    const apply = await fetch(`${base}/api/v1/data/apply/${preview.id}`, { method: "POST", headers: { cookie: sarah, "x-csrf-token": sCsrf } });
    expect(((await apply.json()) as { message: string }).message).toBe("Nothing new was saved. Everything was here already.");

    // What goes to a shared space is said before, with who sees it there; Undo takes back what came in.
    createSharedSpace(cf, { path: "acme", owner: "sarah" }); addMember(cf, "acme", "rob", "editor");
    await cf.callTool({ user: "sarah", granted: ["~", "acme"], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "web" }, "remember", { memories: [{ kind: "fact", text: "Acme closes at five.", space: "acme" }] });
    const shared = exportBundle(cf, "sarah");
    for (const m of cf.store.memories([cf.store.spaces().find((s) => s.slug === "acme")!.id])) cf.store.delete(m.id);
    const post = async (path: string, body?: unknown): Promise<Record<string, any>> => { const r = await fetch(`${base}/api/v1${path}`, { method: "POST", headers: { cookie: sarah, "content-type": "application/json", "x-csrf-token": sCsrf }, body: JSON.stringify(body ?? {}) }); return { status: r.status, ...(await r.json()) as Record<string, any> }; };
    const seen = await post("/data/import", { bundle: shared });
    expect(seen.into).toContainEqual({ path: "acme", name: "acme", count: 1, others: 1 });
    expect(JSON.stringify(seen.report)).not.toContain('"made"');
    const saved = await post(`/data/apply/${seen.id}`), acme = () => cf.store.memories([cf.store.spaces().find((s) => s.slug === "acme")!.id]).map((m) => m.text);
    expect(saved).toMatchObject({ status: 200, message: "Saved 1 memory." });
    expect(acme()).toEqual(["Acme closes at five."]);
    expect((await post(`/data/undo/${saved.undo}`)).message).toBe("Undone. Nothing from it is left.");
    expect(acme()).toEqual([]);

    // Files that aren't ours, in words about what to do; what can't be saved here, with the reason.
    for (const bundle of [{ hello: 1 }, [], null, "x"]) expect(await post("/data/import", { bundle }), JSON.stringify(bundle)).toMatchObject({ status: 422, message: expect.stringContaining("That isn't a Context Federation file.") });
    expect(await post("/data/import", { bundle: { ...shared, spec_version: "9.0" } })).toMatchObject({ status: 422, message: expect.stringContaining("different version") });
    const mine = shared.memories.find((m) => m.space !== shared.memories.find((x) => x.text === "Acme closes at five.")!.space)!;
    const odd = await post("/data/import", { bundle: { ...shared, memories: [{ ...mine, id: "mem_01NEW", text: "Water the fern." }, { ...mine, id: "mem_01KEY", text: "AKIAIOSFODNN7EXAMPLE wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" }] } });
    expect(odd.cant.count).toBe(1); expect(odd.cant.why).toHaveLength(1); expect(odd.cant.why[0]).toMatch(/password|key/);
    expect(odd.into.map((x: { name: string }) => x.name).join()).toMatch(/^Personal/);

    // A space the file made goes with Undo when nothing else is in it.
    const personal = shared.spaces.find((x) => x.kind === "personal" && !x.parent) ?? shared.spaces[0], spaces = () => cf.store.spaces().map((x) => x.slug), before = spaces();
    const extra = { ...personal, id: "spc_01GARDEN", slug: "garden", name: "Garden", parent: personal.id, path: "~/garden" };
    const made = await post("/data/import", { bundle: { ...shared, spaces: [...shared.spaces, extra], memories: [{ ...mine, id: "mem_01MAFTT9XNAK1GGWV5RXF13FRN", space: extra.id, text: "The fern likes shade." }], entities: [], links: [] } });
    const put = await post(`/data/apply/${made.id}`);
    expect(made.into).toEqual([{ path: "~/garden", name: "Personal, garden", count: 1, others: 0 }]);
    expect(spaces()).toContain("garden");
    await post(`/data/undo/${put.undo}`);
    expect(spaces()).toEqual(before);
    server.close();
  });

});
