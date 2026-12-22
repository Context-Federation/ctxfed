import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CF } from "../src/cf.js";
import { addMember, addUser, cancelSpaceInvite, createSharedSpace, deleteUser, inviteEmail, invitesForUser, inviteToSpace, setSpaceRole } from "../src/hosted/accounts.js";
import { createHostedApp, type HostedOptions } from "../src/hosted/server.js";
import { identitiesForUser, providersFromEnv, signupAllowed, signupPolicyFromEnv } from "../src/hosted/signin.js";

// ---- a fake OpenID Connect provider ----------------------------------------------
let idp: Server;
let idpBase: string;
const CLIENT_ID = "cf-test-client";
const pendingCodes = new Map<string, { claims: Record<string, unknown>; challenge: string; redirect: string }>();

const jwt = (claims: Record<string, unknown>) =>
  [{ alg: "RS256", typ: "JWT" }, claims].map((x) => Buffer.from(JSON.stringify(x)).toString("base64url")).join(".") + ".c2ln";

beforeAll(async () => {
  idp = createServer(async (req, res) => {
    const url = new URL(req.url!, idpBase);
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/.well-known/openid-configuration") {
      res.end(JSON.stringify({ issuer: idpBase, authorization_endpoint: `${idpBase}/authorize`, token_endpoint: `${idpBase}/token` }));
      return;
    }
    if (url.pathname === "/token" && req.method === "POST") {
      let body = "";
      for await (const c of req) body += c;
      const p = new URLSearchParams(body);
      const entry = pendingCodes.get(p.get("code") ?? "");
      pendingCodes.delete(p.get("code") ?? "");
      const verifierOk = entry && createHash("sha256").update(p.get("code_verifier") ?? "").digest("base64url") === entry.challenge;
      if (!entry || !verifierOk || p.get("client_secret") !== "s3cret" || p.get("redirect_uri") !== entry.redirect) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: "invalid_grant" }));
        return;
      }
      res.end(JSON.stringify({ access_token: "x", token_type: "Bearer", id_token: jwt(entry.claims) }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
  idpBase = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
});
afterAll(() => idp.close());

// ---- helpers -----------------------------------------------------------------------
async function hosted(opts: Partial<HostedOptions>, setup?: (cf: CF) => void) {
  const cf = new CF();
  setup?.(cf);
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { app } = createHostedApp(cf, {
    baseUrl: new URL(base), allowInsecureCimd: true, allowInsecureIssuer: true,
    oidc: [{ id: "acme", label: "Acme ID", issuer: idpBase, clientId: CLIENT_ID, clientSecret: "s3cret" }], ...opts,
  });
  server.on("request", app);
  // A DCR client to drive /authorize.
  const reg = await (await fetch(`${base}/register`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Test", redirect_uris: ["http://127.0.0.1:9/cb"], token_endpoint_auth_method: "none" }) })).json();
  return { cf, base, clientId: reg.client_id as string, close: () => server.close() };
}

async function startAuthorize(base: string, clientId: string) {
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: "http://127.0.0.1:9/cb", state: "s",
    code_challenge: createHash("sha256").update("v".repeat(43)).digest("base64url"), code_challenge_method: "S256", resource: `${base}/mcp` });
  const res = await fetch(`${base}/authorize?${q}`);
  const page = await res.text();
  const txn = page.match(/name="txn" value="([^"]+)"|txn=([^"&]+)"/)!.slice(1).find(Boolean)!;
  browserCookies.set(txn, res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; "));
  return { page, txn };
}

/** The transaction cookie each authorization set in its "browser". */
const browserCookies = new Map<string, string>();

/** Runs "Continue with Acme ID" and returns the callback response. `tweak` changes the ID token or the request. */
async function signIn(base: string, txn: string, claims: Record<string, unknown>,
                      tweak: { claims?: (c: Record<string, unknown>) => Record<string, unknown>; cookie?: string } = {}) {
  const browser = browserCookies.get(txn) ?? "";
  const start = await fetch(`${base}/signin/acme?txn=${encodeURIComponent(txn)}`, { redirect: "manual", headers: { cookie: browser } });
  expect(start.status).toBe(302);
  const to = new URL(start.headers.get("location")!);
  expect(to.origin + to.pathname).toBe(`${idpBase}/authorize`);
  const cookie = start.headers.get("set-cookie")!.split(";")[0];
  expect(start.headers.get("set-cookie")).toMatch(/HttpOnly; SameSite=Lax/);
  const code = randomBytes(8).toString("hex");
  const base_claims = { iss: idpBase, aud: CLIENT_ID, exp: Math.floor(Date.now() / 1000) + 300, nonce: to.searchParams.get("nonce"), ...claims };
  pendingCodes.set(code, { claims: tweak.claims ? tweak.claims(base_claims) : base_claims,
                           challenge: to.searchParams.get("code_challenge")!, redirect: to.searchParams.get("redirect_uri")! });
  return fetch(`${base}/signin/acme/callback?code=${code}&state=${to.searchParams.get("state")}`,
               { headers: { cookie: `${tweak.cookie ?? cookie}; ${browser}` }, redirect: "manual" });
}

// ---- tests ---------------------------------------------------------------------------
describe("sign-in with an OpenID Connect provider", () => {
  it("shows provider buttons, and can hide the password form", async () => {
    const h = await hosted({ passwordLogin: false, legal: { terms: "https://example.com/terms", privacy: "https://example.com/privacy" } });
    const { page } = await startAuthorize(h.base, h.clientId);
    expect(page).toContain("Continue with Acme ID");
    expect(page).toContain('By continuing, you agree to the <a href="https://example.com/terms">Terms</a> and the <a href="https://example.com/privacy">Privacy policy</a>.');
    expect(page).not.toContain('type="password"');
    expect((await fetch(`${h.base}/consent/login`, { method: "POST" })).status).toBe(404);
    h.close();
  });

  it("signs up a new person under an open policy, then recognises them next time", async () => {
    let signedUp: string | undefined;
    const h = await hosted({ signup: "open", onSignup: (u) => { signedUp = u; } });
    const who = { sub: "acme-123", email: "Sarah.Chen@NovaPay.example", email_verified: true, name: "Sarah Chen" };
    const r1 = await signIn(h.base, (await startAuthorize(h.base, h.clientId)).txn, who);
    expect(r1.status).toBe(200);
    const consent = await r1.text();
    expect(consent).toContain("Let Test use your context?");
    expect(consent).toContain('value="~"');
    expect(signedUp).toMatch(/^usr_[0-9a-z]{26}$/);                 // opaque: nothing from the email
    const sarahId = signedUp!;
    expect(h.cf.store.user(sarahId)?.label).toBe("Sarah Chen");
    expect(identitiesForUser(h.cf, sarahId)).toMatchObject([{ subject: "acme-123", email: "sarah.chen@novapay.example" }]);

    signedUp = undefined;
    const r2 = await signIn(h.base, (await startAuthorize(h.base, h.clientId)).txn, { ...who, email: "changed@elsewhere.example" });
    expect(r2.status).toBe(200);
    expect(signedUp).toBeUndefined();                         // same subject → same account, no new sign-up
    expect(h.cf.store.db.prepare("SELECT COUNT(*) AS n FROM users").get()).toEqual({ n: 1 });
    h.close();
  });

  it("with sign-up off, only invited emails get in, and only when verified", async () => {
    const h = await hosted({ signup: "off" }, (cf) => {
      addUser(cf, "rob", "Rob Lind");
      inviteEmail(cf, "rob", "rob@novapay.example");
      createSharedSpace(cf, { path: "novapay", owner: "rob" });
    });
    const stranger = await signIn(h.base, (await startAuthorize(h.base, h.clientId)).txn, { sub: "x1", email: "eve@evil.example", email_verified: true });
    expect(stranger.status).toBe(403);
    expect(await stranger.text()).toContain("no account for eve@evil.example");

    const unverified = await signIn(h.base, (await startAuthorize(h.base, h.clientId)).txn, { sub: "x2", email: "rob@novapay.example", email_verified: false });
    expect(unverified.status).toBe(403);

    const rob = await signIn(h.base, (await startAuthorize(h.base, h.clientId)).txn, { sub: "rob-sub", email: "rob@novapay.example", email_verified: true });
    expect(rob.status).toBe(200);
    expect(await rob.text()).toContain("novapay");
    expect(identitiesForUser(h.cf, "rob")).toHaveLength(1);
    h.close();
  });

  it("rejects a wrong nonce, audience or issuer, an expired token, and a callback from another browser", async () => {
    const h = await hosted({ signup: "open" });
    const who = { sub: "s", email: "a@b.example", email_verified: true };
    const cases: [string, Parameters<typeof signIn>[3]][] = [
      ["nonce mismatch", { claims: (c) => ({ ...c, nonce: "replayed" }) }],
      ["audience mismatch", { claims: (c) => ({ ...c, aud: "someone-else" }) }],
      ["issuer mismatch", { claims: (c) => ({ ...c, iss: "https://evil.example" }) }],
      ["token expired", { claims: (c) => ({ ...c, exp: 1000 }) }],
      ["different browser", { cookie: "cf_signin=nope" }],
    ];
    for (const [reason, tweak] of cases) {
      const r = await signIn(h.base, (await startAuthorize(h.base, h.clientId)).txn, who, tweak);
      expect(r.status, reason).toBe(400);
      expect(await r.text(), reason).toContain(reason);
    }
    expect(h.cf.store.user("a")).toBeUndefined();
    h.close();
  });
});

describe("web sign-in with a provider", () => {
  it("a provider this server doesn't have is a page that doesn't exist", async () => {
    const h = await hosted({ signup: "open" });
    for (const path of ["/signin/nobody", "/signin/nobody?return=/app/", "/signin/__proto__"]) {
      const r = await fetch(h.base + path, { redirect: "manual", headers: { accept: "text/html" } });
      expect(r.status, path).toBe(404);
      const page = await r.text();
      expect(page).toContain("Go to the sign-in page to choose how to sign in.");
      expect(page).toMatch(/<a class="btn" href="\/login"[^>]*>Sign in</);
    }
    h.close();
  });

  it("signs in to the web pages and returns to the requested page with a session", async () => {
    const h = await hosted({ signup: "open" });
    const start = await fetch(`${h.base}/signin/acme?return=${encodeURIComponent("/review")}`, { redirect: "manual" });
    expect(start.status).toBe(302);
    const to = new URL(start.headers.get("location")!);
    const code = randomBytes(8).toString("hex");
    pendingCodes.set(code, { claims: { iss: idpBase, aud: CLIENT_ID, exp: Math.floor(Date.now() / 1000) + 300, nonce: to.searchParams.get("nonce"),
                                       sub: "web-1", email: "web@x.example", email_verified: true },
                             challenge: to.searchParams.get("code_challenge")!, redirect: to.searchParams.get("redirect_uri")! });
    const cb = await fetch(`${h.base}/signin/acme/callback?code=${code}&state=${to.searchParams.get("state")}`,
                           { headers: { cookie: start.headers.get("set-cookie")!.split(";")[0] }, redirect: "manual" });
    expect(cb.status).toBe(302);
    expect(cb.headers.get("location")).toBe("/review");
    const session = cb.headers.getSetCookie().find((c) => c.startsWith("cf_session="))!.split(";")[0];
    const me = await fetch(`${h.base}/api/v1/me`, { headers: { cookie: session } });
    expect(me.status).toBe(200);
    expect(((await me.json()) as { email: string }).email).toBe("web@x.example");
    h.close();
  });
});

describe("shared spaces in the browser", () => {
  const sessionFrom = (r: Response) => r.headers.getSetCookie().find((c) => c.startsWith("cf_session="))!.split(";")[0];
  const form = (base: string, path: string, cookie: string, body: Record<string, string>) => fetch(`${base}${path}`, { method: "POST", redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: new URLSearchParams(body).toString() })
    .then((r) => decodeURIComponent(r.headers.get("location") ?? ""));

  it("create, invite by email, join only by accepting on a verified sign-in, manage members", async () => {
    const { spacesForUser, spaceMembers } = await import("../src/hosted/accounts.js");
    const { userByVerifiedEmail } = await import("../src/hosted/signin.js");
    const idOf = (email: string) => userByVerifiedEmail(h.cf, email) ?? "";
    const h = await hosted({ signup: "open", beforeCreateSpace: (u) => (u === idOf("bob@novapay.example") ? "Bob's plan allows no more shared spaces" : undefined) });
    const sarah = sessionFrom(await signIn(h.base, (await startAuthorize(h.base, h.clientId)).txn, { sub: "s1", email: "sarah@novapay.example", email_verified: true }));
    const call = async (cookie: string, method: string, path: string, body?: unknown) => {
      const csrf = ((await (await fetch(`${h.base}/api/v1/me`, { headers: { cookie } })).json()) as { csrf: string }).csrf;
      const r = await fetch(`${h.base}/api/v1${path}`, { method, headers: { cookie, "x-csrf-token": csrf, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return JSON.stringify(await r.json());
    };
    const enc = encodeURIComponent;

    expect(await call(sarah, "POST", "/spaces", { name: "family", description: "Home stuff" })).toContain("Created family");
    expect(await call(sarah, "POST", "/spaces", { name: "family" })).toContain("is taken");
    expect(await call(sarah, "POST", "/spaces/family/invites", { email: "Bob@NovaPay.example", role: "editor" })).toContain("bob@novapay.example is invited. We don't send emails");
    expect(await call(sarah, "POST", "/spaces/family/invites", { email: "zoe@novapay.example", role: "reader" })).toContain("zoe@novapay.example is invited");
    expect(await call(sarah, "GET", "/spaces/family/overview")).toContain("bob@novapay.example");

    expect(await call(sarah, "POST", "/spaces", { name: "Announcements", slug: "family/announcements" })).toContain("Use lowercase letters");
    const bobRes = await signIn(h.base, (await startAuthorize(h.base, h.clientId)).txn, { sub: "b1", email: "bob@novapay.example", email_verified: true });
    expect(await bobRes.text()).not.toContain('value="family"');                   // invited, not joined: nothing on the consent page yet
    expect(spacesForUser(h.cf, idOf("bob@novapay.example")).map((x) => x.path)).not.toContain("family");
    await signIn(h.base, (await startAuthorize(h.base, h.clientId)).txn, { sub: "z1", email: "zoe@novapay.example", email_verified: false });
    const zoe = (h.cf.store.db.prepare("SELECT user FROM identities WHERE subject = 'z1'").get() as { user: string }).user;
    expect(spacesForUser(h.cf, zoe).map((x) => x.path)).not.toContain("family"); // unverified email doesn't redeem invites

    const bob = sessionFrom(bobRes);
    expect(await call(bob, "GET", "/spaces")).toContain('"invitations":[{"space":"family","name":"family"');
    expect(await call(bob, "POST", "/invitations/family", { answer: "accept" })).toContain("You joined family");
    expect(spacesForUser(h.cf, idOf("bob@novapay.example")).map((x) => x.path)).toContain("family");
    expect(await call(bob, "POST", "/invitations/family", { answer: "accept" })).toContain("no longer there");
    expect(await call(bob, "POST", "/spaces/family/invites", { email: "eve@x.example", role: "owner" })).toContain("Only owners");
    expect(await call(bob, "POST", "/spaces", { name: "bobs" })).toContain("no more shared spaces");

    const sarahId = idOf("sarah@novapay.example");
    expect(await call(sarah, "PUT", `/spaces/family/members/${enc(sarahId)}`, { role: "reader" })).toContain("at least one owner");
    expect(await call(sarah, "DELETE", `/spaces/family/members/${enc(idOf("bob@novapay.example"))}`)).toContain("Removed");
    expect(spaceMembers(h.cf, "family").map((m) => m.user)).toEqual([sarahId]);
    h.close();
  });
});

describe("invite-only sign-up (allowSignup)", () => {
  it("open sign-up stops at the daily cap; people who already have an account still get in", async () => {
    const h = await hosted({ signup: "open", maxSignupsPerDay: 1 });
    const first = { sub: "u1", email: "one@x.example", email_verified: true };
    expect((await signIn(h.base, (await startAuthorize(h.base, h.clientId)).txn, first)).status).toBe(200);
    const second = await signIn(h.base, (await startAuthorize(h.base, h.clientId)).txn, { sub: "u2", email: "two@x.example", email_verified: true });
    expect(second.status).not.toBe(200);
    expect(await second.text()).toContain("places are taken");
    expect((await signIn(h.base, (await startAuthorize(h.base, h.clientId)).txn, first)).status).toBe(200);
    h.close();
  });

  it("lets in only verified emails the product allows, and says why others can't", async () => {
    const allowed = new Set(["friend@x.example"]);
    const h = await hosted({ signup: "off", allowSignup: (id) => allowed.has(id.email ?? ""), noAccountMessage: "Invite-only for now." });
    const stranger = await signIn(h.base, (await startAuthorize(h.base, h.clientId)).txn, { sub: "s1", email: "stranger@x.example", email_verified: true });
    expect(stranger.status).toBe(403);
    expect(await stranger.text()).toContain("Invite-only for now.");
    const unverified = await signIn(h.base, (await startAuthorize(h.base, h.clientId)).txn, { sub: "f0", email: "friend@x.example", email_verified: false });
    expect(unverified.status).toBe(403);                               // an unverified email never counts
    const friend = await signIn(h.base, (await startAuthorize(h.base, h.clientId)).txn, { sub: "f1", email: "friend@x.example", email_verified: true });
    expect(friend.status).toBe(200);
    h.close();
  });
});

describe("an invitation to a space as the way in", () => {
  const person = (n: string, email = `${n}@x.example`, email_verified = true) => ({ sub: n, email, email_verified });
  /** Sarah owns choir, on a server where people come by invitation. */
  const choir = async (opts: Partial<HostedOptions> = {}) => {
    const h = await hosted(opts, (cf) => { for (const u of ["sarah", "mia"]) addUser(cf, u, u); createSharedSpace(cf, { path: "choir", owner: "sarah" }); });
    const arrive = async (claims: Record<string, unknown>) => signIn(h.base, (await startAuthorize(h.base, h.clientId)).txn, claims);
    return { ...h, arrive, invite: (email: string, by = "sarah") => inviteToSpace(h.cf, "choir", email, "editor", by) };
  };

  it("opens an account for the invited address only, verified, while the invitation waits; joining stays a choice", async () => {
    const h = await choir();
    h.invite("Rob@x.example"); h.invite("ana@x.example"); h.invite("tom@x.example");
    expect((await h.arrive(person("eve"))).status).toBe(403);
    expect((await h.arrive(person("rob0", "rob@x.example", false))).status).toBe(403);
    expect((await h.arrive(person("rob"))).status).toBe(200);
    const rob = (h.cf.store.db.prepare("SELECT user FROM identities WHERE subject = 'rob'").get() as { user: string }).user;
    expect(invitesForUser(h.cf, rob)).toMatchObject([{ space: "choir" }]);
    expect(h.cf.store.members().some((m) => m.user === rob)).toBe(false);
    // Taken back, or from someone who doesn't own the space any more: no way in.
    cancelSpaceInvite(h.cf, "choir", "ana@x.example");
    expect((await h.arrive(person("ana"))).status).toBe(403);
    addMember(h.cf, "choir", "mia", "owner"); setSpaceRole(h.cf, "choir", "sarah", "editor");
    expect((await h.arrive(person("tom"))).status).toBe(403);
    h.close();
  });

  const userOf = (h: { cf: CF }, sub: string) => (h.cf.store.db.prepare("SELECT user FROM identities WHERE subject = ?").get(sub) as { user: string }).user;

  it("stops at a number of accounts per owner and says why; deleting one doesn't make room for the next", async () => {
    const h = await choir({ invitesOpenAccounts: { perOwner: 1 } });
    for (const n of ["one", "two", "three"]) h.invite(`${n}@x.example`);
    expect((await h.arrive(person("one"))).status).toBe(200);
    const full = await h.arrive(person("two"));
    expect(full.status).toBe(429);
    expect(await full.text()).toContain("the person who invited you");
    // Someone else's invitation still works.
    addMember(h.cf, "choir", "mia", "owner"); h.invite("three@x.example", "mia");
    expect((await h.arrive(person("three"))).status).toBe(200);
    const one = userOf(h, "one"); deleteUser(h.cf, one);
    expect((await h.arrive(person("two"))).status).toBe(429);
    expect(JSON.stringify(h.cf.store.db.prepare("SELECT * FROM invited_signups").all())).not.toContain(one);
    h.close();
  });

  it("counts whom new people invite in turn towards the same owner, so a chain of invitations ends too", async () => {
    const h = await choir({ invitesOpenAccounts: { perOwner: 2 } });
    h.invite("a@x.example"); expect((await h.arrive(person("a"))).status).toBe(200);
    const a = userOf(h, "a"); createSharedSpace(h.cf, { path: "from-a", owner: a });
    inviteToSpace(h.cf, "from-a", "b@x.example", "owner", a); expect((await h.arrive(person("b"))).status).toBe(200);
    const b = userOf(h, "b"); createSharedSpace(h.cf, { path: "from-b", owner: b });
    inviteToSpace(h.cf, "from-b", "c@x.example", "owner", b); expect((await h.arrive(person("c"))).status).toBe(429);
    // Also when the ones in between have gone.
    deleteUser(h.cf, a);
    expect((await h.arrive(person("c"))).status).toBe(429);
    h.close();
  });

  it("opens nothing for an old invitation, and no second account for someone who has one", async () => {
    const h = await choir();
    h.invite("tom@x.example");
    h.cf.store.db.prepare("UPDATE space_invites SET created_at = '2024-05-01T00:00:00.000Z'").run();
    const old = await h.arrive(person("tom"));
    expect(old.status).toBe(403); expect(await old.text()).toContain("more than 30 days old");
    h.invite("tom@x.example");
    expect((await h.arrive(person("tom"))).status).toBe(200);
    // The same address with another way of signing in.
    h.invite("tom@x.example");
    const users = h.cf.store.users().length, twice = await h.arrive(person("tom-again", "tom@x.example"));
    expect(twice.status).toBe(403); expect(await twice.text()).toContain("You already have an account here with this address");
    expect(h.cf.store.users()).toHaveLength(users);
    h.close();
  });

  it("deleting an account takes the invitations waiting for it along, so signing in again doesn't bring it back", async () => {
    const h = await choir();
    h.invite("tom@x.example"); await h.arrive(person("tom")); h.invite("tom@x.example");
    deleteUser(h.cf, userOf(h, "tom"));
    expect((await h.arrive(person("tom"))).status).toBe(403);
    h.close();
  });

  it("holds the day's places also when several people arrive at once", async () => {
    const h = await choir({ maxSignupsPerDay: 1, onSignup: () => new Promise((r) => setTimeout(r, 50)) });
    for (const n of ["one", "two", "three"]) h.invite(`${n}@x.example`);
    const got = (await Promise.all(["one", "two", "three"].map((n) => h.arrive(person(n))))).map((r) => r.status).sort();
    expect(got).toEqual([200, 429, 429]);
    h.close();
  });

  it("counts towards the day's places, and is off where sign-up works by domain or was turned off", async () => {
    const day = await choir({ maxSignupsPerDay: 1 });
    day.invite("one@x.example"); day.invite("two@x.example");
    expect((await day.arrive(person("one"))).status).toBe(200);
    expect((await day.arrive(person("two"))).status).toBe(429);
    day.close();
    for (const opts of [{ invitesOpenAccounts: false }, { signup: { domains: ["novapay.example"] } }]) {
      const h = await choir(opts); h.invite("rob@x.example");
      expect((await h.arrive(person("rob"))).status).toBe(403);
      h.close();
    }
    const both = await choir({ signup: { domains: ["novapay.example"] }, invitesOpenAccounts: true }); both.invite("rob@x.example");
    expect((await both.arrive(person("rob"))).status).toBe(200);
    both.close();
  });
});

describe("extension hooks", () => {
  it("beforeConnect can refuse a connection, with the reason on the consent page", async () => {
    const h = await hosted({ signup: "open", beforeConnect: (user) => `${h.cf.store.user(user)?.label} has reached the plan's connection limit` });
    const { txn } = await startAuthorize(h.base, h.clientId);
    const signedIn = await signIn(h.base, txn, { sub: "z", email: "zoe@x.example", email_verified: true, name: "zoe" });
    expect(signedIn.status).toBe(200);
    const session = signedIn.headers.getSetCookie().find((c) => c.startsWith("cf_session="))!.split(";")[0];
    const r = await fetch(`${h.base}/consent/approve`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie: `${browserCookies.get(txn)}; ${session}` },
      body: new URLSearchParams({ txn, grant: "~", default: "~", decision: "allow" }).toString(), redirect: "manual" });
    expect(r.status).toBe(403);
    expect(await r.text()).toContain("zoe has reached the plan&#39;s connection limit");
    h.close();
  });

  it("beforeTool can refuse a tool call with limit_exceeded", async () => {
    const { CFError } = await import("../src/types.js");
    const cf = new CF(undefined, { beforeTool: (_ctx, name) => { if (name === "remember") throw new CFError("limit_exceeded", "Free plan: 1,000 items"); } });
    addUser(cf, "sam", "Sam");
    const conn = { user: "sam", granted: ["~"], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "t" };
    const r = await cf.callTool(conn, "remember", { memories: [{ kind: "fact", text: "x" }] });
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toMatchObject({ error: { code: "limit_exceeded", message: "Free plan: 1,000 items" } });
    expect((await cf.callTool(conn, "get_context_brief", {})).isError).toBeFalsy();
  });
});

describe("sign-in configuration", () => {
  it("reads providers and the sign-up policy from the environment", () => {
    expect(providersFromEnv({ CF_OIDC_GOOGLE_CLIENT_ID: "g", CF_OIDC_GOOGLE_CLIENT_SECRET: "gs",
                              CF_OIDC_OKTA_CLIENT_ID: "o", CF_OIDC_OKTA_CLIENT_SECRET: "os", CF_OIDC_OKTA_ISSUER: "https://acme.okta.com" }))
      .toEqual([
        { id: "google", label: "Google", issuer: "https://accounts.google.com", clientId: "g", clientSecret: "gs" },
        { id: "okta", label: "okta", issuer: "https://acme.okta.com", clientId: "o", clientSecret: "os" },
      ]);
    expect(() => providersFromEnv({ CF_OIDC_OKTA_CLIENT_ID: "o", CF_OIDC_OKTA_CLIENT_SECRET: "x" })).toThrow(/ISSUER/);
    expect(signupPolicyFromEnv(undefined)).toBe("off");
    expect(signupPolicyFromEnv("domains:NovaPay.example, b.example")).toEqual({ domains: ["novapay.example", "b.example"] });
    const id = { issuer: "i", subject: "s", email: "x@novapay.example", emailVerified: true };
    expect(signupAllowed({ domains: ["novapay.example"] }, id)).toBe(true);
    expect(signupAllowed({ domains: ["novapay.example"] }, { ...id, emailVerified: false })).toBe(false);
  });
});
