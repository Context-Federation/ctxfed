import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { CF } from "../src/cf.js";
import { addUser, setPassword } from "../src/hosted/accounts.js";
import { graphData } from "../src/hosted/graph.js";
import { createHostedApp } from "../src/hosted/server.js";

describe("graph view", () => {
  it("serves the signed-in user's entities, links and memories, and nobody else's", async () => {
    const cf = new CF();
    addUser(cf, "sarah", "Sarah Chen");
    addUser(cf, "rob", "Rob Diaz");
    setPassword(cf, "sarah", "correct horse battery staple");
    const conn = (user: string) => ({ user, granted: ["~"], default_write_space: "~", elicitation: false, trusted_for_rules: true, client: "t" });
    await cf.callTool(conn("sarah"), "remember", {
      entities: [{ handle: "a", type: "project", label: "Apollo" }, { handle: "p", type: "person", label: "Priya" }],
      links: [{ from: "p", type: "works_on", to: "a" }],
      memories: [{ kind: "status", text: "Apollo launches in March.", about: ["a"] }, { kind: "preference", text: "Prefers Go for backend services." }] });
    await cf.callTool(conn("rob"), "remember", { memories: [{ kind: "fact", text: "Rob secret fact." }] });

    const g = graphData(cf, "sarah");
    const label = (l: string) => g.nodes.find((n) => n.label === l);
    expect(label("Apollo")?.memories.map((m) => m.text)).toContain("Apollo launches in March.");
    expect(g.nodes.find((n) => n.me)?.memories.map((m) => m.text)).toContain("Prefers Go for backend services.");
    expect(g.edges.some((e) => e.source === label("Priya")?.id && e.target === label("Apollo")?.id)).toBe(true);
    expect(JSON.stringify(g)).not.toContain("Rob secret fact.");

    const server = createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    server.on("request", createHostedApp(cf, { baseUrl: new URL(base) }).app);
    expect((await fetch(`${base}/api/v1/graph`)).status).toBe(401);
    const cookie = (await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ user: "sarah", password: "correct horse battery staple", return: "/graph" }).toString() })).headers.get("set-cookie")!.split(";")[0];
    const data = await fetch(`${base}/api/v1/graph`, { headers: { cookie } });
    expect(data.headers.get("cache-control")).toContain("no-store");
    expect(((await data.json()) as { nodes: unknown[] }).nodes.length).toBe(g.nodes.length);
    expect((await fetch(`${base}/graph`, { headers: { cookie }, redirect: "manual" })).headers.get("location")).toBe("/app/map");   // the map lives in the web app now
    const api = await (await fetch(`${base}/api/v1/graph`, { headers: { cookie } })).json() as { nodes: unknown[] };
    expect(api.nodes.length).toBe(g.nodes.length);
    server.close();
  });
});
