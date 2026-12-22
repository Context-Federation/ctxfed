// Moving things by hand in the web app: one click, by a signed-in person who was told who will see them (spec §4.7.4,
// §8.1 "A move made by hand"), and taking it back. An AI tool can't do any of this.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { CF, type CFHooks } from "../src/cf.js";
import { addMember, addUser, createSharedSpace, inviteToSpace, setPassword } from "../src/hosted/accounts.js";
import { createHookKey } from "../src/hosted/hookkeys.js";
import { lookAtMove, moveNow } from "../src/hosted/moving.js";
import { pendingFor } from "../src/hosted/review.js";
import { createHostedApp } from "../src/hosted/server.js";
import { CFError, type Connection, type Memory } from "../src/types.js";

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
    const { cf, tool, api } = await world();
    const r = await tool("sarah", { entities: [{ handle: "a", type: "project", label: "Apollo", description: "Payments rewrite", aliases: ["Kite"] }, { handle: "d", type: "person", label: "Mihai" }],
      memories: [{ handle: "s", kind: "status", text: "Apollo launches in March.", about: ["a"] }, { handle: "g", kind: "fact", text: "Mihai helped with Apollo.", detail: "He was between jobs.", about: ["a", "d", "me"] },
                 { handle: "m", kind: "preference", text: "Likes Apollo's name.", about: ["me", "a"] }] });
    const ids = Object.fromEntries(r.structuredContent.created.filter((c: Sc) => c.handle).map((c: Sc) => [c.handle, c.id])) as Record<string, string>;
    const p = (await api("sarah", "/move/preview", { ids: [ids.g], offer: true })).body;
    expect(p.offers.map((o: Sc) => [o.label, o.ticked])).toEqual([["Apollo", true], ["Mihai", false]]);
    // Everything others would read is named: a project's description and other names, and the longer note no list shows.
    expect(p.subjects).toEqual([{ id: ids.a, label: "Apollo", description: "Payments rewrite", aliases: ["Kite"] }]);
    expect(p.notes).toEqual([{ text: "Mihai helped with Apollo.", detail: "He was between jobs." }]);
    expect(p.ids.sort()).toEqual([ids.g, ids.a].sort());
    // A project offers what is saved about it, with the words, unticked; what is mainly about the person stays out.
    const e = (await api("sarah", "/move/preview", { ids: [ids.a], offer: true })).body;
    expect(e.offers).toMatchObject([{ what: "memories", label: "Apollo", ticked: false }]);
    expect(e.offers[0].texts.sort()).toEqual(["Apollo launches in March.", "Mihai helped with Apollo."]);
    expect(e.ids).toEqual([ids.a]);
    // Taking something out of a shared space never suggests taking its project away from everybody as well.
    for (const id of [ids.a, ids.s]) { const l = lookAtMove(cf, "sarah", [id]); await moveNow(cf, "sarah", { ids: [id], move_to: "novapay", seen: l.spaces.find((s) => s.path === "novapay")!.seen }, [],
      async () => ((await cf.callTool({ ...agent("sarah"), client: "web" }, "remember", { bulk: [{ select: { ids: [id] }, move_to: "novapay" }] })) as unknown as { structuredContent: Sc }).structuredContent.bulk[0]); }
    expect(cf.store.get(ids.s)!.space).toBe(cf.store.get(ids.a)!.space);
    expect((await api("sarah", "/move/preview", { ids: [ids.s], offer: true })).body.offers).toEqual([]);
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
    const { api, write, look, move, undo, at } = await world();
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
    expect((await api("sarah", `/review/${rule}`, { action: "confirm" })).status).toBe(200);
    const back = await undo("bob", again.body.undo);
    expect(back.status).toBe(409);
    expect(back.body.message).toMatch(/^Nothing was moved\. Only an owner of novapay/);
    expect(at(rule)).toEqual({ space: "novapay", state: "confirmed", by: "sarah" });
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

  it("a product's limits still apply, and nothing half happens", async () => {
    let full = false;
    const { cf, write, move, at } = await world({ beforeTool: (_ctx, name) => { if (full && name === "remember") throw new CFError("limit_exceeded", "This space is full."); } } as CFHooks);
    const id = await write("sarah", "The launch is in March.");
    full = true;
    expect(await move("sarah", [id], "novapay")).toMatchObject({ status: 400, body: { message: "This space is full." } });
    expect(at(id).space).toBe("~");
    expect(cf.store.pendingMoves()).toEqual([]);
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

describe("an AI tool can't confirm a move", () => {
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
