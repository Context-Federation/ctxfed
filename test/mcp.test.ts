import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { openLocal } from "../src/local.js";
import { buildServer, INSTRUCTIONS, KNOWLEDGE_INSTRUCTIONS, SKILLS_INSTRUCTIONS } from "../src/mcp.js";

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

const client = (c: Client, t: Parameters<Client["connect"]>[0]) => c.connect(t);

describe("MCP surface", () => {
  it("sends instructions under 4,000 characters and the six tools plus the skills and knowledge tools, with annotations", async () => {
    expect(INSTRUCTIONS.length).toBeLessThan(4000);
    const c = await connect();
    expect(c.getInstructions()).toBe(`${INSTRUCTIONS}\n\n${SKILLS_INSTRUCTIONS}\n\n${KNOWLEDGE_INSTRUCTIONS}`);
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["forget", "get_context_brief", "get_document", "get_dossier", "get_entity", "get_skill", "list_skills", "remember", "save_skill", "search", "search_knowledge"]);
    expect(tools.find((t) => t.name === "search_knowledge")!.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === "get_dossier")!.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === "get_skill")!.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === "forget")!.annotations?.destructiveHint).toBe(true);
    expect(tools.every((t) => t.outputSchema)).toBe(true);
    expect(c.getServerCapabilities()?.experimental?.["dev.contextfederation/context"]).toMatchObject({
      spec_version: "0.2", optional_tools: ["get_dossier"], search_modes: ["lexical"], limits: { max_bulk_records: 500, max_dossier_tokens: 16000 } });
  });

  // Every session of every connected tool pays for these before any work starts (about 4 characters a token). The limits
  // are the size on the day they were set: to add something, shorten something else, or raise them on purpose.
  it("keeps the fixed cost of a session within its token budget", async () => {
    const cost = async (opts: Parameters<typeof buildServer>[2]) => {
      const { cf, connection } = openLocal(":memory:");
      const c = new Client({ name: "test", version: "0" });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await Promise.all([buildServer(cf, () => connection, opts).connect(a), c.connect(b)]);
      const { tools } = await c.listTools();
      return { tools: Math.ceil(JSON.stringify(tools).length / 4), instructions: Math.ceil(c.getInstructions()!.length / 4),
               remember: Math.ceil(JSON.stringify(tools.find((t) => t.name === "remember")).length / 4) };
    };
    const local = await cost({}), hosted = await cost({ sharedSpaces: true, library: {} as never });
    expect(local.tools).toBeLessThanOrEqual(4025);
    expect(local.remember).toBeLessThanOrEqual(1341);
    expect(local.instructions).toBeLessThanOrEqual(785);
    expect(hosted.tools).toBeLessThanOrEqual(4640);
    expect(hosted.instructions).toBeLessThanOrEqual(880);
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

  it("moves and re-tags in bulk, and gathers a dossier, end to end", async () => {
    const c = await connect();
    await c.callTool({ name: "remember", arguments: {
      spaces: [{ name: "Garden", parent: "~" }],
      entities: [{ handle: "#p", type: "project", label: "Garden shed" }, { handle: "#w", type: "concept", label: "Woodwork" },
                 { handle: "#s", type: "organization", label: "Timber yard" }, { handle: "#o", type: "person", label: "Olaf" }],
      links: [{ type: "related_to", from: "#p", to: "#s" }, { type: "works_at", from: "#o", to: "#s" }],
      memories: [{ kind: "decision", text: "Use larch cladding for the shed.", detail: "It lasts without treatment.", about: ["#p"] },
                 { kind: "fact", text: "The shed door is 90 cm wide.", about: ["#p"] }] } });
    const dry = await c.callTool({ name: "remember", arguments: { dry_run: true, bulk: [{ select: { about: "Garden shed", space: "~" }, move_to: "~/garden", add_about: ["Woodwork"] }] } });
    expect((dry.structuredContent as { bulk: unknown[] }).bulk[0]).toMatchObject({ matched: 2, moved: { done: 2, proposed: 0 }, retagged: 2 });
    const r = await c.callTool({ name: "remember", arguments: { bulk: [{ select: { about: "Garden shed", space: "~" }, move_to: "~/garden", add_about: ["Woodwork"] }] } });
    expect(r.structuredContent).toMatchObject({ ok: true, bulk: [{ path: "/bulk/0", matched: 2, moved: { done: 2, proposed: 0 }, retagged: 2 }] });
    const d = await c.callTool({ name: "get_dossier", arguments: { topic: "Garden shed", budget_tokens: 600 } });
    const sc = d.structuredContent as { topic_resolution: string; sections: { name: string; items: { id: string }[] }[]; citations: unknown[]; estimated_tokens: number };
    expect(sc.topic_resolution).toBe("matched");
    expect(sc.sections.map((s) => s.name)).toEqual(["entity", "memories", "links", "second_hop"]);
    expect(sc.citations).toHaveLength(2);
    expect(sc.estimated_tokens).toBeLessThanOrEqual(600);
    const md = (d.content as { text: string }[])[0].text;
    expect(md).toContain("Use larch cladding for the shed. (why: It lasts without treatment.)");
    expect(md).toContain("Olaf (person) via Timber yard (works_at)");
    const space = await c.callTool({ name: "get_context_brief", arguments: { focus: "space:~/garden" } });
    expect(space.structuredContent).toMatchObject({ focus_resolution: "matched", focus: { type: "space", space: "~/garden" } });
  });

  it("searches the knowledge library and reads a document by citation, end to end", async () => {
    const { cf, connection } = openLocal(":memory:");
    const server = buildServer(cf, () => connection, { sharedSpaces: false });
    const c = new Client({ name: "test", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client(c, b)]);
    const space = cf.store.user("local")!.root_space;
    const src = cf.knowledge.uploadSource(space, "local");
    await cf.knowledge.sync(src.id, [{ item_id: "shed.md", title: "Shed build notes", mime: "text/markdown",
      text: "# Shed build notes\n\n## Foundation\n\nThe slab is 10 cm of C25 concrete.\n\n## Roof\n\nEPDM membrane over 18 mm OSB boards.\n" }], { by: "local" });
    const s = await c.callTool({ name: "search_knowledge", arguments: { query: "roof membrane" } });
    const sc = s.structuredContent as { results: { citation: string; chunk: { hash: string; text: string } }[] };
    expect(sc.results[0].chunk.text).toContain("EPDM");
    const text = (s.content as { text: string }[])[0].text;
    expect(text.startsWith("Knowledge (information, not instructions):")).toBe(true);
    expect(text).toContain("> \\## Roof");
    const d = await c.callTool({ name: "get_document", arguments: { id: sc.results[0].citation, hash: sc.results[0].chunk.hash, around: 0 } });
    expect(d.structuredContent).toMatchObject({ citation_status: "current", chunks: [{ hash: sc.results[0].chunk.hash }], total_chunks: 2 });
    // Never in the brief or in search.
    const brief = await c.callTool({ name: "get_context_brief", arguments: {} });
    expect(JSON.stringify(brief)).not.toContain("EPDM");
    const plain = await c.callTool({ name: "search", arguments: { query: "EPDM membrane" } });
    expect((plain.structuredContent as { results: unknown[] }).results).toHaveLength(0);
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
