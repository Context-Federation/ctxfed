import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CF } from "../src/cf.js";
import { addUser, setPassword } from "../src/hosted/accounts.js";
import { createHostedApp } from "../src/hosted/server.js";

// A stand-in for ChatGPT: a Client ID Metadata Document with private_key_jwt and a published key set.
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
const REDIRECT = "http://127.0.0.1:9/connector_platform_oauth_redirect";
let base: string, clientId: string, server: Server, clientHost: Server;

beforeAll(async () => {
  clientHost = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/oauth/client.json") {
      res.end(JSON.stringify({ client_id: clientId, client_name: "ChatGPT", redirect_uris: [REDIRECT], token_endpoint_auth_method: "private_key_jwt",
                               token_endpoint_auth_signing_alg: "RS256", jwks_uri: clientId.replace("client.json", "jwks.json"),
                               grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }));
    } else if (req.url === "/oauth/jwks.json") {
      res.end(JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1", use: "sig", alg: "RS256" }] }));
    } else { res.statusCode = 404; res.end("{}"); }
  });
  await new Promise<void>((r) => clientHost.listen(0, "127.0.0.1", r));
  clientId = `http://127.0.0.1:${(clientHost.address() as AddressInfo).port}/oauth/client.json`;

  const cf = new CF();
  addUser(cf, "sarah", "Sarah Chen");
  setPassword(cf, "sarah", "correct horse battery staple");
  server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  server.on("request", createHostedApp(cf, { baseUrl: new URL(base), allowInsecureCimd: true }).app);
});
afterAll(() => { server.close(); clientHost.close(); });

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
function assertion(over: Record<string, unknown> = {}, key = privateKey, kid = "k1") {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: "RS256", typ: "JWT", kid });
  const body = b64({ iss: clientId, sub: clientId, aud: `${base}/token`, iat: now, exp: now + 300, jti: randomUUID(), ...over });
  return `${head}.${body}.${sign("sha256", Buffer.from(`${head}.${body}`), key).toString("base64url")}`;
}
const form = (o: Record<string, string>, cookie = "") => ({ method: "POST", redirect: "manual" as const,
  headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: new URLSearchParams(o).toString() });

async function authorizationCode() {
  const verifier = randomBytes(32).toString("base64url");
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, state: "s", resource: `${base}/mcp`,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" });
  const page = await fetch(`${base}/authorize?${q}`);
  expect(page.status).toBe(200);
  const browser = page.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const txn = (await page.text()).match(/name="txn" value="([^"]+)"/)![1];
  const login = await fetch(`${base}/consent/login`, form({ txn, user: "sarah", password: "correct horse battery staple" }, browser));
  const session = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const approve = await fetch(`${base}/consent/approve`, { ...form({ txn, default: "~", decision: "allow" }, `${browser}; ${session}`),
    body: new URLSearchParams([["txn", txn], ["grant", "~"], ["default", "~"], ["decision", "allow"]]).toString() });
  return { code: new URL(approve.headers.get("location")!).searchParams.get("code")!, verifier };
}
const token = (body: Record<string, string>) => fetch(`${base}/token`, form(body));

describe("private_key_jwt clients (ChatGPT)", () => {
  it("advertises private_key_jwt and accepts the metadata document", async () => {
    const meta = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    expect(meta.token_endpoint_auth_methods_supported).toContain("private_key_jwt");
    expect(meta.token_endpoint_auth_signing_alg_values_supported).toContain("RS256");
    const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: "x".repeat(43), code_challenge_method: "S256" });
    expect((await fetch(`${base}/authorize?${q}`)).status).toBe(200);
  });

  it("issues tokens for a valid client assertion, and refreshes with one", async () => {
    const { code, verifier } = await authorizationCode();
    const r = await token({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: REDIRECT, resource: `${base}/mcp`,
                            client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer", client_assertion: assertion() });
    expect(r.status).toBe(200);
    const t = await r.json();
    expect(t.access_token).toBeTruthy();
    const refreshed = await token({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: clientId,
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer", client_assertion: assertion({ aud: base }) });
    expect(refreshed.status).toBe(200);
  });

  it("refuses missing, forged, replayed, expired and misaddressed assertions", async () => {
    const jwtType = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
    const cases: [string, Record<string, string>][] = [
      ["without an assertion", { client_id: clientId }],
      ["signed with another key", { client_assertion_type: jwtType, client_assertion: assertion({}, other.privateKey) }],
      ["for another server", { client_assertion_type: jwtType, client_assertion: assertion({ aud: "https://evil.example/token" }) }],
      ["expired", { client_assertion_type: jwtType, client_assertion: assertion({ exp: Math.floor(Date.now() / 1000) - 600 }) }],
      ["claiming another client", { client_assertion_type: jwtType, client_assertion: assertion({ sub: "someone-else" }) }],
    ];
    for (const [label, auth] of cases) {
      const { code, verifier } = await authorizationCode();
      const r = await token({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: REDIRECT, ...auth });
      expect(r.status, label).toBe(401);
      expect((await r.json()).error, label).toBe("invalid_client");
    }
    const once = assertion();
    const a = await authorizationCode();
    expect((await token({ grant_type: "authorization_code", code: a.code, code_verifier: a.verifier, redirect_uri: REDIRECT, client_assertion_type: jwtType, client_assertion: once })).status).toBe(200);
    const b = await authorizationCode();
    const replay = await token({ grant_type: "authorization_code", code: b.code, code_verifier: b.verifier, redirect_uri: REDIRECT, client_assertion_type: jwtType, client_assertion: once });
    expect(replay.status).toBe(401);
    expect((await replay.json()).error_description).toMatch(/already used/);
  });
});
