// Sharing in one request: a space with the areas inside it and its invitations is made whole or not at all, and its
// name stays as typed while its short name is what paths use.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { readEmails } from "../app/src/components/emails.js";
import { slugify } from "../app/src/components/slug.js";
import { CF } from "../src/cf.js";
import { addMember, addUser, createSharedSpace, pendingSpaceInvites, setPassword } from "../src/hosted/accounts.js";
import { byPlace, shortName, spaceWords } from "../src/names.js";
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
    await no({ name: "Choir", invite: ["ana@example.com", "not-an-address"] }, /Check "not-an-address": an email address looks like/);
    await no({ name: "Choir", invite: ["Ana Vega <ana@example.com>"] }, /Check "ana vega <ana@example.com>"/);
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
    for (const s of ["Apollo Labs", "Călin & Söhne GmbH", "  --x--  ", "東京", "A".repeat(39) + " b", "Queri Ltd.", "Søren & Łukasz", "Straße"]) expect(slugify(s)).toBe(shortName(s));
    expect(slugify("Apollo Labs")).toBe("apollo-labs");
  });
});

describe("addresses as people paste them", () => {
  it("takes the address out of a line from a mail app, and quotes a wrong line whole", () => {
    expect(readEmails('Ana Vega <Ana@Example.com>\n"Diaz, Rob" <rob@example.com>, tom@example.com; eve@example.com\n\nmailto:kai@example.com\nana@example.com'))
      .toEqual({ to: ["ana@example.com", "rob@example.com", "tom@example.com", "eve@example.com", "kai@example.com"], wrong: [] });
    expect(readEmails("a@example.com b@example.com").to).toEqual(["a@example.com", "b@example.com"]);
    expect(readEmails("ana@example,com\nok@example.com")).toEqual({ to: ["ok@example.com"], wrong: ["ana@example,com"] });
    expect(readEmails("ok@example.com, Tom")).toEqual({ to: ["ok@example.com"], wrong: ["Tom"] });
    expect(readEmails("Tom Berg").wrong).toEqual(["Tom Berg"]);
    expect(readEmails("Sarah@example.com, ana@example.com", "sarah@example.com")).toEqual({ to: ["ana@example.com"], wrong: [] });
  });
});

describe("names that tell spaces apart", () => {
  it("shows the short name wherever another space could go by the same name", async () => {
    const { cf, api, close } = await world();
    // Rob makes a space that looks like Sarah's and invites her.
    await api("sarah", "POST", "/spaces", { name: "NovaPay" });
    await api("rob", "POST", "/spaces", { name: "NovaPay", slug: "novapay-2", invite: ["sarah@example.com"] });
    const waiting = (await api("sarah", "GET", "/spaces")).body;
    expect(waiting.invitations).toMatchObject([{ space: "novapay-2", name: "NovaPay (novapay-2)" }]);
    expect((await api("sarah", "POST", "/invitations/novapay-2", { answer: "accept" })).body.message).toBe("You joined NovaPay (novapay-2).");
    expect((await api("sarah", "GET", "/spaces")).body.spaces.filter((s: { personal: boolean }) => !s.personal).map((s: { name: string }) => s.name)).toEqual(["NovaPay", "NovaPay (novapay-2)"]);
    expect((await api("sarah", "GET", "/me")).body.spaces.map((s: { name: string }) => s.name)).toEqual(["Personal", "NovaPay", "NovaPay (novapay-2)"]);
    expect((await api("sarah", "GET", "/spaces/novapay-2/overview")).body.space.name).toBe("NovaPay (novapay-2)");
    expect((await api("sarah", "GET", "/connections")).body.spaces.map((s: { name: string }) => s.name)).toEqual(["Personal", "NovaPay", "NovaPay (novapay-2)"]);
    const id = (await api("sarah", "POST", "/memories", { kind: "fact", text: "The kitchen is done.", space: "~" })).body.id;
    expect((await api("sarah", "POST", "/move/preview", { ids: [id] })).body.spaces.map((s: { name: string }) => s.name)).toEqual(expect.arrayContaining(["NovaPay", "NovaPay (novapay-2)"]));
    close();
    void cf;
  });

  it("shows letters from another alphabet, brackets and hidden characters for what they are", () => {
    const say = (name: string, slug = shortName(name)) => spaceWords({ name, slug, kind: "shared" });
    expect(say("Apollo Labs")).toBe("Apollo Labs"); expect(say("Călin & Söhne")).toBe("Călin & Söhne"); expect(say("Queri Ltd.")).toBe("Queri Ltd.");
    expect(say("Nov\u0430Pay")).toBe("Nov\u0430Pay (nov-pay)");                 // a Cyrillic a
    expect(say("東京", "tokyo")).toBe("東京 (tokyo)");
    expect(say("Family (novapay)", "family-novapay")).toBe("Family (novapay) (family-novapay)");
    expect(say("Nova\u3164Pay", "novapay-2")).toBe("Nova Pay (novapay-2)");      // a letter nobody sees
    expect(say("only you", "only-you")).toBe("only you (only-you)");              // made before such names were refused
    expect(say("A long name that goes on for more than forty characters")).toBe("A long name that goes on for more than forty characters");
  });

  it("refuses the app's own words, and a name that looks like a place inside another space", async () => {
    const { api, state, close } = await world();
    const before = state();
    for (const name of ["Personal", "Pers\u00ADonal", "Only you", "Your own space", "New shared space", "~", "~/travel", "novapay/engineering", "\u3164", "!!!"]) {
      const r = await api("sarah", "POST", "/spaces", { name, slug: "fine" });
      expect([name, r.status, r.body.field]).toEqual([name, 400, "name"]);
    }
    expect((await api("sarah", "POST", "/spaces", { name: "Fine", slug: "personal" })).body).toMatchObject({ field: "slug" });
    expect(state()).toBe(before);
    close();
  });

  it("lists a space with the ones inside it, whatever the next one is called", async () => {
    const { cf, api, close } = await world();
    for (const path of ["novapay-2", "novapay", "novapay-2/sales", "novapay/engineering", "novapay/board"]) createSharedSpace(cf, { path, owner: "sarah" });
    const right = ["novapay", "novapay/board", "novapay/engineering", "novapay-2", "novapay-2/sales"];
    expect((await api("sarah", "GET", "/spaces")).body.spaces.slice(1).map((s: { path: string }) => s.path)).toEqual(right);
    expect((await api("sarah", "GET", "/connections")).body.spaces.slice(1).map((s: { path: string }) => s.path)).toEqual(right);
    const id = (await api("sarah", "POST", "/memories", { kind: "fact", text: "The kitchen is done.", space: "~" })).body.id;
    expect((await api("sarah", "POST", "/move/preview", { ids: [id] })).body.spaces.map((s: { path: string }) => s.path)).toEqual([...right, "~"]);
    expect(["b", "a/b", "~/x", "a", "~", "a-1"].sort(byPlace)).toEqual(["~", "~/x", "a", "a/b", "a-1", "b"]);
    close();
  });

  it("finds a free short name with one look, and leaves out the person's own address", async () => {
    const { cf, api, close } = await world();
    for (const path of ["choir", "choir-2", "choir-3"]) createSharedSpace(cf, { path, owner: "rob" });
    expect((await api("sarah", "POST", "/spaces", { name: "Choir" })).body).toMatchObject({ error: "taken", suggestion: "choir-4" });
    for (let i = 4; i < 60; i++) createSharedSpace(cf, { path: `choir-${i}`, owner: "rob" });
    const full = (await api("sarah", "POST", "/spaces", { name: "Choir" })).body;
    expect(full.error).toBe("taken"); expect(full).not.toHaveProperty("suggestion");
    expect((await api("sarah", "POST", "/spaces", { name: "Band", invite: ["Sarah@example.com", "ana@example.com"] })).body.invited).toEqual(["ana@example.com"]);
    close();
  });
});
