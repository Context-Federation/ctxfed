// What a connected AI tool may use, changed after connecting (spec §4.7.3), and the Allow page (§9.2): only the
// signed-in owner, never the tool itself, at once for tokens already issued, and never a space nobody ticked.
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CF } from "../src/cf.js";
import { addMember, addUser, createSharedSpace, removeFromSpace, setPassword } from "../src/hosted/accounts.js";
import { createHostedApp } from "../src/hosted/server.js";

const PW = "correct horse battery staple", REDIRECT = "http://127.0.0.1:9/callback";
let cf: CF, base = "", close = () => {}, clientId = "", refuse: string | undefined;
const cookies: Record<string, string> = {}, csrf: Record<string, string> = {};
const jar = (r: Response) => r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
const form = (o: Record<string, string | string[]>, cookie = "", headers: Record<string, string> = {}) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) for (const x of [v].flat()) p.append(k, x);
  return { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie, ...headers }, body: p.toString(), redirect: "manual" as const };
};
const api = async (user: string, method: string, path: string, body?: unknown, headers?: Record<string, string>) => {
  const r = await fetch(`${base}/api/v1${path}`, { method, headers: headers ?? { cookie: cookies[user], "x-csrf-token": csrf[user], "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() as Record<string, any> };                                       // eslint-disable-line
};

beforeAll(async () => {
  cf = new CF();
  for (const [id, name] of [["sarah", "Sarah Chen"], ["rob", "Rob Diaz"], ["nina", "Nina Berg"]]) { addUser(cf, id, name); setPassword(cf, id, PW); }
  createSharedSpace(cf, { path: "novapay", owner: "sarah", description: "The company" });
  createSharedSpace(cf, { path: "novapay/engineering", owner: "sarah" });
  createSharedSpace(cf, { path: "novapay/leadership", owner: "sarah", restricted: true });
  createSharedSpace(cf, { path: "family", owner: "sarah" });
  addMember(cf, "novapay", "rob", "reader");
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const hosted = createHostedApp(cf, { baseUrl: new URL(base), purge: false, beforeConnect: () => refuse });
  hosted.finish();
  server.on("request", hosted.app);
  close = () => server.close();
  for (const u of ["sarah", "rob", "nina"]) {
    cookies[u] = jar(await fetch(`${base}/login`, form({ user: u, password: PW, return: "/app/" })));
    csrf[u] = ((await (await fetch(`${base}/api/v1/me`, { headers: { cookie: cookies[u] } })).json()) as { csrf: string }).csrf;
  }
  clientId = (await (await fetch(`${base}/register`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }) })).json() as { client_id: string }).client_id;
});
afterAll(() => close());

const verifier = randomBytes(32).toString("base64url");
/** Opens the page an AI tool sends the person to, in a browser with these cookies. */
async function open(cookie = "") {
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256", state: "s", resource: `${base}/mcp` });
  const r = await fetch(`${base}/authorize?${q}`, { headers: { cookie } });
  const html = await r.text();
  return { r, html, txn: html.match(/name="txn" value="([^"]+)"/)?.[1] ?? "", cookie: [cookie, jar(r)].filter(Boolean).join("; ") };
}
async function connect(user: string, grant: string[], saves = "~") {
  const p = await open(cookies[user]);
  const a = await fetch(`${base}/consent/approve`, form({ txn: p.txn, grant, default: saves, decision: "allow" }, p.cookie));
  const code = new URL(a.headers.get("location")!).searchParams.get("code")!;
  const t = await (await fetch(`${base}/token`, form({ grant_type: "authorization_code", client_id: clientId, code, redirect_uri: REDIRECT, code_verifier: verifier, resource: `${base}/mcp` }))).json() as { access_token: string };
  const id = (await api(user, "GET", "/connections")).body.connections[0].id as string;
  return { id, token: t.access_token };
}
async function tool(token: string, name: string, args: Record<string, unknown> = {}) {
  const r = await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
  return JSON.stringify(await r.json());
}
const mine = async (user: string, id: string) => (await api(user, "GET", "/connections")).body.connections.find((c: { id: string }) => c.id === id);

describe("changing what a connected tool can use", () => {
  it("applies at once to the token the tool already has, both ways", async () => {
    const { id, token } = await connect("sarah", ["~"]);
    await cf.callTool({ user: "sarah", granted: ["~", "novapay"], default_write_space: "novapay", elicitation: false, trusted_for_rules: false, client: "t" }, "remember", { memories: [{ kind: "fact", text: "Deploys go out on Tuesdays." }] });
    expect(await tool(token, "search", { query: "deploys" })).not.toContain("Tuesdays");
    const r = await api("sarah", "PATCH", `/connections/${id}`, { add: "novapay" });
    expect(r.status).toBe(200);
    expect(r.body.message).toBe("Claude can now use Personal and novapay.");
    expect(await tool(token, "search", { query: "deploys" })).toContain("Tuesdays");
    expect((await mine("sarah", id)).granted).toEqual(["~", "novapay"]);
    expect((await api("sarah", "PATCH", `/connections/${id}`, { spaces: ["~"] })).status).toBe(200);
    expect(await tool(token, "search", { query: "deploys" })).not.toContain("Tuesdays");
  });

  it("never brings a restricted space along, and lists it apart", async () => {
    const { id, token } = await connect("sarah", ["~"]);
    await api("sarah", "PATCH", `/connections/${id}`, { add: "novapay" });
    expect(await tool(token, "remember", { memories: [{ kind: "fact", text: "Bonus round in May.", space: "novapay/leadership" }] })).toContain("forbidden_space");
    expect(await tool(token, "remember", { memories: [{ kind: "fact", text: "The build takes 4 minutes.", space: "novapay/engineering" }] })).not.toContain("forbidden_space");
    const options = (await api("sarah", "GET", "/connections")).body.spaces;
    expect(options.find((s: { path: string }) => s.path === "novapay/leadership")).toMatchObject({ restricted: true, comes_with: [] });
    expect(options.find((s: { path: string }) => s.path === "novapay/engineering")).toMatchObject({ restricted: false, comes_with: ["novapay"] });
    expect((await api("sarah", "PATCH", `/connections/${id}`, { add: "novapay/leadership" })).status).toBe(200);
    expect(await tool(token, "remember", { memories: [{ kind: "fact", text: "Bonus round in May.", space: "novapay/leadership" }] })).not.toContain("forbidden_space");
  });

  it("only takes spaces the person is in now, and a place to save inside the choice", async () => {
    const { id } = await connect("rob", ["~"]);
    const before = await mine("rob", id);
    for (const [body, says] of [
      [{ spaces: [] }, "Choose at least one space."], [{}, "Choose at least one space."], [{ spaces: "novapay" }, "Choose at least one space."],
      [{ add: "novapay/leadership" }, "You can't see novapay/leadership any more"], [{ spaces: ["~", "~sarah"] }, "You can't see ~sarah"], [{ spaces: ["nowhere"] }, "You can't see nowhere"],
      [{ spaces: ["novapay"] }, "New things can't be saved in Personal, because you didn't tick it."], [{ spaces: ["~", "novapay"], saves_to: "novapay" }, "You can only read novapay."],
      [{ spaces: ["~"], saves_to: "novapay/leadership" }, "Choose where new things are saved."],
    ] as const) {
      const r = await api("rob", "PATCH", `/connections/${id}`, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.body.message).toContain(says);
    }
    expect(await mine("rob", id)).toEqual(before);
    expect((await api("rob", "PATCH", `/connections/${id}`, { spaces: ["novapay"], saves_to: "ask" })).status).toBe(200);
  });

  it("is for its signed-in owner only: not another person, not a request from another site, not the tool's own token", async () => {
    const { id, token } = await connect("sarah", ["~"]);
    expect((await api("rob", "PATCH", `/connections/${id}`, { spaces: ["~"] })).status).toBe(404);
    expect((await api("", "PATCH", `/connections/${id}`, { add: "novapay" }, { authorization: `Bearer ${token}`, "content-type": "application/json" })).status).toBe(401);
    expect((await api("", "PATCH", `/connections/${id}`, { add: "novapay" }, { cookie: cookies.sarah, "content-type": "application/json" })).status).toBe(403);
    // Nothing the tool can call changes it either, whatever it puts in the arguments.
    for (const name of ["remember", "get_context_brief", "search"]) await tool(token, name, { granted: ["novapay"], default_write_space: "novapay", spaces: ["novapay"], query: "x" });
    expect((await mine("sarah", id)).granted).toEqual(["~"]);
  });

  it("stops showing a space the person left, and drops it with the next change", async () => {
    addMember(cf, "family", "rob", "editor");
    const { id } = await connect("rob", ["~", "family"], "family");
    expect(await mine("rob", id)).toMatchObject({ granted: ["~", "family"], saves_to: "family" });
    removeFromSpace(cf, "rob", "family", "rob", false);
    expect(await mine("rob", id)).toMatchObject({ granted: ["~"], saves_to: null });
    // One more space, with the old place to save gone: the tool asks where, it doesn't pick a shared one.
    expect((await api("rob", "PATCH", `/connections/${id}`, { add: "novapay" })).status).toBe(200);
    expect(await mine("rob", id)).toMatchObject({ granted: ["~", "novapay"], saves_to: "ask" });
    addMember(cf, "family", "rob", "editor");
    expect((await mine("rob", id)).granted).toEqual(["~", "novapay"]);
  });

  it("does the same for Claude Code on a computer, which only reads", async () => {
    const made = (await api("sarah", "POST", "/claude-code/keys", { label: "Work laptop" })).body as { id: string; key: string };
    expect((await api("sarah", "POST", "/claude-code/keys", { label: "x", spaces: ["nowhere"] })).status).toBe(400);
    expect((await api("rob", "PATCH", `/claude-code/keys/${made.id}`, { add: "novapay" })).status).toBe(404);
    expect((await api("sarah", "PATCH", `/claude-code/keys/${made.id}`, { add: "novapay" })).body.message).toBe("Claude Code on Work laptop can now read Personal and novapay.");
    expect((await api("sarah", "PATCH", `/claude-code/keys/${made.id}`, { add: "nowhere" })).status).toBe(400);
    expect((await api("sarah", "GET", "/claude-code/keys")).body.keys.find((k: { id: string }) => k.id === made.id).spaces).toEqual(["~", "novapay"]);
  });
});

describe("proof that it works", () => {
  it("shows a read and a save, not a sign-in, a refused call or looking around", async () => {
    const { id, token } = await connect("nina", ["~"]);
    const seen = async () => { const c = await mine("nina", id); return [!!c.last_read, !!c.last_save]; };
    const setup = async () => (await (await fetch(`${base}/api/v1/me`, { headers: { cookie: cookies.nina } })).json() as { counts: { setup: number } }).counts.setup;
    await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    await tool(token, "get_entity", { ref: "nobody" });
    expect(await seen()).toEqual([false, false]);
    expect(await setup()).toBe(1);
    await tool(token, "remember", { memories: [{ kind: "fact", text: "Lives in Bergen." }], dry_run: true });
    expect(await seen()).toEqual([false, false]);
    await tool(token, "remember", { memories: [{ kind: "fact", text: "Lives in Bergen.", space: "novapay" }] });       // refused
    expect(await seen()).toEqual([false, false]);
    await tool(token, "get_context_brief");
    expect(await seen()).toEqual([true, false]);
    expect(await setup()).toBe(0);
    await tool(token, "remember", { memories: [{ kind: "fact", text: "Lives in Bergen." }] });
    expect(await seen()).toEqual([true, true]);
  });
});

describe("the Allow page", () => {
  it("doesn't ask someone who is signed in to sign in again, says who they are, and still needs their Allow", async () => {
    const p = await open(cookies.nina);
    expect(p.html).toContain("Let Claude use your context?");
    expect(p.html).toContain("<b>Nina Berg</b>");
    expect(p.html).not.toContain('type="password"');
    expect(p.html).toContain("It will read and save in your <b>Personal</b> space.");                               // one space: nothing to choose
    expect(p.html).not.toContain('type="checkbox"');
    expect((await api("nina", "GET", "/connections")).body.connections.filter((c: { last_read: unknown }) => !c.last_read)).toHaveLength(0);   // opening it connected nothing
    expect(p.r.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(p.r.headers.get("x-frame-options")).toBe("DENY");
    const ok = await fetch(`${base}/consent/approve`, form({ txn: p.txn, grant: "~", default: "~", decision: "allow" }, p.cookie, { origin: base }));
    expect(new URL(ok.headers.get("location")!).searchParams.get("code")).toBeTruthy();
  });

  it("can't be answered by another site, in another browser, or as someone else", async () => {
    const p = await open(cookies.sarah);
    const answer = { txn: p.txn, grant: "~", default: "~", decision: "allow" };
    const post = (cookie: string, headers = {}) => fetch(`${base}/consent/approve`, form(answer, cookie, headers)).then((r) => r.status);
    expect(await post(p.cookie, { origin: "https://evil.example" })).toBe(403);
    expect(await post(p.cookie, { origin: "null" })).toBe(403);
    expect(await post(cookies.sarah)).toBe(400);                                                                      // signed in, but not the browser that started it
    expect(await post(p.cookie.replace(cookies.sarah, cookies.rob))).toBe(400);                                       // that browser, signed in as Rob by now
    expect(await post(p.cookie.replace(`${cookies.sarah}; `, ""))).toBe(400);                                         // signed out
    // A cross-site form that posts to /authorize arrives without the session cookie (SameSite=Lax): it gets the sign-in page.
    expect((await open()).html).toContain('type="password"');
  });

  it("lets another person sign in instead", async () => {
    const p = await open(cookies.sarah);
    expect((await fetch(`${base}/consent/switch?txn=${p.txn}`, { headers: { cookie: cookies.sarah } })).status).toBe(400);  // not from another browser
    const page = await (await fetch(`${base}/consent/switch?txn=${p.txn}`, { headers: { cookie: p.cookie } })).text();
    expect(page).toContain('type="password"');
    expect((await fetch(`${base}/consent/approve`, form({ txn: p.txn, grant: "~", default: "~", decision: "allow" }, p.cookie))).status).toBe(400);   // Sarah's own Allow no longer counts
    const login = await fetch(`${base}/consent/login`, form({ txn: p.txn, user: "nina", password: PW }, p.cookie));
    expect(await login.text()).toContain("<b>Nina Berg</b>");
  });

  it("puts an error on top and keeps every choice", async () => {
    const p = await open(cookies.sarah);
    expect(p.html).toMatch(/value="~" checked/);
    expect(p.html.match(/ checked>/g)).toHaveLength(1);                                                               // only Personal is ticked to begin with
    const send = (grant: string[], saves: string) => fetch(`${base}/consent/approve`, form({ txn: p.txn, grant, default: saves, decision: "allow" }, p.cookie)).then((r) => r.text());
    const none = await send([], "family");
    expect(none).toContain("Choose at least one space.");
    expect(none.indexOf('role="alert"')).toBeLessThan(none.indexOf("<form"));
    expect(none).toContain('<option value="family" selected>');
    expect(none).not.toContain(" checked>");
    const kept = await send(["family", "novapay/leadership"], "novapay");
    expect(kept).toContain("New things can&#39;t be saved in novapay, because you didn&#39;t tick it.");
    expect(kept).toMatch(/value="family" checked/); expect(kept).toMatch(/value="novapay\/leadership" checked/); expect(kept).not.toMatch(/value="~" checked/);
    refuse = "Your plan allows 2 tools.";
    const plan = await send(["novapay"], "novapay"); refuse = undefined;
    expect(plan).toContain("Your plan allows 2 tools."); expect(plan).toMatch(/value="novapay" checked/);
  });
});
