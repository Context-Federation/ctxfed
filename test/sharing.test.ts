// Sharing in one request: a space with the areas inside it and its invitations is made whole or not at all, and its
// name stays as typed while its short name is what paths use.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { slugify } from "../app/src/components/slug.js";
import { CF } from "../src/cf.js";
import { addMember, addUser, pendingSpaceInvites, setPassword, shortName } from "../src/hosted/accounts.js";
import { createHostedApp, type HostedOptions } from "../src/hosted/server.js";

const PW = "correct horse battery staple";
async function world(opts: Partial<HostedOptions> = {}) {
  const cf = new CF();
  for (const u of ["sarah", "rob"]) { addUser(cf, u, u === "sarah" ? "Sarah Chen" : "Rob Diaz"); setPassword(cf, u, PW); }
  const verified = (user: string) => cf.store.db.prepare("INSERT INTO identities (issuer, subject, user, email, verified, created_at) VALUES ('x', ?, ?, ?, 1, '2026-01-01')").run(user, user, `${user}@example.com`);
  verified("sarah"); verified("rob");
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  server.on("request", createHostedApp(cf, { baseUrl: new URL(base), purge: false, ...opts }).app);
  const who: Record<string, { cookie: string; csrf: string }> = {};
  const api = async (user: string, method: string, path: string, body?: unknown) => {
    if (!who[user]) {
      const r = await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin: base }, body: new URLSearchParams({ user, password: PW }) });
      const cookie = r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
      who[user] = { cookie, csrf: ((await (await fetch(`${base}/api/v1/me`, { headers: { cookie } })).json()) as { csrf: string }).csrf };
    }
    const r = await fetch(`${base}/api/v1${path}`, { method, headers: { cookie: who[user].cookie, "x-csrf-token": who[user].csrf, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json() as Record<string, any> };
  };
  const state = () => JSON.stringify([cf.store.spaces(), cf.store.members(), cf.store.db.prepare("SELECT * FROM space_invites").all()]);
  return { cf, api, state, close: () => server.close() };
}

describe("a new shared space in one request", () => {
  it("makes the space, the areas inside it and the invitations, and keeps the name as typed", async () => {
    const { cf, api, close } = await world();
    const r = await api("sarah", "POST", "/spaces", { name: "  Apollo\u202E  Labs ", areas: [{ name: "Go to market", description: "Sales" }, { name: "Leadership", restricted: true }],
      invite: ["Ana@Example.com", "tom@example.com", "ana@example.com", ""] });
    expect(r.body).toMatchObject({ ok: true, path: "apollo-labs", name: "Apollo Labs", invited: ["ana@example.com", "tom@example.com"], message: "Created Apollo Labs. 2 people are invited." });
    expect(cf.store.spaces().filter((s) => s.kind === "shared").map((s) => [s.slug, s.name, s.inherit_members])).toEqual([["apollo-labs", "Apollo Labs", true], ["go-to-market", "Go to market", true], ["leadership", "Leadership", false]]);
    expect(pendingSpaceInvites(cf, "apollo-labs").map((i) => i.role)).toEqual(["editor", "editor"]);
    expect((await api("sarah", "GET", "/spaces")).body.spaces.find((s: { path: string }) => s.path === "apollo-labs")).toMatchObject({ name: "Apollo Labs" });
    close();
  });

  it("changes nothing when any part can't be made, and says which", async () => {
    const { cf, api, state, close } = await world();
    await api("sarah", "POST", "/spaces", { name: "Family" });
    const before = state();
    const no = async (body: Record<string, unknown>, says: RegExp) => {
      const r = await api("sarah", "POST", "/spaces", body);
      expect([r.status, r.body.message]).toEqual([400, expect.stringMatching(says)]);
      expect(state()).toBe(before);
      return r.body;
    };
    await no({ name: "Choir", invite: ["ana@example.com", "not-an-address"] }, /Check not-an-address/);
    await no({ name: "Choir", invite: ["sarah@example.com"] }, /your own address/);
    await no({ name: "Choir", areas: [{ name: "Board" }, { name: "board" }] }, /Two spaces inside it are called board/);
    await no({ name: "Choir", areas: [{ name: "" }] }, /name/);
    await no({ name: "東京" }, /short name too/);
    await no({ name: "   " }, /Give it a name/);
    await no({ name: "Choir", invite: "ana@example.com" }, /list/);
    await no({ name: "Choir", invite: Array.from({ length: 51 }, (_, i) => `p${i}@example.com`) }, /at most 50/);
    expect((await no({ name: "Family!", invite: ["ana@example.com"] }, /family is taken/)).suggestion).toBe("family-2");
    // A failure in the middle of writing takes the first part back too.
    const put = cf.store.db.prepare.bind(cf.store.db);
    cf.store.db.prepare = ((sql: string) => { if (/INTO space_invites/.test(sql)) throw new Error("disk trouble"); return put(sql); }) as never;
    await no({ name: "Choir", areas: [{ name: "Board" }], invite: ["ana@example.com"] }, /disk trouble/);
    close();
  });

  it("says a product's limit before anything is typed, and holds to it", async () => {
    const { api, state, close } = await world({ beforeCreateSpace: (u) => (u === "rob" ? "Your plan includes 1 shared space." : undefined) });
    expect((await api("rob", "GET", "/spaces")).body.no_more).toBe("Your plan includes 1 shared space.");
    expect((await api("sarah", "GET", "/spaces")).body.no_more).toBeNull();
    const before = state(), r = await api("rob", "POST", "/spaces", { name: "Choir", invite: ["ana@example.com"] });
    expect([r.status, r.body.message, state()]).toEqual([403, "Your plan includes 1 shared space.", before]);
    close();
  });

  it("doesn't invite someone who is in it already", async () => {
    const { cf, api, close } = await world();
    await api("sarah", "POST", "/spaces", { name: "Family" }); addMember(cf, "family", "rob", "reader");
    expect((await api("sarah", "POST", "/spaces/family/invites", { email: "Rob@example.com" })).body.message).toBe("Rob Diaz is in it already.");
    expect(pendingSpaceInvites(cf, "family")).toEqual([]);
    close();
  });

  it("the app shows the same short name as the server makes", () => {
    for (const s of ["Apollo Labs", "Călin & Söhne GmbH", "  --x--  ", "東京", "A".repeat(39) + " b", "Queri Ltd."]) expect(slugify(s)).toBe(shortName(s));
    expect(slugify("Apollo Labs")).toBe("apollo-labs");
  });
});
