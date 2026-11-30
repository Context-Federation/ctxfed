import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { CF } from "../src/cf.js";
import { addUser, setPassword } from "../src/hosted/accounts.js";
import { createHostedApp, routeName } from "../src/hosted/server.js";
import { setLogSink } from "../src/log.js";

afterEach(() => setLogSink(null));

describe("observability", () => {
  it("logs one line per tool call and request, with no content, and counts them", async () => {
    const lines: Record<string, unknown>[] = [];
    setLogSink((l) => lines.push(JSON.parse(l)));
    const cf = new CF();
    addUser(cf, "sarah", "Sarah"); setPassword(cf, "sarah", "correct horse battery staple");
    const conn = { user: "sarah", granted: ["~"], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "claude.ai" };
    await cf.callTool(conn, "remember", { memories: [{ kind: "fact", text: "My secret diary entry about Lisbon." }] });
    await cf.callTool(conn, "search", { query: "Lisbon diary" });
    await cf.callTool(conn, "no_such_tool", {});
    const tools = lines.filter((l) => l.event === "tool");
    expect(tools.map((l) => l.tool)).toEqual(["remember", "search", "no_such_tool"]);
    expect(tools[0]).toMatchObject({ severity: "INFO", client: "claude.ai", user: "sarah" });
    expect(tools[2]).toMatchObject({ code: "unsupported" });
    expect(JSON.stringify(lines)).not.toMatch(/Lisbon|diary/);         // never content or queries

    const server = createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const h = createHostedApp(cf, { baseUrl: new URL(base), appIsAdmin: (u) => u === "sarah" });
    h.finish();
    server.on("request", h.app);
    const r = await fetch(`${base}/api/v1/context?q=Lisbon+diary`);
    expect(r.headers.get("x-request-id")).toMatch(/^[0-9a-f]{16}$/);
    const http = lines.filter((l) => l.event === "http");
    expect(http.at(-1)).toMatchObject({ severity: "WARNING", route: "/api/v1/context", httpRequest: { requestMethod: "GET", status: 401 } });
    expect(JSON.stringify(http)).not.toContain("Lisbon");            // no query strings

    const cookie = (await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ user: "sarah", password: "correct horse battery staple", return: "/app/" }).toString() })).headers.get("set-cookie")!.split(";")[0];
    const health = await (await fetch(`${base}/api/v1/admin/health`, { headers: { cookie } })).json() as { tools: { name: string; count: number }[]; routes: { name: string }[]; schema: Record<string, number> };
    expect(health.tools.find((t) => t.name === "remember")?.count).toBe(1);
    expect(health.routes.some((x) => x.name === "GET /api/v1/context")).toBe(true);
    expect(health.schema.core).toBeGreaterThanOrEqual(3);
    server.close();
  });

  it("masks ids and emails in route names", () => {
    expect(routeName("/api/v1/memories/mem_01ABC/history")).toBe("/api/v1/memories/:id/history");
    expect(routeName("/api/v1/admin/invites/friend%40x.example")).toBe("/api/v1/admin/invites/:id");
    expect(routeName("/app/assets/index-abc123.js")).toBe("/app/assets/*");
  });

  it("serves health only to admins", async () => {
    const cf = new CF(); addUser(cf, "rob", "Rob"); setPassword(cf, "rob", "another long password");
    const server = createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    server.on("request", createHostedApp(cf, { baseUrl: new URL(base), appIsAdmin: () => false }).app);
    const cookie = (await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ user: "rob", password: "another long password", return: "/app/" }).toString() })).headers.get("set-cookie")!.split(";")[0];
    expect((await fetch(`${base}/api/v1/admin/health`, { headers: { cookie } })).status).toBe(404);
    server.close();
  });
});
