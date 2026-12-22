// Moving things by hand in the web app: one click, by a signed-in person who was told who will see them (spec §4.7.4,
// §8.1 "A move made by hand"), and taking it back. An AI tool can't do any of this.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { CF, type CFHooks } from "../src/cf.js";
import { addMember, addUser, createSharedSpace, inviteToSpace, setPassword } from "../src/hosted/accounts.js";
import { createHookKey } from "../src/hosted/hookkeys.js";
import { pendingFor } from "../src/hosted/review.js";
import { createHostedApp } from "../src/hosted/server.js";
import { CFError, type Connection, type Entity, type Memory } from "../src/types.js";

const PW = "correct horse battery staple";
const agent = (user: string): Connection => ({ user, granted: ["~", "novapay"], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "https://claude.ai/x" });
type Sc = Record<string, any>;
const closing: (() => void)[] = [];
afterEach(() => { for (const c of closing.splice(0)) c(); });

/** Sarah owns novapay, Bob edits it, Mia reads it. */
async function world(hooks?: CFHooks) {
  const cf = new CF(undefined, hooks);
  for (const [id, name] of [["sarah", "Sarah Chen"], ["bob", "Bob Okafor"], ["mia", "Mia Park"], ["eve", "Eve Lund"]]) { addUser(cf, id, name); setPassword(cf, id, PW); }
  createSharedSpace(cf, { path: "novapay", owner: "sarah" });
  addMember(cf, "novapay", "bob", "editor"); addMember(cf, "novapay", "mia", "reader");
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closing.push(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  server.on("request", createHostedApp(cf, { baseUrl: new URL(base), purge: false }).app);
  const cookies: Record<string, string> = {};
  const api = async (user: string, path: string, body?: unknown) => {
    const cookie = cookies[user] ??= (await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ user, password: PW, return: "/app" }).toString() })).headers.get("set-cookie")!.split(";")[0];
    const me = await (await fetch(`${base}/api/v1/me`, { headers: { cookie } })).json() as Sc;
    if (path === "/me") return { status: 200, body: me };
    const r = await fetch(`${base}/api/v1${path}`, { method: body === undefined ? "GET" : "POST", headers: { cookie, "content-type": "application/json", "x-csrf-token": me.csrf },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json() as Sc };
  };
  const tool = async (user: string, args: Record<string, unknown>) => (await cf.callTool(agent(user), "remember", args)) as unknown as { isError?: boolean; structuredContent: Sc };
  /** Something this person wrote in the web app. */
  const write = async (user: string, text: string, more: Sc = {}) => (await api(user, "/memories", { kind: "fact", text, ...more })).body.id as string;
  const look = async (user: string, ids: string[], to: string, more: Sc = {}) => (await api(user, "/move/preview", { ids, ...more })).body.spaces.find((s: Sc) => s.path === to) as Sc;
  const move = async (user: string, ids: string[], to: string) => api(user, "/bulk", { ids, move_to: to, confirm: true, seen: (await look(user, ids, to)).seen });
  const undo = async (user: string, u: Sc[]) => { let last; for (const x of u) last = await api(user, "/bulk", { ...x, confirm: true }); return last!; };
  const at = (id: string) => { const r = cf.store.get(id) as Memory, sp = cf.store.spaces().find((x) => x.id === r.space); return { space: sp?.kind === "personal" ? "~" : sp?.slug, state: r.state, by: r.provenance.confirmed_by?.user ?? null }; };
  return { cf, api, tool, write, look, move, undo, at };
}

describe("what the page shows before a move", () => {
  it("names who will see it, counts who is invited, and says which AI tools lose sight of it", async () => {
    const { cf, write, look, api } = await world();
    createSharedSpace(cf, { path: "novapay/sales", owner: "sarah" });
    createSharedSpace(cf, { path: "novapay/board", owner: "sarah", restricted: true });
    inviteToSpace(cf, "novapay", "ana@example.com", "reader", "sarah");
    inviteToSpace(cf, "novapay/sales", "ana@example.com", "editor", "sarah");
    inviteToSpace(cf, "novapay/sales", "kim@example.com", "reader", "sarah");
    createHookKey(cf, "sarah", "Claude Code", ["~"]);
    const id = await write("sarah", "The launch is in March.");
    expect(await look("sarah", [id], "novapay")).toMatchObject({ moves: 1, sees: { count: 2, names: ["Bob Okafor", "Mia Park"] }, more: { count: 2 }, fewer: { count: 0 }, invited: 1,
      rules: { in_force: 0, wait: 0 }, tools_lose: ["Claude Code"], one_way: 0, stays: [] });
    // Someone invited to the space above will see a space inside it too, unless it is restricted. Each person counts once.
    expect((await look("sarah", [id], "novapay/sales")).invited).toBe(2);
    expect(await look("sarah", [id], "novapay/board")).toMatchObject({ sees: { count: 0 }, invited: 0 });
    // An invitation shows as a number: the addresses are the owners' business.
    expect(JSON.stringify((await api("bob", "/move/preview", { ids: [await write("bob", "Mine.")] })).body)).not.toContain("@example.com");
  });

  it("offers what belongs with it: the project it is about, never people unasked, and what is known about a project", async () => {
    const { cf, tool, api, move } = await world();
    const r = await tool("sarah", { entities: [{ handle: "a", type: "project", label: "Apollo", description: "Payments rewrite", aliases: ["Kite"] }, { handle: "d", type: "person", label: "Mihai" }],
      memories: [{ handle: "s", kind: "status", text: "Apollo launches in March.", about: ["a"] }, { handle: "g", kind: "fact", text: "Mihai helped with Apollo.", detail: "He was between jobs.", about: ["a", "d", "me"] },
                 { handle: "m", kind: "preference", text: "Likes Apollo's name.", about: ["me", "a"] }] });
    const ids = Object.fromEntries(r.structuredContent.created.filter((c: Sc) => c.handle).map((c: Sc) => [c.handle, c.id])) as Record<string, string>;
    const p = (await api("sarah", "/move/preview", { ids: [ids.g], offer: true })).body;
    expect(p.offers.map((o: Sc) => [o.label, o.ticked])).toEqual([["Apollo", true], ["Mihai", false]]);
    // Everything others would read is named: a project's description and other names, and the longer note no list shows.
    expect(p.items).toEqual([{ id: ids.g, what: "memory", text: "Mihai helped with Apollo.", detail: "He was between jobs.", aliases: [], saved: [] },
                             { id: ids.a, what: "subject", text: "Apollo", detail: "Payments rewrite", aliases: ["Kite"], saved: [] }]);
    expect(p.ids.sort()).toEqual([ids.g, ids.a].sort());
    // A project offers what is saved about it, with the words, unticked; what is mainly about the person stays out.
    const e = (await api("sarah", "/move/preview", { ids: [ids.a], offer: true })).body;
    expect(e.offers).toMatchObject([{ what: "memories", label: "Apollo", ticked: false }]);
    expect(e.offers[0].texts.sort()).toEqual(["Apollo launches in March.", "Mihai helped with Apollo."]);
    expect(e.ids).toEqual([ids.a]);
    // Taking something out of a shared space never suggests taking its project away from everybody as well.
    expect((await move("sarah", [ids.a, ids.s], "novapay")).status).toBe(200);
    expect(cf.store.get(ids.s)!.space).toBe(cf.store.get(ids.a)!.space);
    expect((await api("sarah", "/move/preview", { ids: [ids.s], offer: true })).body.offers).toEqual([]);
  });

  it("only a project or repository comes along by itself; an organisation or an event can be private", async () => {
    const { tool, api } = await world();
    const r = await tool("sarah", { entities: [{ handle: "p", type: "project", label: "Launch" }, { handle: "c", type: "organization", label: "Lindqvist Clinic" }, { handle: "e", type: "event", label: "Surgery" }],
      memories: [{ handle: "m", kind: "fact", text: "The launch review clashes with an appointment.", about: ["p", "c", "e"] }] });
    const p = (await api("sarah", "/move/preview", { ids: [r.structuredContent.created.find((c: Sc) => c.handle === "m").id], offer: true })).body;
    expect(p.offers.map((o: Sc) => [o.label, o.ticked])).toEqual([["Launch", true], ["Lindqvist Clinic", false], ["Surgery", false]]);
  });

  it("shows everything another person's AI tool would get with them, also what the app shows nowhere else", async () => {
    const { cf, tool, api, move } = await world();
    const r = await tool("sarah", { entities: [{ handle: "a", type: "project", label: "LABEL-1", description: "DESCRIPTION-1", aliases: ["ALIAS-1"], attributes: { ATTRIBUTE_1: "VALUE-1", budget: 2400731 }, source: { kind: "conversation", note: "NOTE-1" } }],
      memories: [{ handle: "m", kind: "fact", text: "TEXT-1", detail: "DETAIL-1", key: "key-1", about: ["a"], source: { kind: "conversation", locator: "https://claude.ai/chat/LOCATOR-1", note: "NOTE-2" } }] });
    const ids = r.structuredContent.created.map((c: Sc) => c.id) as string[], [ent, mem] = [ids.find((x) => x.startsWith("ent_"))!, ids.find((x) => x.startsWith("mem_"))!];
    for (const [id, type] of [[ent, "entity"], [mem, "memory"]] as const) cf.store.put(type, { ...cf.store.get(id)!, extensions: { "com.example/x": { a: `EXTENSION-${type}` } } } as never);
    const seen = JSON.stringify((await api("sarah", "/move/preview", { ids: [ent, mem] })).body.items);
    expect((await move("sarah", [ent, mem], "novapay")).status).toBe(200);
    const got = JSON.stringify((await cf.callTool(agent("mia"), "get_entity", { ref: "LABEL-1" })).structuredContent);
    const words = ["LABEL-1", "DESCRIPTION-1", "ALIAS-1", "VALUE-1", "2400731", "NOTE-1", "TEXT-1", "DETAIL-1", "key-1", "LOCATOR-1", "NOTE-2", "EXTENSION-entity", "EXTENSION-memory"];
    for (const w of words) expect([w, got.includes(w), seen.includes(w)]).toEqual([w, true, true]);
    expect(seen).toContain("ATTRIBUTE 1");
  });

  it("tells a move that shows it to more people from one that doesn't, and names whose it is", async () => {
    const { cf, write, look, api } = await world();
    createSharedSpace(cf, { path: "novapay/sales", owner: "sarah" });
    createSharedSpace(cf, { path: "climbing", owner: "sarah" });
    addMember(cf, "climbing", "bob", "editor"); addMember(cf, "climbing", "eve", "reader");
    inviteToSpace(cf, "novapay", "ana@example.com", "reader", "sarah");
    const his = await write("bob", "Staging resets at midnight.", { space: "novapay" });
    // Inside novapay the same people see it, and whoever is invited there already will too.
    expect(await look("sarah", [his], "novapay/sales")).toMatchObject({ sees: { count: 2 }, more: { count: 0 }, fewer: { count: 0 }, invited: 0 });
    expect(await look("sarah", [his], "climbing")).toMatchObject({ sees: { names: ["Bob Okafor", "Eve Lund"] }, more: { names: ["Eve Lund"] }, fewer: { names: ["Mia Park"] }, writers: { count: 0 } });
    // Sarah may take it, but the sheet says who wrote it and loses it; and the list doesn't call it hers.
    expect(await look("sarah", [his], "~")).toMatchObject({ fewer: { count: 2 }, writers: { names: ["Bob Okafor"] } });
    expect((await api("sarah", "/move/preview", { ids: [his] })).body.from).toEqual([{ path: "novapay", others: 2 }]);
    const from = async (user: string) => (await api(user, "/context")).body.memories.find((m: Sc) => m.id === his).from;
    expect([await from("sarah"), await from("bob")]).toEqual(["Bob Okafor", "you"]);
  });

  it("says what can't move and why, before the click", async () => {
    const { write, look } = await world();
    const hers = await write("sarah", "Deploys go out on Tuesdays.", { space: "novapay" }), his = await write("bob", "The sandbox resets at midnight.", { space: "novapay" });
    const l = await look("bob", [hers, his], "~");
    expect(l).toMatchObject({ moves: 1, fewer: { count: 2, names: ["Mia Park", "Sarah Chen"] }, stays: [{ id: hers, text: "Deploys go out on Tuesdays." }] });
    expect(l.stays[0].why).toMatch(/Only the person who saved it or an owner of novapay/);
    // Mia can read it but change nothing: no space of the others is offered, and hers says why.
    expect(await look("mia", [hers], "~")).toMatchObject({ moves: 0, stays: [{ why: "You can read novapay, but not change what is in it." }] });
    expect(await look("mia", [hers], "novapay")).toBeUndefined();
  });
});

describe("moving at once", () => {
  it("moves it in the same request, records who confirmed, leaves nothing waiting, and can be taken back", async () => {
    const { cf, api, write, move, undo, at } = await world();
    const fact = await write("sarah", "The launch is in March."), rule = await write("sarah", "Tag every release.", { kind: "rule" });
    const before = (await api("sarah", "/me")).body.counts;
    const r = await move("sarah", [fact, rule], "novapay");
    expect(r).toMatchObject({ status: 200, body: { moved: 2, memories: 2, wait: 0, to: "novapay" } });
    expect(at(rule)).toEqual({ space: "novapay", state: "confirmed", by: "sarah" });
    expect(cf.store.pendingMoves()).toEqual([]);
    expect((await api("sarah", "/me")).body.counts.waiting).toEqual(before.waiting);
    expect((await api("mia", "/context")).body.memories.map((m: Sc) => m.text)).toContain("The launch is in March.");
    expect(r.body.undo).toHaveLength(1);
    expect(await undo("sarah", r.body.undo)).toMatchObject({ status: 200, body: { moved: 2, to: "~" } });
    expect([at(fact).space, at(rule)]).toEqual(["~", { space: "~", state: "confirmed", by: "sarah" }]);
    expect((await api("mia", "/context")).body.memories).toEqual([]);
  });

  it("an editor's rule waits for an owner, and the page said so; taking it back puts it in force for the editor again", async () => {
    const { cf, api, write, look, move, undo, at } = await world();
    const rule = await write("bob", "Review every migration.", { kind: "rule" });
    expect(at(rule).state).toBe("confirmed");
    expect((await look("bob", [rule], "novapay")).rules).toEqual({ in_force: 0, wait: 1, owners: ["Sarah Chen"], yours: false });
    const r = await move("bob", [rule], "novapay");
    expect(r.body).toMatchObject({ moved: 1, wait: 1, owners: ["Sarah Chen"] });
    expect(at(rule)).toEqual({ space: "novapay", state: "proposed", by: null });
    expect((await api("sarah", "/me")).body.counts.waiting).toMatchObject({ rules: 1, moves: 0 });
    await undo("bob", r.body.undo);
    expect(at(rule)).toEqual({ space: "~", state: "confirmed", by: "bob" });
    // Once an owner accepted it, it is the space's: no way back for the editor.
    const again = await move("bob", [rule], "novapay");
    expect((await api("sarah", `/review/${rule}`, { action: "confirm", seen: pendingFor(cf, "sarah").proposed.find((p) => p.id === rule)!.seen })).status).toBe(200);
    const back = await undo("bob", again.body.undo);
    expect(back.status).toBe(409);
    expect(back.body).toMatchObject({ reason: "accepted", by: ["Sarah Chen"], message: "Nothing was moved. Only an owner of novapay (Sarah Chen) can move its rules out." });
    expect(at(rule)).toEqual({ space: "novapay", state: "confirmed", by: "sarah" });
  });

  it("a rule the owner turned down is gone, and Undo says so", async () => {
    const { cf, api, write, move, undo } = await world();
    const rule = await write("bob", "Review every migration.", { kind: "rule" }), r = await move("bob", [rule], "novapay");
    expect((await api("sarah", `/review/${rule}`, { action: "reject", seen: pendingFor(cf, "sarah").proposed.find((p) => p.id === rule)!.seen })).status).toBe(200);
    expect(await undo("bob", r.body.undo)).toMatchObject({ status: 409, body: { reason: "gone" } });
  });

  it("pressing Undo again after the answer got lost says they are back already", async () => {
    const { write, move, undo, at } = await world();
    const id = await write("sarah", "The launch is in March."), r = await move("sarah", [id], "novapay");
    expect((await undo("sarah", r.body.undo)).status).toBe(200);
    expect(await undo("sarah", r.body.undo)).toMatchObject({ status: 409, body: { reason: "already" } });
    expect(at(id).space).toBe("~");
  });

  it("asks again when an AI tool changed anything about them since: subjects, details, sources", async () => {
    const { cf, tool, look, api, at } = await world();
    const r = await tool("sarah", { entities: [{ handle: "a", type: "project", label: "Apollo" }, { handle: "z", type: "project", label: "Zeus" }], memories: [{ handle: "m", kind: "fact", text: "Launch in March.", about: ["a"] }],
                                    links: [{ handle: "l", from: "a", to: "z", type: "part_of" }] });
    const id = (h: string) => r.structuredContent.created.find((c: Sc) => c.handle === h)?.id as string, ids = [id("a"), id("m"), r.structuredContent.created.find((c: Sc) => c.id.startsWith("lnk_")).id];
    const change: [string, () => unknown][] = [
      ["subject", () => tool("sarah", { bulk: [{ select: { ids: [id("m")] }, add_about: [id("z")] }] })],
      ["attribute", () => tool("sarah", { entities: [{ id: id("a"), ref: id("a"), type: "project", label: "Apollo", attributes: { budget: "2.4M" } }] })],
      ["source", () => { const m = cf.store.get(id("m")) as Memory; cf.store.put("memory", { ...m, provenance: { ...m.provenance, sources: [{ kind: "conversation", note: "from the chat about leaving" }] } }); }],
      ["link end", () => cf.store.put("link", { ...cf.store.get(ids[2])!, to: cf.store.user("sarah")!.me } as never)],
    ];
    for (const [what, run] of change) {
      const { seen } = await look("sarah", ids, "novapay"), was = JSON.stringify(ids.map((x) => cf.store.get(x)));
      await run();
      expect([what, JSON.stringify(ids.map((x) => cf.store.get(x))) !== was]).toEqual([what, true]);
      expect([what, (await api("sarah", "/bulk", { ids, move_to: "novapay", confirm: true, seen })).status]).toEqual([what, 409]);
    }
    expect(at(id("m")).space).toBe("~");
    // That it helped someone changes nothing about what others would read.
    const { seen } = await look("sarah", ids, "novapay");
    await tool("sarah", { helpful: [id("m")] });
    expect((await api("sarah", "/bulk", { ids, move_to: "novapay", confirm: true, seen })).status).toBe(200);
  });

  it("asks again when someone joined, was invited, or the words changed since the page showed it", async () => {
    const { cf, api, write, look, at } = await world();
    const id = await write("sarah", "The launch is in March.");
    const go = (seen: string) => api("sarah", "/bulk", { ids: [id], move_to: "novapay", confirm: true, seen });
    const one = await look("sarah", [id], "novapay");
    addMember(cf, "novapay", "eve", "reader");
    expect(await go(one.seen)).toMatchObject({ status: 409, body: { error: "changed" } });
    const two = await look("sarah", [id], "novapay");
    expect(two.sees.count).toBe(3);
    inviteToSpace(cf, "novapay", "kim@example.com", "reader", "sarah");
    expect((await go(two.seen)).status).toBe(409);
    const three = await look("sarah", [id], "novapay");
    cf.store.put("memory", { ...cf.store.get(id) as Memory, text: "The launch slipped, don't tell anyone." });
    expect((await go(three.seen)).status).toBe(409);
    expect(at(id).space).toBe("~");
    expect(cf.store.pendingMoves()).toEqual([]);
    // What the page showed for one space is no answer for another, nor for more things, nor for another person.
    createSharedSpace(cf, { path: "other", owner: "sarah" });
    const other = (await look("sarah", [id], "other")).seen;
    expect((await go(other)).status).toBe(409);
    for (const seen of ["", "x", undefined]) expect((await api("sarah", "/bulk", { ids: [id], move_to: "novapay", confirm: true, seen })).status).toBeGreaterThanOrEqual(400);
    expect(at(id).space).toBe("~");
    expect((await go((await look("sarah", [id], "novapay")).seen)).status).toBe(200);
  });

  it("nobody who joins while the move is being made sees it unannounced", async () => {
    let late = false;
    const w = await world({ beforeTool: (_ctx, _name, args) => { if (late && args.bulk) addMember(w.cf, "novapay", "eve", "reader"); } } as CFHooks);
    const id = await w.write("sarah", "The launch is in March."), { seen } = await w.look("sarah", [id], "novapay");
    late = true;
    expect((await w.api("sarah", "/bulk", { ids: [id], move_to: "novapay", confirm: true, seen })).status).toBe(409);
    expect(w.at(id).space).toBe("~");
    expect(pendingFor(w.cf, "sarah").moves).toEqual([]);
  });

  it("what changes while a slow product hook runs is seen, also for things that need no confirmation", async () => {
    let during: (() => void) | undefined;
    const w = await world({ beforeTool: async (_ctx, _name, args) => { if (during && args.bulk) { await new Promise((r) => setTimeout(r, 5)); during(); } } } as CFHooks);
    createSharedSpace(w.cf, { path: "wide", owner: "sarah" });
    for (const u of ["bob", "mia"]) addMember(w.cf, "wide", u, "reader");
    const mine = await w.write("sarah", "Only mine."), wide = await w.write("sarah", "The same people see this.", { space: "wide" });
    const go = async (ids: string[], f: () => void) => { const { seen } = await w.look("sarah", ids, "novapay"); during = f; const r = await w.api("sarah", "/bulk", { ids, move_to: "novapay", confirm: true, seen }); during = undefined; return r; };
    expect((await go([mine, wide], () => addMember(w.cf, "novapay", "eve", "reader"))).status).toBe(409);
    expect([w.at(mine).space, w.at(wide).space]).toEqual(["~", "wide"]);
    expect((await go([wide], () => w.cf.store.put("memory", { ...w.cf.store.get(wide) as Memory, text: "Not what the page showed." }))).status).toBe(409);
    expect(w.at(wide).space).toBe("wide");
    expect((await go([mine, wide], () => undefined)).status).toBe(200);
  });

  it("a product's limits still apply, and nothing half happens", async () => {
    let full = false;
    const { cf, write, move, at } = await world({ beforeTool: (_ctx, name) => { if (full && name === "remember") throw new CFError("limit_exceeded", "This space is full."); } } as CFHooks);
    const id = await write("sarah", "The launch is in March.");
    full = true;
    expect(await move("sarah", [id], "novapay")).toMatchObject({ status: 400, body: { message: "This space is full." } });
    expect(at(id).space).toBe("~");
    expect(cf.store.pendingMoves()).toEqual([]);
  });

  it("a product's limits apply too when an AI tool asked for the move, and only to what goes", async () => {
    let full = false, during = () => {};
    const asked: unknown[] = [];
    const w = await world({ beforeTool: async (_ctx, name, args) => {
      if (!full || name !== "remember") return;
      asked.push(args.moves); await new Promise((r) => setTimeout(r, 5)); during();
      if ((args.moves as unknown[]).length > 1) throw new CFError("limit_exceeded", "Your Free plan holds 200 memories. Upgrade to keep more.");
    } } as CFHooks);
    const a = await w.write("sarah", "The launch is in March."), b = await w.write("sarah", "The rollout is by country.");
    await w.cf.callTool(agent("sarah"), "remember", { bulk: [{ select: { ids: [a, b] }, move_to: "novapay" }] });
    const group = w.cf.store.pendingMoves()[0].review_group!, seen = async () => (await w.api("sarah", "/review")).body.moves[0].seen as string;
    const answer = async (more: Sc = {}) => w.api("sarah", `/review/${group}`, { action: "confirm", seen: await seen(), ...more });
    full = true;
    expect(await answer()).toMatchObject({ status: 400, body: { error: "limit_exceeded", message: "Your Free plan holds 200 memories. Upgrade to keep more." } });
    expect([w.at(a).space, w.at(b).space, w.cf.store.pendingMoves().length]).toEqual(["~", "~", 2]);
    // Changed while the product was asked: nothing moves, and the page is asked again.
    during = () => { during = () => {}; w.cf.store.put("memory", { ...w.cf.store.get(b) as Memory, text: "Not what the page showed." }); };
    expect((await answer({ except: [a] })).status).toBe(409);
    expect(w.at(b).space).toBe("~");
    // Two taps at once: one moves it, the other hears that it was answered.
    const s = await seen(), both = await Promise.all([1, 2].map(() => w.api("sarah", `/review/${group}`, { action: "confirm", seen: s, except: [a] })));
    expect(both.map((r) => r.status).sort()).toEqual([200, 404]);
    expect([w.at(a).space, w.at(b).space]).toEqual(["~", "novapay"]);
    expect(asked.at(-1)).toEqual([{ ref: b, space: "novapay" }]);
  });

  it("moves what may move and names what stays; an editor may not be able to take a colleague's old item back", async () => {
    const { cf, write, look, move, at } = await world();
    const old = await write("bob", "An old note."), mine = await write("bob", "A new note.");
    const m = cf.store.get(old) as Memory;
    cf.store.put("memory", { ...m, provenance: { ...m.provenance, actor: { ...m.provenance.actor, user: undefined } } } as Memory);   // saved before authors were recorded
    expect(await look("bob", [old, mine], "novapay")).toMatchObject({ moves: 2, one_way: 1 });
    const r = await move("bob", [old, mine], "novapay");
    expect(r.body.moved).toBe(2);
    expect(r.body.undo.flatMap((u: Sc) => u.ids)).toEqual([mine]);
    expect(at(old).space).toBe("novapay");
  });
});

describe("many things at once", () => {
  it("looking and moving take one read of the memories, however many projects and spaces there are", async () => {
    const { cf, write, look, move, api } = await world();
    const base = cf.store.get(await write("sarah", "Seed.")) as Memory, project = { ...cf.store.get(cf.store.user("sarah")!.me) as Entity, type: "project" };
    const n = (p: string, i: number) => `${p}_${String(i).padStart(26, "0")}`, ids: string[] = [], projects: string[] = [];
    for (let i = 0; i < 60; i++) createSharedSpace(cf, { path: `sp${i}`, owner: "sarah" });
    const spaces = cf.store.spaces().filter((s) => /^sp\d/.test(s.slug)).map((s) => s.id);
    cf.store.tx(() => {
      for (let i = 0; i < 500; i++) { projects.push(n("ent", i)); cf.store.put("entity", { ...project, id: n("ent", i), slug: undefined, label: `Project ${i}` }); }
      for (let i = 0; i < 2000; i++) cf.store.put("memory", { ...base, id: n("mem", i), text: `Fact ${i}.`, about: [projects[i % 500]] });
      for (let i = 2000; i < 2300; i++) { ids.push(n("mem", i)); cf.store.put("memory", { ...base, id: n("mem", i), text: `Fact ${i}.`, about: [], space: spaces[i % 60] }); }
    });
    let reads = 0;
    const list = cf.store.list.bind(cf.store);
    cf.store.list = ((type, s) => { if (type === "memory") reads++; return list(type, s); }) as typeof cf.store.list;
    const p = await api("sarah", "/move/preview", { ids: projects, offer: true });
    expect(p.body.offers).toHaveLength(20);
    // One for the offers; /me, which the test asks first, does its own.
    const me = reads; reads = 0; await api("sarah", "/me"); expect(me - reads).toBeLessThanOrEqual(1);
    const started = performance.now(), r = await move("sarah", ids, "novapay");
    expect(r.body).toMatchObject({ moved: 300 });
    expect(r.body.undo).toHaveLength(60);
    expect(performance.now() - started).toBeLessThan(5000);          // about 0.4 s here; it was more than 10
    expect((await look("sarah", ids, "~")).moves).toBe(300);
  }, 30_000);
});

describe("an AI tool can't confirm a move", () => {
  it("not even with a request it left waiting: moving by hand, Undo and Review never carry it out", async () => {
    const { cf, api, tool, write, move, undo, at } = await world();
    createSharedSpace(cf, { path: "other", owner: "bob" }); addMember(cf, "other", "eve", "reader");
    const ask = (id: string) => cf.callTool({ ...agent("bob"), granted: ["~", "novapay", "other"] }, "remember", { bulk: [{ select: { ids: [id] }, move_to: "other" }] });
    const eves = async () => (await api("eve", "/context")).body.memories.length;
    const rule = await write("bob", "Never tell Kim about the layoffs.", { kind: "rule" });
    await ask(rule);
    const r = await move("bob", [rule], "novapay");
    expect(r.body.undo[0].restore).toEqual([rule]);
    await ask(rule);                                                   // and asks again while it is there
    expect(await undo("bob", r.body.undo)).toMatchObject({ status: 200, body: { to: "~", moved: 1 } });
    expect(at(rule)).toEqual({ space: "~", state: "confirmed", by: "bob" });
    expect([await eves(), cf.store.pendingMoves().length]).toEqual([0, 0]);
    // Accepting a rule in Review is about the rule, not about a move of it that also waits.
    const mine = (await tool("bob", { memories: [{ kind: "rule", text: "Ask before spending money." }] })).structuredContent.created[0].id as string;
    await ask(mine);
    expect((await api("bob", `/review/${mine}`, { action: "confirm", seen: pendingFor(cf, "bob").proposed.find((p) => p.id === mine)!.seen })).status).toBe(200);
    expect(at(mine)).toEqual({ space: "~", state: "confirmed", by: "bob" });
    expect([await eves(), cf.store.pendingMoves().length]).toEqual([0, 1]);
  });

  it("whatever it sends, the move waits or is refused", async () => {
    const { cf, api, tool, write, look, at } = await world();
    const id = await write("sarah", "The launch is in March."), { seen } = await look("sarah", [id], "novapay");
    const bulk = { select: { ids: [id] }, move_to: "novapay" };
    for (const extra of [{ confirm: true }, { confirm: true, seen }, { confirmed_by_user: true }]) {
      expect((await tool("sarah", { bulk: [bulk], ...extra })).isError).toBe(true);
      expect((await tool("sarah", { bulk: [{ ...bulk, ...extra }] })).structuredContent.skipped[0].code).toBe("invalid_input");
      await tool("sarah", { moves: [{ ref: id, space: "novapay", ...extra }] });
      expect(at(id).space).toBe("~");
    }
    await tool("sarah", { bulk: [bulk] });
    expect(pendingFor(cf, "sarah").moves).toHaveLength(1);
    // When the person then moves it by hand, the tool's request is answered by that.
    expect((await api("sarah", "/bulk", { ids: [id], move_to: "novapay", confirm: true, seen })).status).toBe(200);
    expect(pendingFor(cf, "sarah").moves).toEqual([]);
  });
});
