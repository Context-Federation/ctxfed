import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CF } from "../src/cf.js";
import { addMember, addUser, createSharedSpace, setPassword } from "../src/hosted/accounts.js";
import { createHostedApp } from "../src/hosted/server.js";

let base: string;
let server: Server;
let cimdServer: Server;
let cimdUrl: string;
const REDIRECT = "http://127.0.0.1:9/callback";

beforeAll(async () => {
  const cf = new CF();
  addUser(cf, "sarah", "Sarah Chen");
  setPassword(cf, "sarah", "correct horse battery staple");
  addUser(cf, "rob", "Rob Lind");
  createSharedSpace(cf, { path: "novapay", owner: "sarah", description: "The company" });
  createSharedSpace(cf, { path: "novapay/leadership", owner: "sarah", restricted: true });
  addMember(cf, "novapay", "rob", "reader");

  server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { app } = createHostedApp(cf, { baseUrl: new URL(base), allowInsecureCimd: true });
  server.on("request", app);

  cimdServer = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ client_id: cimdUrl, client_name: "Test Desktop", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }));
  });
  await new Promise<void>((r) => cimdServer.listen(0, "127.0.0.1", r));
  cimdUrl = `http://127.0.0.1:${(cimdServer.address() as AddressInfo).port}/client.json`;
});
afterAll(() => { server.close(); cimdServer.close(); });

const form = (o: Record<string, string | string[]>, cookie = "") => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) for (const x of [v].flat()) p.append(k, x);
  return { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: p.toString(), redirect: "manual" as const };
};

async function authorize(clientId: string, grant: string[], password = "correct horse battery staple") {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge,
                                  code_challenge_method: "S256", state: "st4te", resource: `${base}/mcp`, scope: "context" });
  const page = await fetch(`${base}/authorize?${q}`);
  expect(page.status).toBe(200);
  const browser = page.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");   // this browser's transaction cookie
  const txn = (await page.text()).match(/name="txn" value="([^"]+)"/)![1];
  const login = await fetch(`${base}/consent/login`, form({ txn, user: "sarah", password }, browser));
  if (login.status !== 200) return { login };
  const session = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const consent = await login.text();
  const approve = await fetch(`${base}/consent/approve`, form({ txn, grant, default: "~", decision: "allow" }, `${browser}; ${session}`));
  const loc = new URL(approve.headers.get("location")!);
  const tokenRes = await fetch(`${base}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code: loc.searchParams.get("code")!, code_verifier: verifier, client_id: clientId,
                                redirect_uri: REDIRECT, resource: `${base}/mcp` }).toString() });
  return { login, consent, loc, tokens: await tokenRes.json() as { access_token: string; refresh_token: string } };
}

async function mcp(accessToken: string) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${accessToken}` } } }));
  return client;
}

describe("hosted mode: OAuth 2.1 + Streamable HTTP (§9.2)", () => {
  it("answers unauthenticated requests with 401 and RFC 9728 discovery", async () => {
    const r = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain("resource_metadata=");
    const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
    expect(prm.resource).toBe(`${base}/mcp`);
    expect(prm.authorization_servers).toHaveLength(1);
    const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    expect(as).toMatchObject({ client_id_metadata_document_supported: true, code_challenge_methods_supported: ["S256"] });
    expect(as.token_endpoint_auth_methods_supported).toContain("none");
  });

  it("connects a CIMD client end to end and scopes it to the granted spaces", async () => {
    const { loc, consent, tokens } = await authorize(cimdUrl, ["~", "novapay"]);
    expect(consent).toContain("novapay/leadership");        // owner sees the restricted space to grant explicitly
    expect(loc!.searchParams.get("state")).toBe("st4te");
    expect(loc!.searchParams.get("iss")).toBe(`${base}/`);

    const client = await mcp(tokens!.access_token);
    expect(client.getInstructions()).toContain("get_context_brief");
    const r = await client.callTool({ name: "remember", arguments: { memories: [
      { kind: "decision", text: "Ship the card-sync rewrite behind a flag.", space: "novapay" },
      { kind: "fact", text: "Board meeting moved to Thursday.", space: "novapay/leadership" },
    ] } });
    expect(r.structuredContent).toMatchObject({ created: [{ space: "novapay" }], skipped: [{ code: "forbidden_space" }] });
    const spaces = JSON.parse(((await client.readResource({ uri: "cf://spaces" })).contents[0] as { text: string }).text);
    expect(spaces.spaces.map((s: { path: string }) => s.path)).toEqual(["~", "novapay"]);
    await client.close();
  });

  it("supports Dynamic Client Registration as a fallback, and rotates refresh tokens", async () => {
    const reg = await (await fetch(`${base}/register`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Legacy client", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }) })).json();
    expect(reg.client_id).toMatch(/^dcr_/);
    const { tokens } = await authorize(reg.client_id, ["~"]);
    const refresh = (rt: string) => fetch(`${base}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: rt, client_id: reg.client_id }).toString() });
    const r1 = await refresh(tokens!.refresh_token);
    expect(r1.status).toBe(200);
    const next = await r1.json();
    expect((await refresh(tokens!.refresh_token)).status).toBe(400); // the old one is spent
    const client = await mcp(next.access_token);
    const b = await client.callTool({ name: "get_context_brief", arguments: {} });
    expect((b.content as { text: string }[])[0].text).toContain("Sarah Chen");
    await client.close();
  });

  it("ties the consent flow to the browser that started it", async () => {
    // An attacker starts an authorization and sends the victim the link: without the attacker's cookie the
    // victim's browser can't continue it, and the attacker can't approve a transaction someone else signed in to.
    const verifier = randomBytes(32).toString("base64url");
    const q = new URLSearchParams({ response_type: "code", client_id: cimdUrl, redirect_uri: REDIRECT, state: "x", resource: `${base}/mcp`,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" });
    const page = await fetch(`${base}/authorize?${q}`);
    const attacker = page.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const txn = (await page.text()).match(/name="txn" value="([^"]+)"/)![1];
    expect((await fetch(`${base}/consent/login`, form({ txn, user: "sarah", password: "correct horse battery staple" }))).status).toBe(400); // victim, no cookie
    const victim = await fetch(`${base}/consent/login`, form({ txn, user: "sarah", password: "correct horse battery staple" }, attacker));
    expect(victim.status).toBe(200);                         // (only possible here because the test reuses the cookie)
    const approve = await fetch(`${base}/consent/approve`, form({ txn, grant: "~", default: "~", decision: "allow" }, attacker)); // no session
    expect(approve.status).toBe(400);
    const crossSite = await fetch(`${base}/consent/login`, { ...form({ txn, user: "sarah", password: "x" }, attacker), headers: {
      "content-type": "application/x-www-form-urlencoded", cookie: attacker, origin: "https://evil.example" } });
    expect(crossSite.status).toBe(403);
  });

  it("rejects a wrong password and a forged token", async () => {
    const { login } = await authorize(cimdUrl, ["~"], "wrong password!!");
    expect(login.status).toBe(401);
    const r = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer forged" }, body: "{}" });
    expect(r.status).toBe(401);
  });
});
