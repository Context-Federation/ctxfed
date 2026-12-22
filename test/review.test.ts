import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CF } from "../src/cf.js";
import { addMember, addUser, createSharedSpace, setPassword } from "../src/hosted/accounts.js";
import { pendingFor } from "../src/hosted/review.js";
import { safeReturn } from "../src/hosted/sessions.js";
import { createHostedApp } from "../src/hosted/server.js";
import type { Memory } from "../src/types.js";

let base: string;
let server: Server;
const cf = new CF();
const agent = (user: string, granted = ["~"]) => ({ user, granted, default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "claude-code" });

beforeAll(async () => {
  addUser(cf, "sarah", "Sarah Chen");
  setPassword(cf, "sarah", "correct horse battery staple");
  addUser(cf, "rob", "Rob Lind");
  setPassword(cf, "rob", "another long password");
  createSharedSpace(cf, { path: "novapay", owner: "sarah" });
  addMember(cf, "novapay", "rob", "reader");
  server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  server.on("request", createHostedApp(cf, { baseUrl: new URL(base) }).app);
});
afterAll(() => server.close());

const post = (path: string, body: Record<string, string>, cookie = "") =>
  fetch(`${base}${path}`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", cookie },
                            body: new URLSearchParams(body).toString() });

async function signIn(user: string, password: string) {
  const r = await post("/login", { user, password, return: "/review" });
  expect(r.status).toBe(303);
  expect(r.headers.get("location")).toBe("/review");
  return r.headers.get("set-cookie")!.split(";")[0];
}

async function csrfOf(cookie: string): Promise<string> {
  return ((await (await fetch(`${base}/api/v1/me`, { headers: { cookie } })).json()) as { csrf: string }).csrf;
}

const decide = (id: string, action: string, csrf: string, cookie: string) => fetch(`${base}/api/v1/review/${id}`, { method: "POST",
  headers: { cookie, "x-csrf-token": csrf, "content-type": "application/json" }, body: JSON.stringify({ action, seen: pendingFor(cf, "sarah").proposed.find((p) => p.id === id)?.seen }) });

async function propose(text: string, space = "~") {
  const r = await cf.callTool(agent("sarah", ["~", "novapay"]), "remember", { memories: [{ kind: "rule", text, space }] });
  const created = (r.structuredContent as { created: { id: string; state: string }[] }).created[0];
  expect(created.state).toBe("proposed");
  return created.id;
}

describe("web sign-in and the review page (§8.1)", () => {
  it("sends signed-out browsers to /login and back", async () => {
    const r = await fetch(`${base}/app/review`, { redirect: "manual" });
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe("/login?return=%2Fapp%2Freview");
    expect((await post("/login", { user: "sarah", password: "wrong password!!", return: "/review" })).status).toBe(401);
    expect(safeReturn("//evil.example/x")).toBe("/");
    expect(safeReturn("https://evil.example")).toBe("/");
    expect(safeReturn("/account?x=1")).toBe("/account?x=1");
  });

  it("lists proposed rules and confirms one, with a CSRF check", async () => {
    const id = await propose("Always run the payments test suite before pushing.");
    const cookie = await signIn("sarah", "correct horse battery staple");
    const page = JSON.stringify(await (await fetch(`${base}/api/v1/review`, { headers: { cookie } })).json());
    expect(page).toContain("Always run the payments test suite before pushing.");
    expect(page).toContain("claude-code");
    const csrf = await csrfOf(cookie);

    expect((await decide(id, "confirm", "forged-token-of-same-length", cookie)).status).toBe(403);
    expect((cf.store.get(id) as Memory).state).toBe("proposed");

    const ok = await decide(id, "confirm", csrf, cookie);
    expect(ok.status).toBe(200);
    const m = cf.store.get(id) as Memory;
    expect(m.state).toBe("confirmed");
    expect(m.provenance.confirmed_by).toMatchObject({ kind: "human", via: "review_ui", user: "sarah" });
  });

  it("rejects (deletes) a proposed rule; readers can't confirm shared rules", async () => {
    const id = await propose("Deploy on Fridays.", "novapay");
    const rob = await signIn("rob", "another long password");
    const robPage = JSON.stringify(await (await fetch(`${base}/api/v1/review`, { headers: { cookie: rob } })).json());
    expect(robPage).not.toContain("Deploy on Fridays.");             // reader of novapay
    const robCsrf = await csrfOf(rob);
    expect((await decide(id, "confirm", robCsrf, rob)).status).toBe(404);   // not his to confirm
    expect((cf.store.get(id) as Memory).state).toBe("proposed");

    const sarah = await signIn("sarah", "correct horse battery staple");
    const csrf = await csrfOf(sarah);
    await decide(id, "reject", csrf, sarah);
    expect(cf.store.get(id)).toBeUndefined();
  });

  it("the brief points to the review page while items wait", async () => {
    await propose("Use the staging database for experiments.");
    const r = await cf.callTool(agent("sarah", ["~", "novapay"]), "get_context_brief", {});
    expect(r.content[0].text).toMatch(new RegExp(`\\d+ pending review at ${base}/app/review`));
    expect((r.structuredContent as { pending_review: { url: string } }).pending_review.url).toBe(`${base}/app/review`);
  });

  it("sends anti-framing and CSP headers on every page", async () => {
    for (const path of ["/", "/login", "/review", "/.well-known/oauth-authorization-server"]) {
      const r = await fetch(`${base}${path}`, { redirect: "manual" });
      expect(r.headers.get("x-frame-options"), path).toBe("DENY");
      expect(r.headers.get("content-security-policy"), path).toContain("frame-ancestors 'none'");
      // "no-referrer" would make browsers send Origin: null on our own forms, which sameOrigin refuses.
      expect(r.headers.get("referrer-policy"), path).toBe("same-origin");
    }
  });

  it("names the tool that proposed something, not its client id URL", async () => {
    const { clientLabel } = await import("../src/hosted/review.js");
    cf.store.db.prepare("CREATE TABLE IF NOT EXISTS oauth_connections (id TEXT PRIMARY KEY, json TEXT NOT NULL, created_at TEXT NOT NULL, revoked_at TEXT)").run();
    cf.store.db.prepare("INSERT INTO oauth_connections (id, json, created_at) VALUES (?, ?, ?)").run("con_x",
      JSON.stringify({ id: "con_x", user: "sarah", client_id: "https://chatgpt.com/oauth/client.json", client_name: "ChatGPT" }), "2026-11-22");
    expect(clientLabel(cf, "https://chatgpt.com/oauth/client.json")).toBe("ChatGPT");
    expect(clientLabel(cf, "https://claude.ai/oauth/mcp-oauth-client-metadata")).toBe("claude.ai");
    expect(clientLabel(cf, "claude-code")).toBe("claude-code");
  });

  it("serves the favicon and touch icons, and pages link them", async () => {
    for (const [path, type] of [["/favicon.ico", "image/x-icon"], ["/icon.png", "image/png"], ["/apple-touch-icon.png", "image/png"]]) {
      const r = await fetch(`${base}${path}`);
      expect(r.status, path).toBe(200);
      expect(r.headers.get("content-type"), path).toContain(type);
      expect((await r.arrayBuffer()).byteLength, path).toBeLessThan(20_000);
    }
    expect(await (await fetch(`${base}/login`)).text()).toContain('<link rel="icon" href="/favicon.ico?v=2"');
  });

  it("signs out", async () => {
    const cookie = await signIn("sarah", "correct horse battery staple");
    expect((await post("/logout", { csrf: "forged" }, cookie)).status).toBe(403);
    const csrf = await csrfOf(cookie);
    const out = await post("/logout", { csrf }, cookie);
    expect(out.status).toBe(303);
    expect((await fetch(`${base}/api/v1/me`, { headers: { cookie } })).status).toBe(401);
  });
});
