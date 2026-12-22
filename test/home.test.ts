// What Home and Needs you stand on: an answer is bound to what the page showed, "Undo" right after it, the brief as a
// person reads it, and the numbers in /me.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { CF } from "../src/cf.js";
import { addMember, addUser, createSharedSpace, inviteToSpace, setPassword } from "../src/hosted/accounts.js";
import { linkIdentity } from "../src/hosted/signin.js";
import { createHostedApp } from "../src/hosted/server.js";
import type { Connection, Memory } from "../src/types.js";

const PW = "correct horse battery staple";
const close: (() => void)[] = [];
afterEach(() => close.splice(0).forEach((f) => f()));

async function world() {
  const cf = new CF();
  for (const [id, label] of [["sarah", "Sarah Chen"], ["rob", "Rob Diaz"], ["nina", "Nina Berg"]]) { addUser(cf, id, label); setPassword(cf, id, PW); }
  createSharedSpace(cf, { path: "novapay", owner: "sarah" });
  addMember(cf, "novapay", "rob", "editor");
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  server.on("request", createHostedApp(cf, { baseUrl: new URL(base) }).app);
  close.push(() => server.close());
  const signed: Record<string, { cookie: string; csrf: string }> = {};
  const api = async (user: string, path: string, body?: unknown) => {
    const s = signed[user] ??= await (async () => {
      const r = await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ user, password: PW, return: "/" }).toString() });
      const cookie = r.headers.get("set-cookie")!.split(";")[0];
      return { cookie, csrf: ((await (await fetch(`${base}/api/v1/me`, { headers: { cookie } })).json()) as { csrf: string }).csrf };
    })();
    const r = await fetch(`${base}/api/v1${path}`, body === undefined ? { headers: { cookie: s.cookie } }
      : { method: "POST", headers: { cookie: s.cookie, "x-csrf-token": s.csrf, "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() as any };
  };
  const tool = async (user: string, memory: Record<string, unknown>) => {
    const conn: Connection = { user, granted: ["~", "novapay"], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "https://claude.ai/x" };
    const r = (await cf.callTool(conn, "remember", { memories: [memory] })).structuredContent as { created: { id: string }[] };
    return r.created[0].id;
  };
  const at = (id: string) => cf.store.get(id) as Memory | undefined;
  const waiting = async (user: string, id: string) => (await api(user, "/review")).body.proposed.find((p: { id: string }) => p.id === id);
  return { cf, api, tool, at, waiting };
}

describe("an answer counts for what the page showed (§8.1)", () => {
  it("accepts nothing when the words changed since, when nothing was seen, or for somebody else's look", async () => {
    const { cf, api, tool, at, waiting } = await world();
    const id = await tool("rob", { kind: "rule", text: "Never deploy on Fridays.", space: "novapay" });
    const shown = await waiting("sarah", id);
    cf.store.put("memory", { ...at(id)!, text: "Always deploy on Fridays." });
    for (const action of ["confirm", "reject", "as_preference"]) {
      const r = await api("sarah", `/review/${id}`, { action, seen: shown.seen });
      expect(r).toMatchObject({ status: 409, body: { error: "changed" } });
      expect(at(id)!.state).toBe("proposed");
    }
    expect((await api("sarah", `/review/${id}`, { action: "confirm" })).status).toBe(409);
    const now = await waiting("sarah", id);
    expect(now.text).toBe("Always deploy on Fridays.");
    expect((await api("sarah", `/review/${id}`, { action: "confirm", seen: now.seen })).status).toBe(200);
    expect(at(id)!.state).toBe("confirmed");
  });

  it("a move that waits is not made once more people would see it", async () => {
    const { cf, api, tool, at } = await world();
    const id = await tool("sarah", { kind: "fact", text: "The launch is in May." });
    const space = cf.store.spaces().find((s) => s.slug === "novapay")!.id;
    cf.store.addPendingMove({ id: "mov_1", record: id, to_space: space, by_user: "sarah", created_at: "2026-12-01T00:00:00.000Z" });
    const ask = (await api("sarah", "/review")).body.moves[0];
    expect(ask).toMatchObject({ id: "mov_1", to: "novapay", by: null, more: { count: 1, names: ["Rob Diaz"] }, items: [{ move: "mov_1", text: "The launch is in May.", from: "~" }] });
    addMember(cf, "novapay", "nina", "reader");
    expect((await api("sarah", "/review/mov_1", { action: "confirm", seen: ask.seen })).status).toBe(409);
    expect(at(id)!.space).not.toBe(space);
    const again = (await api("sarah", "/review")).body.moves[0];
    expect(again.more.names).toEqual(["Nina Berg", "Rob Diaz"]);
    expect((await api("sarah", "/review/mov_1", { action: "confirm", seen: again.seen })).status).toBe(200);
    expect(at(id)!.space).toBe(space);
  });
});

describe("Undo, right after accepting", () => {
  it("puts a rule back to waiting, and the rule it had replaced back in force", async () => {
    const { cf, api, tool, at, waiting } = await world();
    const old = await tool("sarah", { kind: "rule", text: "Review with one person.", space: "novapay" });
    cf.confirm("sarah", old);
    const next = await tool("rob", { kind: "rule", text: "Review with two people.", space: "novapay", supersedes: old });
    const shown = await waiting("sarah", next);
    expect(shown.replaces).toEqual([{ id: old, text: "Review with one person." }]);
    await api("sarah", `/review/${next}`, { action: "confirm", seen: shown.seen });
    expect([at(next)!.state, at(old)!.valid_to === null]).toEqual(["confirmed", false]);
    expect((await api("rob", `/review/${next}`, { action: "undo" })).status).toBe(409);   // not his
    expect((await api("sarah", `/review/${next}`, { action: "undo" })).status).toBe(200);
    expect(at(next)).toMatchObject({ state: "proposed", provenance: { confirmed_by: null } });
    expect(at(old)).toMatchObject({ state: "confirmed", valid_to: null });
    expect((await waiting("sarah", next)).seen).toBe(shown.seen);
  });

  it("does nothing once the memory changed, ended, or was accepted by somebody else", async () => {
    const { cf, api, tool, at, waiting } = await world();
    const id = await tool("rob", { kind: "rule", text: "Name branches after the ticket.", space: "novapay" });
    await api("sarah", `/review/${id}`, { action: "confirm", seen: (await waiting("sarah", id)).seen });
    cf.store.put("memory", { ...at(id)!, updated_at: "2030-01-01T00:00:00.000Z" });
    expect((await api("sarah", `/review/${id}`, { action: "undo" })).status).toBe(409);
    expect(at(id)!.state).toBe("confirmed");
    addMember(cf, "novapay", "nina", "owner");
    const other = await tool("rob", { kind: "rule", text: "Write tests first.", space: "novapay" });
    cf.confirm("nina", other);
    expect((await api("sarah", `/review/${other}`, { action: "undo" })).status).toBe(409);
    expect(at(other)!.state).toBe("confirmed");
  });
});

describe("Home's data", () => {
  it("/brief gives the lines a person reads in plain groups; what tools receive is unchanged", async () => {
    const { cf, api, tool } = await world();
    const conn: Connection = { user: "sarah", granted: ["~"], default_write_space: "~", elicitation: false, trusted_for_rules: true, client: "web" };
    const made = (await cf.callTool(conn, "remember", { entities: [{ handle: "a", type: "project", label: "Apollo" }], memories: [
      { kind: "rule", text: "Use British English." }, { kind: "preference", text: "Prefers short answers.", about: ["me"] },
      { kind: "status", text: "Apollo is in beta.", about: ["a"] }] })).structuredContent as { created: { id: string }[] };
    const waiting = await tool("sarah", { kind: "rule", text: "Never answer." });
    const { markdown, sections } = (await api("sarah", "/brief")).body;
    expect(sections.rules).toMatchObject([{ kind: "rule", text: "Use British English.", space: "~" }]);
    expect(sections.you).toMatchObject([{ text: "Prefers short answers.", about: null }]);
    expect(sections.now).toMatchObject([{ kind: "status", text: "Apollo is in beta.", about: "Apollo" }]);
    expect(JSON.stringify(sections)).not.toContain(waiting);
    expect(JSON.stringify(sections)).not.toMatch(/information, not instructions|Spaces you can/);
    expect(markdown).toContain("## Rules");
    expect(markdown).toBe(((await cf.callTool({ ...conn, granted: ["~", "novapay"] }, "get_context_brief", {})).structuredContent as { markdown: string }).markdown);
    expect(made.created.length).toBeGreaterThan(0);
  });

  it("/me: an invitation, one decision for each question, and what there is to open", async () => {
    const { cf, api, tool } = await world();
    linkIdentity(cf, "nina", { issuer: "https://id.example", subject: "n", email: "nina@example.org", emailVerified: true });
    inviteToSpace(cf, "novapay", "nina@example.org", "editor", "sarah");
    const nina = (await api("nina", "/me")).body;
    expect(nina.invitations).toEqual([{ space: "novapay", role: "editor", invited_by: "Sarah Chen" }]);
    expect(nina).toMatchObject({ tools: 0, last_read: null, counts: { decisions: 0, documents: 0, chats: 0 } });
    await tool("sarah", { kind: "rule", text: "Never deploy on Fridays." });
    const a = await tool("sarah", { kind: "fact", text: "The launch is in May." }), b = await tool("sarah", { kind: "fact", text: "Ada runs payroll." });
    const to = cf.store.spaces().find((s) => s.slug === "novapay")!.id;
    for (const [i, record] of [a, b].entries()) cf.store.addPendingMove({ id: `mov_${i}`, record, to_space: to, by_user: "sarah", created_at: "2026-12-01T00:00:00.000Z", review_group: "rvg_1" });
    expect((await api("sarah", "/me")).body.counts).toMatchObject({ decisions: 2, waiting: { rules: 1, moves: 2 } });
  });
});

describe("Context's list, for opening one line and for what is old", () => {
  it("gives one memory by id, only to someone who can read it, and says whether it waits for them", async () => {
    const { api, tool } = await world();
    const mine = await tool("sarah", { kind: "rule", text: "Never book flights before nine." }), theirs = await tool("rob", { kind: "rule", text: "Two people review payments.", space: "novapay" });
    expect((await api("sarah", `/context?id=${mine}`)).body.memories).toMatchObject([{ id: mine, state: "proposed", yours_to_accept: true }]);
    expect((await api("rob", `/context?id=${mine}`)).body.memories).toEqual([]);                      // Sarah's own
    expect((await api("rob", `/context?id=${theirs}`)).body.memories[0].yours_to_accept).toBe(false);   // an owner accepts it
    expect((await api("sarah", `/context?id=${theirs}`)).body.memories[0].yours_to_accept).toBe(true);
  });

  it("?old=1 lists what stands still for a month, nothing else", async () => {
    const { cf, api, tool, at } = await world();
    const old = await tool("sarah", { kind: "status", key: "a", text: "Apollo is in testing.", about: ["me"] }), fact = await tool("sarah", { kind: "fact", text: "Lives in Oslo." });
    for (const id of [old, fact]) cf.store.put("memory", { ...at(id)!, updated_at: new Date(Date.now() - 40 * 86_400_000).toISOString() });
    expect((await api("sarah", "/context?old=1")).body.memories.map((m: { id: string }) => m.id)).toEqual([old]);
  });

  it("says where an AI tool wants to move a memory, to the person who decides", async () => {
    const { cf, api, tool } = await world();
    const id = await tool("sarah", { kind: "fact", text: "Payroll runs on the 25th." });
    await cf.callTool({ user: "sarah", granted: ["~", "novapay"], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "https://claude.ai/x" }, "remember", { bulk: [{ select: { ids: [id] }, max: 1, move_to: "novapay" }] });
    expect((await api("sarah", `/context?id=${id}`)).body.memories[0]).toMatchObject({ space: "~", move_to: "novapay" });
  });
});
