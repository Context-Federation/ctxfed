// OAuth hygiene (code and refresh-token reuse, revocation by the right client), the nightly purge, and the
// per-connection /mcp rate limit.
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import { describe, expect, it } from "vitest";
import { CF } from "../src/cf.js";
import { addUser } from "../src/hosted/accounts.js";
import type { PendingAuthorization } from "../src/hosted/oauth.js";
import { purge } from "../src/hosted/purge.js";
import { createHostedApp } from "../src/hosted/server.js";

const client = (id: string) => ({ client_id: id, redirect_uris: ["http://127.0.0.1:9/cb"] }) as OAuthClientInformationFull;

function setup(extra: Record<string, unknown> = {}) {
  const cf = new CF();
  addUser(cf, "sarah", "Sarah");
  const hosted = createHostedApp(cf, { baseUrl: new URL("http://127.0.0.1:1"), purge: false, ...extra });
  const connect = () => {
    const txn: PendingAuthorization = { id: `t${Math.random()}`, client_id: "app-a", client_name: "App A", user: "sarah",
      params: { codeChallenge: "x", redirectUri: "http://127.0.0.1:9/cb" } } as PendingAuthorization;
    const code = new URL(hosted.provider.approve(txn, ["~"], "~", "http://127.0.0.1:1/")).searchParams.get("code")!;
    return code;
  };
  return { cf, hosted, provider: hosted.provider, connect };
}

describe("OAuth reuse detection", () => {
  it("a second use of an authorization code fails and revokes the connection it created", async () => {
    const { provider, connect } = setup();
    const code = connect();
    const t = await provider.exchangeAuthorizationCode(client("app-a"), code);
    const auth = await provider.verifyAccessToken(t.access_token);
    await expect(provider.exchangeAuthorizationCode(client("app-a"), code)).rejects.toThrow();
    expect(provider.connection(String(auth.extra!.connection))).toBeUndefined();
    await expect(provider.verifyAccessToken(t.access_token)).rejects.toThrow();
  });

  it("a rotated refresh token used again after the grace period revokes the connection", async () => {
    const { cf, provider, connect } = setup();
    const t = await provider.exchangeAuthorizationCode(client("app-a"), connect());
    const t2 = await provider.exchangeRefreshToken(client("app-a"), t.refresh_token!);
    // Immediate retry: refused, connection kept.
    await expect(provider.exchangeRefreshToken(client("app-a"), t.refresh_token!)).rejects.toThrow();
    await expect(provider.verifyAccessToken(t2.access_token)).resolves.toBeTruthy();
    // Much later: theft, everything for the connection ends.
    cf.store.db.prepare("UPDATE oauth_tokens SET used_at = used_at - 3600 WHERE used_at IS NOT NULL").run();
    await expect(provider.exchangeRefreshToken(client("app-a"), t.refresh_token!)).rejects.toThrow();
    await expect(provider.verifyAccessToken(t2.access_token)).rejects.toThrow();
    await expect(provider.exchangeRefreshToken(client("app-a"), t2.refresh_token!)).rejects.toThrow();
  });

  it("only the client a token was issued to can revoke it", async () => {
    const { provider, connect } = setup();
    const t = await provider.exchangeAuthorizationCode(client("app-a"), connect());
    await provider.revokeToken(client("app-b"), { token: t.access_token });
    await expect(provider.verifyAccessToken(t.access_token)).resolves.toBeTruthy();
    await provider.revokeToken(client("app-a"), { token: t.access_token });
    await expect(provider.verifyAccessToken(t.access_token)).rejects.toThrow();
  });
});

describe("purge", () => {
  it("removes expired rows, old usage and dead connections; keeps live ones and all context", async () => {
    const { cf, provider, connect } = setup();
    const live = await provider.exchangeAuthorizationCode(client("app-a"), connect());
    connect();                                                         // consent given, code never exchanged
    await cf.callTool({ user: "sarah", granted: ["~"], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "t" },
      "remember", { memories: [{ kind: "fact", text: "Keeps bees." }] });
    const db = cf.store.db;
    db.prepare("INSERT INTO usage (at, event, client, detail) VALUES (?, 'x', 'c', NULL)").run("2020-01-01T00:00:00.000Z");
    db.prepare("INSERT INTO web_sessions (hash, user, csrf, expires) VALUES ('h', 'sarah', 'c', 1)").run();
    const before = (db.prepare("SELECT COUNT(*) n FROM records").get() as { n: number }).n;

    // A day and an hour later the unexchanged code has expired and its connection is dead.
    const later = Date.now() + 25 * 3600_000;
    const n = purge(db, {}, later);
    expect(n.usage).toBe(1);
    expect(n.web_sessions).toBe(1);
    expect(n.oauth_codes).toBeGreaterThanOrEqual(1);
    expect(n.connections_expired).toBe(1);
    expect((db.prepare("SELECT COUNT(*) n FROM records").get() as { n: number }).n).toBe(before);
    // The live connection survives (its refresh token is valid for 30 days), even though the access token expired.
    const conns = db.prepare("SELECT COUNT(*) n FROM oauth_connections WHERE revoked_at IS NULL").get() as { n: number };
    expect(conns.n).toBe(1);
    expect(live.refresh_token).toBeTruthy();
    // Revoked connections are deleted after 90 days.
    expect(purge(db, {}, Date.now() + 120 * 86400_000).connections_deleted).toBe(1);
    // Idempotent.
    expect(Object.values(purge(db, {}, later)).reduce((a, b) => a + b, 0)).toBe(0);
  });
});

describe("/mcp rate limit", () => {
  it("limits per connection, not per server", async () => {
    const { hosted, provider, connect } = setup({ mcpRateLimit: 2 });
    const a = await provider.exchangeAuthorizationCode(client("app-a"), connect());
    const b = await provider.exchangeAuthorizationCode(client("app-a"), connect());
    const { createServer } = await import("node:http");
    const srv = createServer(hosted.app);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}/mcp`;
    const call = (tok: string) => fetch(url, { method: "POST", headers: { authorization: `Bearer ${tok}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) }).then((r) => r.status);
    try {
      expect([await call(a.access_token), await call(a.access_token), await call(a.access_token)]).toEqual([200, 200, 429]);
      expect(await call(b.access_token)).toBe(200);
    } finally { srv.close(); }
  });
});

describe("proof that a tool works", () => {
  it("knows the app family, keeps last read and last save to the minute, and counts the first read once", async () => {
    const { clientFamily } = await import("../src/hosted/oauth.js");
    const { clock } = await import("../src/util.js");
    expect(clientFamily("https://claude.ai/oauth/mcp-oauth-client-metadata", "Claude")).toBe("claude");
    expect(clientFamily("dcr_abc", "Claude Code (cf)")).toBe("claude-code");
    expect(clientFamily("dcr_x", "ChatGPT")).toBe("chatgpt");
    expect(clientFamily("dcr_y", "Cursor")).toBe("cursor");
    expect(clientFamily("dcr_z", "Codex")).toBe("codex");
    expect(clientFamily("dcr_z", "Zed")).toBe("other");
    const { cf, provider, connect } = setup();
    const t = await provider.exchangeAuthorizationCode(client("app-a"), connect());
    const id = String((await provider.verifyAccessToken(t.access_token)).extra!.connection);
    const one = () => provider.listConnections("sarah")[0];
    expect(one()).toMatchObject({ last_read_at: null, last_save_at: null, untracked: false });
    const real = clock.now, t0 = Date.now();
    try {
      clock.now = () => new Date(t0); provider.noteUse(id, "read");
      expect(one()).toMatchObject({ last_read_at: new Date(t0).toISOString(), last_save_at: null });
      clock.now = () => new Date(t0 + 59_000); provider.noteUse(id, "read"); provider.noteUse(id, "save");
      expect(one()).toMatchObject({ last_read_at: new Date(t0).toISOString(), last_save_at: new Date(t0 + 59_000).toISOString() });   // no second write within a minute
      clock.now = () => new Date(t0 + 61_000); provider.noteUse(id, "read");
      expect(one().last_read_at).toBe(new Date(t0 + 61_000).toISOString());
    } finally { clock.now = real; }
    const n = (name: string) => (cf.store.db.prepare("SELECT SUM(count) n FROM metrics_hourly WHERE kind = 'onboarding' AND name = ?").get(name) as { n: number }).n;
    expect(n("connected_other")).toBe(1);
    expect(n("setup_done_other")).toBe(1);
    // Connected before the server kept these times: "never read" would be a guess, so it says it doesn't know.
    cf.store.db.prepare("UPDATE oauth_connections SET last_read_at = NULL, created_at = '2026-01-01T00:00:00.000Z'").run();
    expect(one().untracked).toBe(true);
  });
});
