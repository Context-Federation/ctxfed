import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { CF } from "../src/cf.js";
import { addMember, addUser, createSharedSpace, setPassword } from "../src/hosted/accounts.js";
import { primaryEmail } from "../src/hosted/signin.js";
import { createHostedApp } from "../src/hosted/server.js";

async function setup() {
  const cf = new CF();
  for (const [id, name] of [["sarah", "Sarah Chen"], ["rob", "Rob Diaz"]]) { addUser(cf, id, name); setPassword(cf, id, "correct horse battery staple"); }
  const c = (user: string) => ({ user, granted: ["~"], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "https://claude.ai/x" });
  await cf.callTool(c("sarah"), "remember", { entities: [{ handle: "a", type: "project", label: "Apollo" }],
    memories: [{ kind: "status", text: "Apollo launches in March.", about: ["a"] }, { kind: "preference", text: "Prefers Go for backend services." },
               { kind: "rule", text: "Always answer in British English." }] });
  await cf.callTool(c("rob"), "remember", { memories: [{ kind: "fact", text: "Rob's private fact." }] });
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  server.on("request", createHostedApp(cf, { baseUrl: new URL(base) }).app);
  const login = async (user: string) => (await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ user, password: "correct horse battery staple", return: "/app" }).toString() })).headers.get("set-cookie")!.split(";")[0];
  const sarah = await login("sarah"), rob = await login("rob");
  const api = async (cookie: string, path: string, init: { method?: string; body?: unknown; csrf?: string | false } = {}) => {
    const csrf = init.csrf === false ? undefined : init.csrf ?? ((await (await fetch(`${base}/api/v1/me`, { headers: { cookie } })).json()) as { csrf: string }).csrf;
    const r = await fetch(`${base}/api/v1${path}`, { method: init.method ?? "GET", headers: { cookie, "content-type": "application/json", ...(csrf ? { "x-csrf-token": csrf } : {}) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body) });
    return { status: r.status, body: await r.json() as Record<string, any> };
  };
  return { cf, base, sarah, rob, api, close: () => server.close() };
}

describe("web app API", () => {
  it("needs a session, and the CSRF header for changes", async () => {
    const { base, sarah, api, close } = await setup();
    expect((await fetch(`${base}/api/v1/me`)).status).toBe(401);
    const me = await api(sarah, "/me");
    expect(me.body.label).toBe("Sarah Chen");
    expect(me.body.counts.review).toBe(1);
    expect((await api(sarah, "/memories", { method: "POST", body: { kind: "fact", text: "x" }, csrf: false })).status).toBe(403);
    expect((await api(sarah, "/memories", { method: "POST", body: { kind: "fact", text: "x" }, csrf: "wrong-token-of-same-len" })).status).toBe(403);
    close();
  });

  it("lists, searches, edits (keeping history), ends and deletes only your own context", async () => {
    const { cf, sarah, rob, api, close } = await setup();
    const ctx = await api(sarah, "/context");
    expect(ctx.body.memories.map((m: { text: string }) => m.text)).toContain("Apollo launches in March.");
    expect(JSON.stringify(ctx.body)).not.toContain("Rob's private fact.");
    expect((await api(sarah, "/context?q=apollo")).body.memories).toHaveLength(1);
    const pref = ctx.body.memories.find((m: { kind: string }) => m.kind === "preference");

    // Rob can't touch Sarah's items (not found, as if they don't exist).
    expect((await api(rob, `/memories/${pref.id}`, { method: "PATCH", body: { text: "Hacked." } })).status).toBe(404);
    expect((await api(rob, `/items/${pref.id}/end`, { method: "POST" })).status).toBe(400);
    expect((await api(rob, `/items/${pref.id}`, { method: "DELETE" })).status).toBe(400);
    expect((await api(rob, "/review")).body.proposed).toHaveLength(0);

    const edited = await api(sarah, `/memories/${pref.id}`, { method: "PATCH", body: { text: "Prefers Rust for backend services." } });
    expect(edited.status).toBe(200);
    expect((cf.store.get(pref.id) as { valid_to: string | null }).valid_to).not.toBeNull();       // old version ended, not lost
    const after = (await api(sarah, "/context")).body.memories.map((m: { text: string }) => m.text);
    expect(after).toContain("Prefers Rust for backend services.");
    expect(after).not.toContain("Prefers Go for backend services.");

    const status = ctx.body.memories.find((m: { kind: string }) => m.kind === "status");
    expect((await api(sarah, `/items/${status.id}/end`, { method: "POST" })).status).toBe(200);
    expect((await api(sarah, "/context")).body.memories.map((m: { id: string }) => m.id)).not.toContain(status.id);

    const created = await api(sarah, "/memories", { method: "POST", body: { kind: "rule", text: "Never use emoji in commit messages." } });
    expect(created.status).toBe(201);
    expect((cf.store.get(created.body.id) as { state: string }).state).toBe("confirmed");             // written by the person: no review needed
    expect((await api(sarah, `/items/${created.body.id}`, { method: "DELETE" })).status).toBe(200);
    expect(cf.store.get(created.body.id)).toBeUndefined();

    expect((await api(sarah, "/memories", { method: "POST", body: { kind: "fact", text: "My token is ghp_" + "a".repeat(36) } })).status).toBe(400);
    close();
  });

  it("confirms and rejects in review, and serves the brief and graph", async () => {
    const { sarah, api, close } = await setup();
    const review = await api(sarah, "/review");
    const rule = review.body.proposed[0];
    expect(rule.text).toBe("Always answer in British English.");
    expect((await api(sarah, `/review/${rule.id}`, { method: "POST", body: { action: "confirm", seen: rule.seen } })).status).toBe(200);
    expect((await api(sarah, "/review")).body.proposed).toHaveLength(0);
    expect((await api(sarah, "/brief")).body.markdown).toContain("Always answer in British English.");
    expect((await api(sarah, "/graph")).body.nodes.length).toBeGreaterThan(1);
    close();
  });

  it("keeps a proposed rule as a preference instead", async () => {
    const { cf, sarah, api, close } = await setup();
    const rule = (await api(sarah, "/review")).body.proposed[0];
    const r = await api(sarah, `/review/${rule.id}`, { method: "POST", body: { action: "as_preference", seen: rule.seen } });
    expect(r.status).toBe(200);
    expect((await api(sarah, "/review")).body.proposed).toHaveLength(0);
    const pref = cf.store.get(r.body.id) as { kind: string; state: string; supersedes: string; text: string };
    expect(pref).toMatchObject({ kind: "preference", state: "confirmed", supersedes: rule.id, text: rule.text });
    expect((cf.store.get(rule.id) as { valid_to: string | null }).valid_to).not.toBeNull();
    close();
  });

  it("splits a memory that mixes subjects, changes what it's about, and shows its history", async () => {
    const { cf, sarah, rob, api, close } = await setup();
    await cf.callTool({ user: "sarah", granted: ["~"], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "t" }, "remember", {
      entities: [{ handle: "d", type: "person", label: "Dad" }, { handle: "s", type: "person", label: "Ana" }],
      memories: [{ kind: "status", text: "Gifts still open: a turntable cartridge for Dad, and perfume for Ana.", about: ["d", "s"] }] });
    const ctx = (await api(sarah, "/context")).body;
    const mixed = ctx.memories.find((m: { text: string }) => m.text.startsWith("Gifts still open"));
    const id = (l: string) => ctx.entities.find((e: { label: string }) => e.label === l).id;
    expect((await api(rob, `/memories/${mixed.id}/split`, { method: "POST", body: { parts: [{ text: "x" }, { text: "y" }] } })).status).toBe(404);
    const split = await api(sarah, `/memories/${mixed.id}/split`, { method: "POST", body: { parts: [
      { text: "Gift still open for Dad: a turntable cartridge.", about: [id("Dad")] }, { text: "Gift still open for Ana: perfume.", about: [id("Ana")] }] } });
    expect(split.status).toBe(200);
    const after = (await api(sarah, "/context")).body.memories as { id: string; text: string; about: { label: string }[] }[];
    expect(after.find((m) => m.text.startsWith("Gift still open for Dad"))!.about.map((a) => a.label)).toEqual(["Dad"]);
    expect(after.find((m) => m.text.startsWith("Gift still open for Ana"))!.about.map((a) => a.label)).toEqual(["Ana"]);
    expect(after.some((m) => m.text.startsWith("Gifts still open"))).toBe(false);
    const dadId = after.find((m) => m.text.startsWith("Gift still open for Dad"))!.id;
    const hist = (await api(sarah, `/memories/${dadId}/history`)).body.versions as { text: string; ended_at: string | null }[];
    expect(hist.map((v) => v.text)).toEqual(["Gift still open for Dad: a turntable cartridge.", "Gifts still open: a turntable cartridge for Dad, and perfume for Ana."]);
    expect(hist[1].ended_at).not.toBeNull();
    expect((await api(rob, `/memories/${dadId}/history`)).status).toBe(404);
    // Changing what it's about is a new version too.
    const moved = await api(sarah, `/memories/${dadId}`, { method: "PATCH", body: { about: [id("Ana")] } });
    expect((await api(sarah, `/memories/${moved.body.id}/history`)).body.versions).toHaveLength(3);
    close();
  });

  it("/app redirects to sign-in when signed out", async () => {
    const { base, close } = await setup();
    const r = await fetch(`${base}/app/context`, { redirect: "manual" });
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toContain("/login?return=%2Fapp%2Fcontext");
    close();
  });
});

describe("a product's plans", () => {
  it("one line about the plan is in /me for each person, and nothing at all without plans or when it can't be read", async () => {
    const { cf, sarah, api, close } = await setup();
    expect((await api(sarah, "/me")).body).not.toHaveProperty("plan");
    close();
    const server = createServer(); await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    server.on("request", createHostedApp(cf, { baseUrl: new URL(base), purge: false, appPlanFor: (u) => { if (u === "rob") throw new Error("the shop is closed"); return "Team, 2 of 3 seats used"; } }).app);
    const me = async (user: string) => {
      const cookie = (await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ user, password: "correct horse battery staple", return: "/app" }).toString() })).headers.get("set-cookie")!.split(";")[0];
      const r = await fetch(`${base}/api/v1/me`, { headers: { cookie } }); return { status: r.status, body: await r.json() as Record<string, unknown> };
    };
    expect((await me("sarah")).body.plan).toBe("Team, 2 of 3 seats used");
    const rob = await me("rob"); expect(rob.status).toBe(200); expect(rob.body).not.toHaveProperty("plan");       // the app must open all the same
    server.close();
  });
});

describe("self-hosted admin", () => {
  it("lists people, invites by email (reserving an account), removes invites; 404 for non-admins", async () => {
    const cf = new CF();
    for (const [id, name] of [["sarah", "Sarah Chen"], ["rob", "Rob Diaz"]]) { addUser(cf, id, name); setPassword(cf, id, "correct horse battery staple"); }
    const server = createServer(); await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    server.on("request", createHostedApp(cf, { baseUrl: new URL(base), purge: false, appIsAdmin: (u) => u === "sarah" }).app);
    const login = async (user: string) => (await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ user, password: "correct horse battery staple", return: "/app" }).toString() })).headers.get("set-cookie")!.split(";")[0];
    const call = async (cookie: string, path: string, method = "GET", body?: unknown) => {
      const csrf = ((await (await fetch(`${base}/api/v1/me`, { headers: { cookie } })).json()) as { csrf: string }).csrf;
      const r = await fetch(`${base}/api/v1${path}`, { method, headers: { cookie, "x-csrf-token": csrf, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
      return { status: r.status, body: await r.json() as Record<string, any> };
    };
    const sarah = await login("sarah"), rob = await login("rob");
    expect((await call(rob, "/admin")).status).toBe(404);
    const a = await call(sarah, "/admin");
    expect(a.body.users.map((u: { label: string }) => u.label).sort()).toEqual(["Rob Diaz", "Sarah Chen"]);
    expect((await call(sarah, "/admin/invites", "POST", { email: "Ana@Example.com" })).body.message).toContain("ana@example.com can now join");
    const b = await call(sarah, "/admin");
    expect(b.body.invites).toEqual([expect.objectContaining({ email: "ana@example.com" })]);
    expect(b.body.users).toHaveLength(2);                                                // the reserved account isn't listed as a person
    expect((await call(sarah, "/admin/invites", "POST", { email: "nope" })).status).toBe(400);
    expect((await call(sarah, "/admin/invites/ana%40example.com", "DELETE")).status).toBe(200);
    expect((await call(sarah, "/admin")).body.invites).toEqual([]);
    server.close();
  });
});

describe("security review", () => {
  it("an email the provider didn't verify is never used (so it can't make someone admin)", () => {
    const cf = new CF(); addUser(cf, "eve", "Eve");
    const add = (sub: string, email: string, verified: number) => cf.store.db.prepare("INSERT INTO identities (issuer, subject, user, email, verified, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("https://login.example", sub, "eve", email, verified, new Date().toISOString());
    add("1", "admin@example.com", 0);
    expect(primaryEmail(cf, "eve")).toBeUndefined();
    add("2", "eve@example.com", 1);
    expect(primaryEmail(cf, "eve")).toBe("eve@example.com");
  });

  it("owners change roles of members; they can't add people who never accepted an invite", async () => {
    const cf = new CF();
    for (const [id, name] of [["sarah", "Sarah Chen"], ["rob", "Rob Diaz"]]) { addUser(cf, id, name); setPassword(cf, id, "correct horse battery staple"); }
    createSharedSpace(cf, { path: "acme", owner: "sarah" });
    const server = createServer(); await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    server.on("request", createHostedApp(cf, { baseUrl: new URL(base), purge: false }).app);
    const cookie = (await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ user: "sarah", password: "correct horse battery staple", return: "/app" }).toString() })).headers.get("set-cookie")!.split(";")[0];
    const csrf = ((await (await fetch(`${base}/api/v1/me`, { headers: { cookie } })).json()) as { csrf: string }).csrf;
    for (const who of ["rob", "ghost"]) {
      const r = await fetch(`${base}/api/v1/spaces/acme/members/${who}`, { method: "PUT", headers: { cookie, "x-csrf-token": csrf, "content-type": "application/json" }, body: JSON.stringify({ role: "editor" }) });
      expect(r.status).toBe(404);
    }
    expect(cf.store.members().filter((m) => m.user !== "sarah")).toEqual([]);
    server.close();
  });

  it("moves and tags in bulk; a move others would see waits as one group, confirmed with some kept back", async () => {
    const { cf, sarah, rob, api, close } = await setup();
    createSharedSpace(cf, { path: "team", owner: "sarah" });
    const { addMember } = await import("../src/hosted/accounts.js");
    addMember(cf, "team", "rob", "reader");
    const ctx = (await api(sarah, "/context")).body;
    const ids = ctx.memories.filter((m: { kind: string }) => m.kind !== "rule").map((m: { id: string }) => m.id);
    const apollo = ctx.entities.find((e: { label: string }) => e.label === "Apollo").id;
    const tag = await api(sarah, "/bulk", { method: "POST", body: { ids, add_about: [apollo] } });
    expect(tag.body).toMatchObject({ matched: 2, retagged: 1 });   // the status is already about Apollo
    expect((await api(sarah, "/bulk", { method: "POST", body: { ids: [] } })).status).toBe(400);
    expect((await api(rob, "/bulk", { method: "POST", body: { ids, move_to: "~" } })).body).toMatchObject({ matched: 0, skipped: { by_code: { not_found: 2 } } });
    const move = await api(sarah, "/bulk", { method: "POST", body: { ids, move_to: "team" } });
    expect(move.body).toMatchObject({ matched: 2, moved: { done: 0, proposed: 2 } });
    const group = move.body.review_group as string;
    const review = (await api(sarah, "/review")).body;
    const ask = review.moves.find((m: { id: string }) => m.id === group);
    expect(ask).toMatchObject({ to: "team", by: null, more: { count: 1, names: ["Rob Diaz"] }, invited: 0 });
    expect(ask.items).toHaveLength(2);
    expect((await api(rob, `/review/${group}`, { method: "POST", body: { action: "confirm", seen: ask.seen } })).status).toBe(404);
    expect((await api(sarah, `/review/${group}`, { method: "POST", body: { action: "confirm", seen: ask.seen, except: [ask.items[0].move] } })).body)
      .toMatchObject({ ok: true, moved: { to: "team", moved: 1, memories: 1, stay: 1, stays: [{ id: ask.items[0].id }], undo: [{ ids: [ask.items[1].id], move_to: "~" }] } });
    const after = (await api(sarah, "/context")).body.memories.filter((m: { id: string }) => ids.includes(m.id)).map((m: { space: string }) => m.space).sort();
    expect(after).toEqual(["team", "~"]);
    const dossier = await api(sarah, `/dossier?topic=${encodeURIComponent("space:team")}`);
    expect(dossier.body.topic).toMatchObject({ kind: "space", space: "team" });
    const brief = await api(sarah, `/brief?focus=${encodeURIComponent("space:team")}`);
    expect(brief.body.markdown).toContain("## Focus: team");
    close();
  });
});

describe("editing a colleague's shared memory", () => {
  it("keeps who it's about, though the editor can't see that entry", async () => {
    const cf = new CF();
    addUser(cf, "ann", "Ann"); addUser(cf, "ben", "Ben"); setPassword(cf, "ben", "correct horse battery staple");
    createSharedSpace(cf, { path: "acme", owner: "ann" }); addMember(cf, "acme", "ben", "editor");
    await cf.callTool({ user: "ann", granted: ["~", "acme"], default_write_space: "acme", elicitation: false, trusted_for_rules: false, client: "t" }, "remember",
      { memories: [{ kind: "preference", text: "Prefers short stand-ups." }] });
    const all = () => cf.store.memories(cf.store.spaces().map((s) => s.id));
    const old = all()[0];
    expect(old.about).toEqual([cf.store.user("ann")!.me]);
    const server = createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    server.on("request", createHostedApp(cf, { baseUrl: new URL(base) }).app);
    const cookie = (await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "user=ben&password=correct+horse+battery+staple&return=/app" })).headers.get("set-cookie")!.split(";")[0];
    const csrf = ((await (await fetch(`${base}/api/v1/me`, { headers: { cookie } })).json()) as { csrf: string }).csrf;
    // What the page sends: the subjects it could show, which is none.
    const r = await fetch(`${base}/api/v1/memories/${old.id}`, { method: "PATCH", headers: { cookie, "x-csrf-token": csrf, "content-type": "application/json" }, body: JSON.stringify({ text: "Prefers short stand-ups, before ten.", about: [] }) });
    expect(r.status, await r.clone().text()).toBe(200);
    const now = cf.store.get(((await r.json()) as { id: string }).id) as { about: string[]; supersedes: string };
    expect(now.about).toEqual(old.about);
    expect(now.supersedes).toBe(old.id);
    server.close();
  });
});
