// Spawns the real stdio entry point, the way Claude Code would run it.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("stdio server", () => {
  it("persists across restarts", async () => {
    const db = join(mkdtempSync(join(tmpdir(), "cf-")), "cf.db");
    const start = async () => {
      const transport = new StdioClientTransport({
        command: "npx", args: ["tsx", "src/stdio.ts"],
        env: { ...process.env, CF_DB: db, CF_USER_LABEL: "Test User", NODE_NO_WARNINGS: "1" } as Record<string, string>,
      });
      const client = new Client({ name: "stdio-test", version: "0" });
      await client.connect(transport);
      return client;
    };
    const a = await start();
    await a.callTool({ name: "remember", arguments: { memories: [{ kind: "preference", text: "Prefers short answers." }] } });
    await a.close();

    const b = await start();
    const r = await b.callTool({ name: "get_context_brief", arguments: {} });
    const md = (r.content as { text: string }[])[0].text;
    expect(md).toContain("Test User");
    expect(md).toContain("Prefers short answers.");
    await b.close();
  }, 30000);

  it("writes nothing but JSON-RPC to stdout, even with logging on outside tests", () => {
    const db = join(mkdtempSync(join(tmpdir(), "cf-")), "cf.db");
    const env = { ...process.env, CF_DB: db, NODE_NO_WARNINGS: "1" } as Record<string, string>;
    delete env.VITEST;
    const input = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "search", arguments: { query: "anything" } } },
    ].map((m) => JSON.stringify(m)).join("\n") + "\n";
    const r = spawnSync("npx", ["tsx", "src/stdio.ts"], { input, env, timeout: 20000, encoding: "utf8" });
    const lines = r.stdout.split("\n").filter(Boolean);
    expect(lines.length).toBeGreaterThanOrEqual(2);
    for (const l of lines) expect(JSON.parse(l)).toHaveProperty("jsonrpc", "2.0");
  }, 30000);
});
