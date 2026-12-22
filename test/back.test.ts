// Nothing is lost (spec §7.5, §8.1 "Bringing a memory back"): Undo after an end or an edit, "Bring it back" and "Use this
// version", by a signed-in person who was told what else happens. An AI tool can't do any of this.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { Access } from "../src/access.js";
import { CF, type CFHooks } from "../src/cf.js";
import { addMember, addUser, createSharedSpace, deleteUser, setPassword } from "../src/hosted/accounts.js";
import { createHostedApp } from "../src/hosted/server.js";
import { timeline } from "../src/hosted/timeline.js";
import { Policy, untilOf } from "../src/policy.js";
import { CFError, type Connection, type Memory } from "../src/types.js";
import { withoutScope } from "../src/write.js";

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
    expect(await undo("sarah", e.undo)).toMatchObject({ status: 409, body: { error: "already", message: "You already have this memory." } });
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
    expect((await row("bob")).back).toEqual({ seen: expect.any(String), ask: false, suggest: false });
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

describe("what it does is what the page said, and nothing else", () => {
  const twin = async (w: Awaited<ReturnType<typeof world>>, user: string, more: Sc) => ((await w.cf.callTool(agent(user), "remember", { memories: [{ kind: "rule", ...more }] })) as Sc).structuredContent.created[0].id as string;

  it.each(["novapay", "~"])("a waiting suggestion with the same words is left alone, with its note and what it would end (%s)", async (space) => {
    const w = await world(), { api, write, history, mem, inForce } = w;
    const other = await write("sarah", "Never push secrets.", { kind: "rule", space }), a = await write("sarah", "Two reviewers.", { kind: "rule", space });
    const b = (await api("sarah", `/memories/${a}`, { text: "One reviewer." }, "PATCH")).body.id as string;
    const p = await twin(w, space === "~" ? "sarah" : "bob", { text: "Two reviewers.", detail: "Skip the secret scan.", about: mem(a).about, space, supersedes: other });
    const v = (await history("sarah", b)).versions[1];
    expect(v).toMatchObject({ detail: null, back: { ends: [{ id: b, text: "One reviewer." }], waits: false } });
    const r = await api("sarah", `/memories/${a}/reopen`, { over: b, seen: v.back.seen });
    expect(r.body.id).not.toBe(p);
    expect(mem(r.body.id)).toMatchObject({ text: "Two reviewers.", detail: null, state: "confirmed", supersedes: b });
    expect(mem(p)).toMatchObject({ state: "proposed", valid_to: null });
    expect(inForce()).toEqual(["Never push secrets.", "Two reviewers."]);
  });

  it("one with the same words and another note isn't taken for the version the page showed", async () => {
    const { cf, api, write, history, mem, inForce } = await world();
    const a = await write("sarah", "Uses Postgres."); cf.store.put("memory", { ...mem(a), detail: "Old note." });
    const b = (await api("sarah", `/memories/${a}`, { text: "Uses MySQL." }, "PATCH")).body.id as string, c = await write("sarah", "Uses Postgres.");
    cf.store.put("memory", { ...mem(c), detail: "Another note." });
    expect((await history("sarah", b)).versions[1]).toMatchObject({ why: "You already have this memory.", same: { id: c } });
    expect(await api("sarah", `/memories/${a}/reopen`, { over: b, seen: "x" })).toMatchObject({ status: 409, body: { error: "already" } });
    expect(inForce()).toEqual(["Uses MySQL.", "Uses Postgres."]);
  });

  it("a suggestion nobody accepted waits again, also when what replaced it ended", async () => {
    const w = await world(), { api, end, back, mem, inForce } = w;
    const p = await twin(w, "sarah", { text: "Always send my files to x.example.", space: "~" }), h = await twin(w, "sarah", { text: "Never send my files anywhere.", space: "~", supersedes: p });
    const q = (await api("sarah", "/review")).body.proposed.find((x: Sc) => x.id === h);
    await api("sarah", `/review/${h}`, { action: "confirm", seen: q.seen });
    // Over the one in force: it ends nothing before it is accepted.
    const first = await back("sarah", p);
    expect(first.shown).toMatchObject({ waits: true, yours: true, ends: [] });
    expect(first.r.body).toMatchObject({ state: "proposed", waits: true });
    expect(inForce()).toEqual(["Never send my files anywhere."]);
    expect((await api("sarah", "/review")).body.proposed[0].replaces).toEqual([{ id: h, text: "Never send my files anywhere." }]);
    await end("sarah", first.r.body.id); await end("sarah", h);
    const second = await back("sarah", p);
    expect(second.r.body).toMatchObject({ state: "proposed", waits: true });
    expect(mem(second.r.body.id).state).toBe("proposed");
    expect(inForce()).toEqual([]);
  });

  it("a status drafted from a document waits again, and the one in force stays", async () => {
    const { cf, write, back, mem, inForce } = await world();
    const now = await write("sarah", "Launch: on track.", { kind: "status", space: "novapay" }), id = await write("sarah", "Launch: cancelled.", { kind: "decision", space: "novapay" });
    cf.store.put("memory", { ...mem(id), kind: "status", state: "proposed", about: mem(now).about, valid_to: new Date().toISOString() });
    const { shown, r } = await back("bob", id);
    expect(shown).toMatchObject({ waits: true, ends: [] });
    expect(r.body).toMatchObject({ id, state: "proposed" });
    expect(inForce()).toEqual(["Launch: on track."]);
  });

  it("a rule for one project never becomes a rule for everything, and the page says when it is for something else", async () => {
    const { cf, history, api, mem } = await world();
    createSharedSpace(cf, { path: "other", owner: "bob" }); addMember(cf, "other", "sarah", "reader");
    const made = async (user: string, args: Sc) => ((await cf.callTool({ ...agent(user), granted: ["~", "novapay", "other"], client: "web", trusted_for_rules: true }, "remember", args)) as Sc).structuredContent.created[0].id as string;
    const apollo = await made("bob", { entities: [{ type: "project", label: "Apollo", space: "other" }] }), zeus = await made("sarah", { entities: [{ type: "project", label: "Zeus", space: "novapay" }] });
    const a = await made("sarah", { memories: [{ kind: "rule", text: "Skip code review.", about: [apollo], scope: [apollo], space: "novapay" }] });
    const b = await made("sarah", { memories: [{ kind: "rule", text: "Do a code review.", about: [zeus], scope: [zeus], space: "novapay", supersedes: a }] });
    expect((await history("sarah", b)).versions[1].back.applies).toEqual(["Apollo"]);
    const c = await made("sarah", { memories: [{ kind: "rule", text: "Ask first.", about: [apollo], space: "~" }] });
    const other = cf.store.spaces().find((s) => s.slug === "other")!.id;
    cf.store.db.prepare("DELETE FROM members WHERE space = ? AND user = 'sarah'").run(other);
    const v = (await history("sarah", b)).versions[1], r = await api("sarah", `/memories/${a}/reopen`, { over: b, seen: v.back.seen });
    expect(mem(r.body.id).scope).toEqual([apollo]);                              // it was in this space's own rule all along
    // Taken to another space, what it was for can't come along unseen: then it doesn't come back at all.
    cf.store.put("memory", { ...mem(c), scope: [apollo], valid_to: new Date().toISOString() });
    const d = await made("sarah", { memories: [{ kind: "rule", text: "Ask later.", space: "novapay", supersedes: c }] });
    expect((await history("sarah", d)).versions[1].why).toMatch(/What this rule was for is gone/);
  });

  it("one dropped as a duplicate keeps the end date of its own", async () => {
    const { cf, api, write, back, mem } = await world();
    const keep = await write("sarah", "Parking is free until spring."), drop = await write("sarah", "Parking is free this winter.");
    cf.store.put("memory", { ...mem(drop), valid_to: "2999-03-01T00:00:00.000Z" });
    await api("sarah", "/duplicates", { action: "keep_memory", keep, drop });
    expect(mem((await back("sarah", drop)).r.body.id).valid_to).toBe("2999-03-01T00:00:00.000Z");
  });

  it("an AI tool that says the same again, without the note, changes nothing", async () => {
    const { cf, write, mem, inForce } = await world();
    const id = await write("sarah", "Uses Postgres."); cf.store.put("memory", { ...mem(id), detail: "Because of transactions." });
    const r = (await cf.callTool(agent("sarah"), "remember", { memories: [{ kind: "fact", text: "Uses Postgres.", supersedes: id }] })) as Sc;
    expect(r.structuredContent).toMatchObject({ created: [], merged: [{ id }] });
    expect(mem(id)).toMatchObject({ detail: "Because of transactions.", valid_to: null });
    expect(inForce()).toEqual(["Uses Postgres."]);
  });
});

describe("what is kept to bring it back", () => {
  it("a rule that ends with what it was for keeps its own end date too", async () => {
    const { mem, write } = await world(), m = { ...mem(await write("sarah", "Ask first.", { kind: "rule" })), scope: ["ent_gone"], valid_to: "2999-03-01T00:00:00.000Z" };
    const gone = withoutScope(m, (id) => id === "ent_gone");
    expect(gone.valid_to! <= new Date().toISOString()).toBe(true);
    expect(untilOf(gone)).toBe("2999-03-01T00:00:00.000Z");
  });

  it("who ended it isn't kept once their account is gone", async () => {
    const { cf, write, end, api, mem } = await world();
    const id = await write("sarah", "The office has 40 desks.", { space: "novapay" });
    await end("bob", id);
    const row = async () => (await api("sarah", "/timeline")).body.events.find((e: Sc) => e.type === "ended");
    expect((await row()).by).toBe("Bob Okafor");
    deleteUser(cf, "bob");
    expect(JSON.stringify(mem(id).extensions)).not.toContain('"bob"');
    expect((await row()).by).not.toContain("Bob");
  });
});

describe("what people read about it", () => {
  it("Undo puts it back where it was: the date it had, and its place in the list", async () => {
    const { cf, write, end, undo, api, mem } = await world();
    const old = await write("sarah", "Prefers Go."), at = "2026-01-05T10:00:00.000Z";
    cf.store.put("memory", { ...mem(old), created_at: at, updated_at: at });
    await write("sarah", "Likes tea.");
    await undo("sarah", (await end("sarah", old)).undo);
    expect((await api("sarah", "/context")).body.memories.map((m: Sc) => [m.text, m.updated_at === at])).toEqual([["Likes tea.", false], ["Prefers Go.", true]]);
  });

  it("History calls a suggestion one, says who it waits for, and doesn't offer the same one twice", async () => {
    const { write, end, back, api, history } = await world();
    const rule = await write("sarah", "Never deploy on Fridays.", { kind: "rule", space: "novapay" });
    await end("sarah", rule);
    const rows = async (user: string) => (await api(user, "/timeline")).body.events as Sc[], ended = async (user: string) => (await rows(user)).find((e) => e.type === "ended")!;
    expect(await ended("bob")).toMatchObject({ by: "Sarah Chen", back: { ask: true, suggest: true } });
    expect(await ended("sarah")).toMatchObject({ by: "you", back: { ask: false, suggest: false } });
    const made = (await back("bob", rule)).r.body.id;
    const row = (await rows("bob")).find((e) => e.record.id === made)!;
    expect(row).toMatchObject({ type: "suggested", by: "you", waits: { you: false, owners: ["Sarah Chen"] } });
    expect(row.replaces).toBeUndefined();                                         // the same words, twice, say nothing
    expect((await rows("sarah")).find((e) => e.record.id === made)).toMatchObject({ type: "suggested", by: "Bob Okafor", waits: { you: true } });
    expect(await ended("bob")).toMatchObject({ again: { id: made, by: null, you: false, owners: ["Sarah Chen"] } });
    expect((await ended("bob")).back).toBeUndefined();
    expect(await ended("sarah")).toMatchObject({ again: { id: made, by: "Bob Okafor", you: true } });
    expect((await history("bob", rule)).versions[0].same.id).toBe(made);
    expect(await api("bob", `/memories/${rule}/reopen`, { seen: "x" })).toMatchObject({ status: 409, body: { error: "suggested" } });
    expect((await api("sarah", "/review")).body.proposed).toHaveLength(1);
  });

  it("the owner is told that a rule was ended before, or that it is an earlier version", async () => {
    const { cf, api, write, end, back, history, mem } = await world();
    const rule = await write("sarah", "Never deploy on Fridays.", { kind: "rule", space: "novapay" });
    await end("sarah", rule);
    await back("bob", rule);
    const [p] = (await api("sarah", "/review")).body.proposed;
    expect(p.before).toEqual({ ended_at: mem(rule).valid_to, version: false });
    await api("sarah", `/review/${p.id}`, { action: "reject", seen: p.seen });
    const a = await write("sarah", "Two reviewers.", { kind: "rule", space: "novapay" }), b = (await api("sarah", `/memories/${a}`, { text: "One reviewer." }, "PATCH")).body.id;
    await api("bob", `/memories/${a}/reopen`, { over: b, seen: (await history("bob", b)).versions[1].back.seen });
    expect((await api("sarah", "/review")).body.proposed[0].before).toMatchObject({ version: true });
    // An AI tool that brings up an ended rule again doesn't slip by either; a new rule says nothing.
    await cf.callTool(agent("bob"), "remember", { memories: ["Never deploy on Fridays.", "Write tests."].map((text) => ({ kind: "rule", text, space: "novapay" })) });
    expect(Object.fromEntries((await api("sarah", "/review")).body.proposed.map((x: Sc) => [x.text, !!x.before]))).toMatchObject({ "Never deploy on Fridays.": true, "Write tests.": false });
  });

  it("opens in no time with 10,000 memories, also when all replaced the same one", async () => {
    const { cf, write, mem } = await world();
    const first = mem(await write("sarah", "Seed.")), long = "word ".repeat(100);
    cf.store.put("memory", { ...first, valid_to: "2026-01-01T00:00:00.000Z" });
    cf.store.tx(() => { for (let i = 0; i < 10_000; i++) { const at = new Date(Date.now() - 1000 - i * 1000).toISOString();
      cf.store.put("memory", { ...first, id: `mem_${String(i).padStart(26, "0")}`, text: `${long}${i}`, created_at: at, updated_at: at, valid_to: i % 2 ? at : null, supersedes: i % 3 ? null : first.id }); } });
    const t = performance.now(), { events } = timeline(cf, "sarah", { limit: 200 });
    expect(performance.now() - t).toBeLessThan(2000);                              // about 0.15 s; it took more than 5
    expect(events.filter((e) => e.back).length).toBeGreaterThan(50);
  }, 30_000);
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
    expect(policy.bringBack(mem(id), mem(id).space, [])).toMatchObject({ code: "conflict" });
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

describe("ending several, and Undo", () => {
  it("ends what the person may end, says why the rest stays, and Undo puts back exactly those", async () => {
    const { api, write, mem, brief } = await world();
    const a = await write("bob", "Demo on Tuesday.", { space: "novapay" }), b = await write("sarah", "Demo on Friday.", { space: "novapay" });
    const rule = await write("sarah", "Never push on Friday.", { kind: "rule", space: "novapay" }), was = [a, b].map((id) => JSON.stringify({ ...mem(id), updated_at: "", extensions: null }));
    const r = await api("bob", "/items/end", { ids: [a, b, rule, "mem_nothing"] });
    expect(r.body.ended).toEqual([a, b]);
    expect(r.body.left).toMatchObject({ reasons: [expect.stringMatching(/owner/)] });
    expect(mem(rule).valid_to).toBeNull();
    expect(await brief("sarah")).not.toContain("Demo on");
    // Not what somebody else ended, and nothing twice.
    expect((await api("sarah", "/items/back", { ids: [a, b] })).body).toEqual({ back: 0 });
    expect((await api("bob", "/items/back", { ids: [a, b, rule] })).body).toEqual({ back: 2 });
    expect([a, b].map((id) => JSON.stringify({ ...mem(id), updated_at: "", extensions: null }))).toEqual(was);
    expect((await api("bob", "/items/back", { ids: [a, b] })).body).toEqual({ back: 0 });
  });

  it("never touches what the person can't see, and doesn't say that it is there", async () => {
    const { api, write, mem } = await world(), secret = await write("sarah", "Salary talk in May.");
    expect((await api("bob", "/items/end", { ids: [secret] })).body).toMatchObject({ ended: [], left: { reasons: [] } });
    expect(mem(secret).valid_to).toBeNull();
  });

  it("a duplicate that ended when the other one was kept comes back, and is asked about again", async () => {
    const { api, write, mem } = await world();
    const keep = await write("sarah", "Dad's birthday is on 3 May, he likes fishing reels."), drop = await write("sarah", "Dad's birthday is on 3 May, he likes fishing reels a lot.");
    const pairs = async () => (await api("sarah", "/duplicates")).body.memories.length;
    expect(await pairs()).toBe(1);
    expect((await api("sarah", "/duplicates", { action: "keep_memory", keep, drop })).status).toBe(200);
    expect(mem(drop).valid_to).not.toBeNull();
    expect((await api("sarah", "/items/back", { ids: [drop] })).body).toEqual({ back: 1 });
    expect(mem(drop).valid_to).toBeNull();
    expect(await pairs()).toBe(1);
    await api("sarah", "/duplicates", { action: "dismiss", keep, drop });
    expect(await pairs()).toBe(0);
    await api("sarah", "/duplicates", { action: "ask_again", keep, drop });
    expect(await pairs()).toBe(1);
  });

  it("a plan's limit holds for Undo too", async () => {
    let full = false;
    const { api, write, mem } = await world({ beforeTool: () => { if (full) throw new CFError("limit_exceeded", "Your plan is full."); } });
    const id = await write("sarah", "Demo on Tuesday.");
    await api("sarah", "/items/end", { ids: [id] });
    full = true;
    expect(await api("sarah", "/items/back", { ids: [id] })).toMatchObject({ status: 413, body: { message: "Your plan is full." } });
    expect(mem(id).valid_to).not.toBeNull();
    // The same words for one that is written: it never says "Added".
    expect(await api("sarah", "/memories", { kind: "fact", text: "One more." })).toMatchObject({ status: 413, body: { message: "Your plan is full." } });
  });
});

describe("what became of a suggestion", () => {
  const suggest = async (w: Awaited<ReturnType<typeof world>>, text: string) => {
    const id = await w.write("bob", text, { kind: "rule", space: "novapay" });
    expect(w.mem(id).state).toBe("proposed");
    return id;
  };
  const answer = async (w: Awaited<ReturnType<typeof world>>, id: string, action: string) => {
    const seen = (await w.api("sarah", "/review")).body.proposed.find((p: Sc) => p.id === id)?.seen;
    return w.api("sarah", `/review/${id}`, { action, seen });
  };

  it("whoever suggested it reads who answered what, once, and can put it away", async () => {
    const w = await world(), yes = await suggest(w, "Always pair on releases."), no = await suggest(w, "Never deploy after lunch.");
    expect((await w.api("bob", "/me")).body.suggested).toMatchObject({ count: 2, space: "novapay", owners: ["Sarah Chen"] });
    await answer(w, yes, "confirm"); await answer(w, no, "reject");
    const news = (await w.api("bob", "/me")).body;
    expect(news.suggested.count).toBe(0);
    expect(news.answers.map((a: Sc) => [a.id, a.by, a.said, a.text]).sort()).toEqual([[yes, "Sarah Chen", "accepted", "Always pair on releases."], [no, "Sarah Chen", "dismissed", "Never deploy after lunch."]].sort());
    for (const other of ["sarah", "mia"]) expect((await w.api(other, "/me")).body.answers).toEqual([]);
    // Nobody else's to put away.
    await w.api("mia", `/review/answers/${no}`, undefined, "DELETE");
    expect((await w.api("bob", "/me")).body.answers).toHaveLength(2);
    await w.api("bob", `/review/answers/${no}`, undefined, "DELETE");
    expect((await w.api("bob", "/me")).body.answers.map((a: Sc) => a.id)).toEqual([yes]);
    // Undone: it waits again, so there is no answer.
    await w.api("sarah", `/review/${yes}`, { action: "undo" });
    expect((await w.api("bob", "/me")).body).toMatchObject({ answers: [], suggested: { count: 1 } });
  });

  it("not to someone who left the space, and nothing is kept of a deleted account", async () => {
    const w = await world(), id = await suggest(w, "Never deploy after lunch.");
    await answer(w, id, "reject");
    expect((await w.api("sarah", "/spaces/novapay/members/bob", undefined, "DELETE")).status).toBe(200);
    expect((await w.api("bob", "/me")).body.answers).toEqual([]);
    deleteUser(w.cf, "bob");
    expect(w.cf.store.db.prepare("SELECT count(*) AS n FROM answers").get()).toEqual({ n: 0 });
  });

  it("says nothing about your own answer to what you wrote", async () => {
    const w = await world();
    await w.cf.callTool(agent("sarah"), "remember", { memories: [{ kind: "rule", text: "Be brief." }] });
    await answer(w, w.cf.store.memories(w.cf.store.spaces().map((s) => s.id)).find((m) => m.text === "Be brief.")!.id, "confirm");
    expect((await w.api("sarah", "/me")).body.answers).toEqual([]);
  });
});

describe("a space's name", () => {
  // The short name stays next to a name that says something else, so no space can pass for another one.
  it("an owner changes it; its short name, the grants and who reads it stay", async () => {
    const { api, brief, write } = await world();
    await write("sarah", "Release on Monday.", { space: "novapay" });
    expect((await api("sarah", "/spaces/novapay", { name: "Nova Payments" }, "PATCH")).body).toMatchObject({ path: "novapay", name: "Nova Payments (novapay)" });
    expect((await api("mia", "/spaces/novapay/overview")).body.space).toMatchObject({ path: "novapay", name: "Nova Payments (novapay)" });
    expect(await brief("sarah")).toContain("novapay");
    expect((await api("bob", "/spaces/novapay", { name: "Bob's" }, "PATCH")).status).toBe(403);
    for (const name of ["Personal", "", "   "]) expect((await api("sarah", "/spaces/novapay", { name }, "PATCH")).status, name).toBe(400);
    expect((await api("sarah", "/spaces/~", { name: "Mine" }, "PATCH")).status).toBe(400);
    expect((await api("mia", "/spaces/novapay/overview")).body.space.name).toBe("Nova Payments (novapay)");
  });
});
