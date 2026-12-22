// Nothing is lost (spec §7.5, §8.1 "Bringing a memory back"): Undo after an end or an edit, "Bring it back" and "Use this
// version", by a signed-in person who was told what else happens. An AI tool can't do any of this.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { Access } from "../src/access.js";
import { CF, type CFHooks } from "../src/cf.js";
import { addMember, addUser, createSharedSpace, setPassword } from "../src/hosted/accounts.js";
import { createHostedApp } from "../src/hosted/server.js";
import { Policy } from "../src/policy.js";
import { CFError, type Connection, type Memory } from "../src/types.js";

const PW = "correct horse battery staple";
type Sc = Record<string, any>;
const agent = (user: string): Connection => ({ user, granted: ["~", "novapay"], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "https://claude.ai/x" });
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
  const signed: Record<string, { cookie: string; csrf: string }> = {};
  const api = async (user: string, path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
    if (!signed[user]) {
      const cookie = (await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ user, password: PW, return: "/app" }).toString() })).headers.get("set-cookie")!.split(";")[0];
      signed[user] = { cookie, csrf: (await (await fetch(`${base}/api/v1/me`, { headers: { cookie } })).json() as Sc).csrf };
    }
    const r = await fetch(`${base}/api/v1${path}`, { method, headers: { cookie: signed[user].cookie, "content-type": "application/json", "x-csrf-token": signed[user].csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json() as Sc };
  };
  const write = async (user: string, text: string, more: Sc = {}) => (await api(user, "/memories", { kind: "fact", text, ...more })).body.id as string;
  const end = async (user: string, id: string) => (await api(user, `/items/${id}/end`, {})).body;
  const undo = (user: string, u: Sc) => (u.end ? api(user, `/items/${u.end}/end`, {}) : api(user, `/memories/${u.back}/reopen`, { over: u.over, seen: u.seen }));
  const history = async (user: string, id: string) => (await api(user, `/memories/${id}/history`)).body;
  /** "Bring it back" from History, with what the page shows for it. */
  const back = async (user: string, id: string) => { const b = (await history(user, id)).versions[0]; return { shown: b.back as Sc | undefined, why: b.why as string | undefined, r: await api(user, `/memories/${id}/reopen`, { seen: b.back?.seen ?? "" }) }; };
  const mem = (id: string) => cf.store.get(id) as Memory;
  const inForce = () => cf.store.memories(cf.store.spaces().map((s) => s.id)).filter((m) => !m.valid_to && m.state === "confirmed").map((m) => m.text).sort();
  const brief = async (user: string) => ((await cf.callTool(agent(user), "get_context_brief", {})) as Sc).structuredContent.markdown as string;
  return { cf, api, write, end, undo, history, back, mem, inForce, brief };
}

describe("Undo", () => {
  it("after an end: it is back as it was, with the end date of its own, and AI tools read it again", async () => {
    const { cf, write, end, undo, mem, brief, api } = await world();
    const id = await write("sarah", "Vegetarian.", { kind: "preference" });
    cf.store.put("memory", { ...mem(id), detail: "Since 2019.", valid_to: "2999-01-01T00:00:00.000Z" });
    const e = await end("sarah", id);
    expect(await brief("sarah")).not.toContain("Vegetarian.");
    const r = await undo("sarah", e.undo);
    expect(r).toMatchObject({ status: 200, body: { id, state: "confirmed", undo: { end: id } } });
    expect(mem(id)).toMatchObject({ text: "Vegetarian.", detail: "Since 2019.", valid_to: "2999-01-01T00:00:00.000Z", supersedes: null });
    expect(await brief("sarah")).toContain("Vegetarian.");
    // The second tap of a double tap changes nothing.
    const before = JSON.stringify(mem(id)), twice = await undo("sarah", e.undo);
    expect(twice).toMatchObject({ status: 409, body: { error: "already" } });
    expect(JSON.stringify(mem(id))).toBe(before);
    // History keeps that it was brought back, and by whom.
    const ev = (await api("sarah", "/timeline")).body.events.filter((x: Sc) => x.record.id === id);
    expect(ev.map((x: Sc) => x.type).sort()).toEqual(["added", "back"]);
    expect(ev.find((x: Sc) => x.type === "back").by).toBe("you");
  });

  it("two taps at the same moment bring it back once", async () => {
    const { write, end, undo, api } = await world();
    const id = await write("sarah", "Likes tea."), e = await end("sarah", id);
    const both = await Promise.all([undo("sarah", e.undo), undo("sarah", e.undo)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const p = (await api("sarah", `/memories/${id}`, { text: "Likes coffee." }, "PATCH")).body;
    const two = await Promise.all([undo("sarah", p.undo), undo("sarah", p.undo)]);
    expect(two.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await api("sarah", "/context")).body.memories.map((m: Sc) => m.text)).toEqual(["Likes tea."]);
  });

  it("after an edit: the earlier words are a new version, and every version stays in the history", async () => {
    const { cf, write, api, undo, mem, history, inForce } = await world();
    const id = await write("sarah", "Deploys on Tuesdays.");
    cf.store.put("memory", { ...mem(id), key: "deploys", detail: "Because of support hours." });
    const p = (await api("sarah", `/memories/${id}`, { text: "Deploys on Fridays." }, "PATCH")).body;
    expect(mem(p.id)).toMatchObject({ detail: "Because of support hours.", key: "deploys" });         // an edit keeps what it doesn't touch
    const r = await undo("sarah", p.undo);
    expect(r.status).toBe(200);
    expect(r.body.id).not.toBe(id);
    expect(mem(r.body.id)).toMatchObject({ text: "Deploys on Tuesdays.", detail: "Because of support hours.", key: "deploys", supersedes: p.id, valid_to: null });
    expect(mem(id).valid_to).toBeTruthy();
    expect((await history("sarah", r.body.id)).versions.map((v: Sc) => v.text)).toEqual(["Deploys on Tuesdays.", "Deploys on Fridays.", "Deploys on Tuesdays."]);
    expect(inForce()).toEqual(["Deploys on Tuesdays."]);
    // And back again, the same way.
    expect((await undo("sarah", r.body.undo)).status).toBe(200);
    expect(inForce()).toEqual(["Deploys on Fridays."]);
  });

  it("changes nothing when something newer came in between", async () => {
    const { write, api, end, undo, inForce } = await world();
    const id = await write("sarah", "Desk 4.");
    const first = (await api("sarah", `/memories/${id}`, { text: "Desk 5." }, "PATCH")).body;
    await api("sarah", `/memories/${first.id}`, { text: "Desk 6." }, "PATCH");
    expect(await undo("sarah", first.undo)).toMatchObject({ status: 409, body: { error: "changed", message: expect.stringMatching(/nothing was done/) } });
    expect(inForce()).toEqual(["Desk 6."]);
    const other = await write("sarah", "Plays chess."), e = await end("sarah", other);
    await write("sarah", "Plays chess.");
    expect(await undo("sarah", e.undo)).toMatchObject({ status: 409, body: { error: "already", message: "The same memory is there already." } });
    expect(inForce()).toEqual(["Desk 6.", "Plays chess."]);
  });

  it("an editor's suggestion to change a shared rule is taken back; the rule was in force all along", async () => {
    const { write, api, undo, mem, inForce } = await world();
    const rule = await write("sarah", "Two reviewers.", { kind: "rule", space: "novapay" });
    const p = (await api("bob", `/memories/${rule}`, { text: "One reviewer." }, "PATCH")).body;
    expect(p).toMatchObject({ state: "proposed", undo: { end: p.id } });
    expect((await undo("bob", p.undo)).status).toBe(200);
    expect(mem(p.id)).toMatchObject({ state: "proposed", valid_to: expect.any(String) });
    expect(inForce()).toEqual(["Two reviewers."]);
    expect((await api("sarah", "/review")).body.proposed).toEqual([]);
  });

  it("deleting is final: no way back", async () => {
    const { write, api, end } = await world();
    const id = await write("sarah", "A secret plan."), e = await end("sarah", id);
    expect((await api("sarah", `/items/${id}`, undefined, "DELETE")).body).toEqual({ ok: true });
    expect(await api("sarah", `/memories/${id}/reopen`, { seen: e.undo.seen })).toMatchObject({ status: 404, body: { message: "That memory is gone." } });
  });
});

describe("Bring it back, in a shared space", () => {
  it("a rule an owner ended: an editor makes a suggestion, and the owner's yes puts it in force", async () => {
    const { write, end, back, mem, inForce, api, brief } = await world();
    const rule = await write("sarah", "Never deploy on Fridays.", { kind: "rule", space: "novapay" });
    await end("sarah", rule);
    const { shown, r } = await back("bob", rule);
    expect(shown).toMatchObject({ waits: true, owners: ["Sarah Chen"], ends: [], to: "novapay" });
    expect(r).toMatchObject({ status: 200, body: { state: "proposed" } });
    expect(r.body.id).not.toBe(rule);
    expect(mem(rule).valid_to).toBeTruthy();
    expect(inForce()).toEqual([]);
    expect(await brief("mia")).not.toContain("Never deploy on Fridays.");
    // Dismissed, the ended rule is still there to bring back.
    const [p] = (await api("sarah", "/review")).body.proposed;
    expect(p).toMatchObject({ id: r.body.id, text: "Never deploy on Fridays.", by: "Bob Okafor" });
    await api("sarah", `/review/${p.id}`, { action: "reject", seen: p.seen });
    expect(mem(rule).text).toBe("Never deploy on Fridays.");
    const again = (await back("bob", rule)).r.body, [q] = (await api("sarah", "/review")).body.proposed;
    expect((await api("sarah", `/review/${q.id}`, { action: "confirm", seen: q.seen })).status).toBe(200);
    expect(mem(again.id).provenance.confirmed_by?.user).toBe("sarah");
    expect(inForce()).toEqual(["Never deploy on Fridays."]);
  });

  it("an owner's own click puts the rule back in force, and says who did", async () => {
    const { cf, write, end, back, mem, inForce } = await world();
    const rule = await write("sarah", "Two reviewers.", { kind: "rule", space: "novapay" });
    await end("sarah", rule);
    cf.store.setMember(mem(rule).space, "bob", "owner");
    expect((await back("bob", rule)).r).toMatchObject({ status: 200, body: { id: rule, state: "confirmed", waits: false } });
    expect(mem(rule).provenance.confirmed_by).toMatchObject({ kind: "human", user: "bob" });
    expect(inForce()).toEqual(["Two reviewers."]);
  });

  it("what a page showed before a role changed no longer counts", async () => {
    const { cf, write, end, mem, inForce, history, api } = await world();
    const rule = await write("sarah", "Two reviewers.", { kind: "rule", space: "novapay" });
    cf.store.setMember(mem(rule).space, "bob", "owner");
    await end("sarah", rule);
    const { seen } = (await history("bob", rule)).versions[0].back;
    cf.store.setMember(mem(rule).space, "bob", "editor");
    expect(await api("bob", `/memories/${rule}/reopen`, { seen })).toMatchObject({ status: 409, body: { error: "changed" } });
    cf.store.setMember(mem(rule).space, "bob", "reader");
    expect(await api("bob", `/memories/${rule}/reopen`, { seen })).toMatchObject({ status: 403 });
    expect(inForce()).toEqual([]);
  });

  it("a suggestion taken back can be made again, and still waits", async () => {
    const { write, end, undo, mem, api } = await world();
    const id = await write("bob", "Squash commits.", { kind: "rule", space: "novapay" });
    expect(mem(id).state).toBe("proposed");
    const e = await end("bob", id);
    expect((await undo("bob", e.undo)).body).toMatchObject({ id, state: "proposed", waits: true });
    expect((await api("sarah", "/review")).body.proposed.map((p: Sc) => p.id)).toEqual([id]);
  });

  it("people who can only read see it in History, without the button", async () => {
    const { write, end, api, history } = await world();
    const id = await write("bob", "The office is closed in July.", { space: "novapay" });
    await end("bob", id);
    const row = async (user: string) => (await api(user, "/timeline")).body.events.find((x: Sc) => x.type === "ended");
    expect((await row("bob")).back).toEqual({ seen: expect.any(String), ask: false });
    expect(await row("mia")).toMatchObject({ record: { text: "The office is closed in July.", current: false } });
    expect((await row("mia")).back).toBeUndefined();
    expect((await history("mia", id)).versions[0].back).toBeUndefined();
    expect((await api("eve", `/memories/${id}/history`)).status).toBe(404);
  });
});

describe("something newer is there", () => {
  it("a status that took its place is named first, and ends", async () => {
    const { cf, api, write, end, back, history, inForce, mem } = await world();
    const e = (await cf.callTool({ ...agent("sarah"), client: "web" }, "remember", { entities: [{ handle: "k", type: "project", label: "Kitchen" }] })) as Sc, about = [e.structuredContent.created[0].id];
    const s1 = await write("sarah", "Kitchen: cabinets ordered.", { kind: "status", about });
    await end("sarah", s1);
    const { seen } = (await history("sarah", s1)).versions[0].back;
    const s2 = await write("sarah", "Kitchen: done.", { kind: "status", about });
    // The page from before says nothing about the new one: nothing happens.
    expect(await api("sarah", `/memories/${s1}/reopen`, { seen })).toMatchObject({ status: 409, body: { error: "changed" } });
    expect((await api("sarah", "/timeline")).body.events.find((x: Sc) => x.type === "ended").back.ask).toBe(true);
    const { shown, r } = await back("sarah", s1);
    expect(shown!.ends).toEqual([{ id: s2, text: "Kitchen: done." }]);
    expect(mem(r.body.id)).toMatchObject({ text: "Kitchen: cabinets ordered.", supersedes: s2, about });
    expect(inForce()).toEqual(["Kitchen: cabinets ordered."]);
    await api("sarah", `/memories/${r.body.undo.back}/reopen`, r.body.undo);
    expect(inForce()).toEqual(["Kitchen: done."]);
  });

  it("an earlier version opened by itself says what replaced it; two never stand next to each other", async () => {
    const { api, write, history, back, inForce } = await world();
    const a = await write("sarah", "Works at Northwind."), b = (await api("sarah", `/memories/${a}`, { text: "Works at NovaPay." }, "PATCH")).body.id as string;
    expect((await history("sarah", a)).newer).toEqual({ id: b, text: "Works at NovaPay." });
    expect((await back("sarah", a)).shown!.ends).toEqual([{ id: b, text: "Works at NovaPay." }]);
    expect(inForce()).toEqual(["Works at Northwind."]);
  });

  it("one that was dropped as a duplicate names the one that was kept", async () => {
    const { api, write, back, inForce } = await world();
    const keep = await write("sarah", "Gift for Dad: a fishing reel."), drop = await write("sarah", "Dad might like a fly-fishing reel.");
    await api("sarah", "/duplicates", { action: "keep_memory", keep, drop });
    expect((await back("sarah", drop)).shown!.ends).toEqual([{ id: keep, text: "Gift for Dad: a fishing reel." }]);
    expect(inForce()).toEqual(["Dad might like a fly-fishing reel."]);
  });
});

describe("Use this version", () => {
  it("each earlier version can take the place of the one that counts now", async () => {
    const { api, write, history, inForce, mem } = await world();
    let id = await write("sarah", "One.");
    for (const text of ["Two.", "Three."]) id = (await api("sarah", `/memories/${id}`, { text }, "PATCH")).body.id;
    const h = await history("sarah", id);
    expect(h.versions.map((v: Sc) => [v.text, v.in_force, !!v.back])).toEqual([["Three.", true, false], ["Two.", false, true], ["One.", false, true]]);
    const r = await api("sarah", `/memories/${h.versions[2].id}/reopen`, { over: id, seen: h.versions[2].back.seen });
    expect(mem(r.body.id)).toMatchObject({ text: "One.", supersedes: id });
    expect(inForce()).toEqual(["One."]);
  });

  it("of a shared rule, by an editor: a suggestion, and the rule stays; an owner's click is a yes", async () => {
    const { api, write, history, inForce, mem } = await world();
    const a = await write("sarah", "Two reviewers.", { kind: "rule", space: "novapay" }), b = (await api("sarah", `/memories/${a}`, { text: "One reviewer." }, "PATCH")).body.id as string;
    const use = async (user: string, id = b, n = 1) => { const v = (await history(user, id)).versions[n]; return api(user, `/memories/${v.id}/reopen`, { over: id, seen: v.back.seen }); };
    const r = await use("bob");
    expect(r.body).toMatchObject({ state: "proposed", waits: true, undo: { end: r.body.id } });
    expect(inForce()).toEqual(["One reviewer."]);
    // Bob opens his suggestion: the rule in force is among its earlier versions, and using that takes the suggestion back.
    const v = (await history("bob", r.body.id)).versions;
    expect(v[1]).toMatchObject({ id: b, in_force: true, back: { withdraws: true } });
    expect((await use("bob", r.body.id)).body).toMatchObject({ id: b, state: "confirmed" });
    expect(mem(r.body.id).valid_to).toBeTruthy();
    expect(inForce()).toEqual(["One reviewer."]);
    expect((await use("sarah")).body.state).toBe("confirmed");
    expect(inForce()).toEqual(["Two reviewers."]);
  });

  it("an owner answers a suggestion that waits; no other click puts it in force", async () => {
    const { api, write, history } = await world();
    const a = await write("sarah", "Two reviewers.", { kind: "rule", space: "novapay" }), p = (await api("bob", `/memories/${a}`, { text: "None." }, "PATCH")).body.id as string;
    expect((await history("sarah", p)).versions[1]).toMatchObject({ why: "This waits for your answer. Accept it or dismiss it first." });
    expect(await api("sarah", `/memories/${a}/reopen`, { over: p, seen: "x" })).toMatchObject({ status: 409, body: { error: "waiting" } });
  });

  it("words that only you could read are never shared without saying with whom", async () => {
    const { cf, api, write, history, mem } = await world();
    const a = await write("sarah", "Ana earns 90k."), b = (await api("sarah", `/memories/${a}`, { text: "Ana joins in May." }, "PATCH")).body.id as string;
    const seen = (await api("sarah", "/move/preview", { ids: [b] })).body.spaces.find((s: Sc) => s.path === "novapay").seen;
    await api("sarah", "/bulk", { ids: [b], move_to: "novapay", confirm: true, seen });
    const v = (await history("sarah", b)).versions[1];
    expect(v.back).toMatchObject({ to: "novapay", more: { count: 2, names: ["Bob Okafor", "Mia Park"] } });
    // Someone joins before the click: what the page said isn't true any more.
    addMember(cf, "novapay", "eve", "reader");
    expect((await api("sarah", `/memories/${a}/reopen`, { over: b, seen: v.back.seen })).status).toBe(409);
    // The others don't even see that there was an earlier version.
    expect((await history("bob", b)).versions).toHaveLength(1);
    expect((await api("bob", `/memories/${a}/reopen`, { over: b, seen: v.back.seen })).status).toBe(404);
    expect(mem(b).valid_to).toBeNull();
  });
});

describe("what can't come back", () => {
  it("a rule whose project is gone: it would apply everywhere", async () => {
    const { cf, end, back, api, inForce } = await world();
    const r = (await cf.callTool({ ...agent("sarah"), client: "web", trusted_for_rules: true }, "remember", { entities: [{ handle: "k", type: "project", label: "Kitchen" }],
      memories: [{ kind: "rule", text: "Ask before ordering.", about: ["k"], scope: ["k"] }] })) as Sc, [e, m] = r.structuredContent.created;
    await end("sarah", m.id);
    await api("sarah", `/items/${e.id}`, undefined, "DELETE");
    const x = await back("sarah", m.id);
    expect(x.why).toMatch(/What this rule was for is gone/);
    expect(x.r.status).toBe(409);
    expect(inForce()).toEqual([]);
  });

  it("anything past a plan's limit: its own words, and nothing changes", async () => {
    let full = false;
    const { write, end, undo, inForce } = await world({ beforeTool: (_c, name) => { if (full && name === "remember") throw new CFError("limit_exceeded", "Your Free plan is full."); } });
    const id = await write("sarah", "Likes tea."), e = await end("sarah", id);
    full = true;
    expect(await undo("sarah", e.undo)).toMatchObject({ status: 400, body: { error: "limit_exceeded", message: "Your Free plan is full." } });
    expect(inForce()).toEqual([]);
  });

  it("for an AI tool, nothing: no mode, no argument, and the policy says no", async () => {
    const { cf, write, end, mem, inForce } = await world();
    const id = await write("sarah", "Likes tea.");
    await end("sarah", id);
    const r = (await cf.callTool(agent("sarah"), "forget", { ref: id, mode: "reopen" })) as Sc;
    expect(r.isError).toBe(true);
    await cf.callTool(agent("sarah"), "remember", { memories: [{ kind: "fact", text: "Likes tea.", ref: id, reopen: true }] });
    expect(mem(id).valid_to).toBeTruthy();
    const policy = new Policy(cf.store, new Access(cf.store, agent("sarah")), { user: "sarah", person: false });
    expect(policy.bringBack(mem(id), mem(id).space)).toMatchObject({ code: "conflict" });
    expect(inForce().length).toBeLessThan(2);
  });
});

it("a longer explanation can be changed on its own", async () => {
  const { api, cf, mem, write } = await world();
  const id = await write("sarah", "Uses Postgres.");
  cf.store.put("memory", { ...mem(id), detail: "For the transactions." });
  const p = (await api("sarah", `/memories/${id}`, { detail: "For the JSON columns." }, "PATCH")).body;
  expect(mem(p.id)).toMatchObject({ text: "Uses Postgres.", detail: "For the JSON columns.", supersedes: id });
  expect(mem(id).valid_to).toBeTruthy();
});
