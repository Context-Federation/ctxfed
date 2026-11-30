import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { openLocal } from "../src/local.js";
import { buildServer, INSTRUCTIONS } from "../src/mcp.js";

async function connect(opts: { elicitPick?: string; defaultSpace?: string } = {}) {
  const { cf, connection } = openLocal(":memory:");
  const conn = { ...connection, default_write_space: opts.defaultSpace ?? "~" };
  const server = buildServer(cf, () => conn, { sharedSpaces: false });
  const client = new Client({ name: "test", version: "0" }, { capabilities: opts.elicitPick ? { elicitation: { form: {} } } : {} });
  if (opts.elicitPick) client.setRequestHandler(ElicitRequestSchema, async () => ({ action: "accept", content: { space: opts.elicitPick } }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

describe("MCP surface", () => {
  it("sends instructions under 4,000 characters and the five tools with annotations", async () => {
    expect(INSTRUCTIONS.length).toBeLessThan(4000);
    const c = await connect();
    expect(c.getInstructions()).toBe(INSTRUCTIONS);
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["forget", "get_context_brief", "get_entity", "remember", "search"]);
    expect(tools.find((t) => t.name === "forget")!.annotations?.destructiveHint).toBe(true);
    expect(tools.every((t) => t.outputSchema)).toBe(true);
    expect(c.getServerCapabilities()?.experimental?.["dev.contextfederation/context"]).toMatchObject({ spec_version: "0.2" });
  });

  it("remembers and briefs end to end", async () => {
    const c = await connect();
    const r = await c.callTool({ name: "remember", arguments: {
      entities: [{ handle: "#p", type: "project", label: "Garden shed", slug: "garden-shed" }],
      memories: [{ kind: "status", text: "Foundation poured; walls next weekend.", about: ["#p"] },
                 { kind: "preference", text: "Prefers metric units." },
                 { kind: "rule", text: "Never suggest pressure-treated wood for the raised beds." }] } });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ ok: true });
    const created = (r.structuredContent as { created: { state?: string }[] }).created;
    expect(created.filter((x) => x.state === "proposed")).toHaveLength(1);
    expect(r._meta?.["dev.contextfederation/spec_version"]).toBe("0.2");

    const b = await c.callTool({ name: "get_context_brief", arguments: { focus: "garden-shed" } });
    const md = (b.content as { text: string }[])[0].text;
    expect(md).toContain("Status: Foundation poured");
    expect(md).toContain("Prefers metric units.");
    expect(md).not.toContain("pressure-treated");
    expect(md).toContain("1 pending review");
  });

  it("rejects unknown parameters with invalid_input as a tool error", async () => {
    const c = await connect();
    const r = await c.callTool({ name: "search", arguments: { query: "x", user_id: "someone" } });
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toMatchObject({ error: { code: "invalid_input", details: { unknown_parameters: ["user_id"] } } });
  });

  it("asks where to save through elicitation when the default space is ask", async () => {
    const c = await connect({ elicitPick: "~", defaultSpace: "ask" });
    const r = await c.callTool({ name: "remember", arguments: { memories: [{ kind: "fact", text: "Has a cat called Miso." }] } });
    expect(r.structuredContent).toMatchObject({ ok: true, created: [{ space: "~" }] });
  });

  it("serves the resources", async () => {
    const c = await connect();
    const spaces = await c.readResource({ uri: "cf://spaces" });
    expect(JSON.parse((spaces.contents[0] as { text: string }).text).spaces[0].path).toBe("~");
    const block = await c.readResource({ uri: "cf://agent-instructions" });
    expect((block.contents[0] as { text: string }).text).toContain("context-federation:start v1");
    const brief = await c.readResource({ uri: "cf://brief/me" });
    expect((brief.contents[0] as { text: string }).text).toContain("You're working with");
  });
});
