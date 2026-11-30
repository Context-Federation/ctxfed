import { describe, expect, it } from "vitest";
import { CF } from "../src/cf.js";
import { addUser } from "../src/hosted/accounts.js";

// Some clients (claude.ai) only show the model the text of a tool result, so ids must be in the text:
// without them the model can't end or update what it finds.
describe("tool results carry ids in their text", () => {
  it("search, get_entity and the brief", async () => {
    const cf = new CF();
    addUser(cf, "cc", "Lena");
    const conn = { user: "cc", granted: ["~"], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "t" };
    const r = await cf.callTool(conn, "remember", { entities: [{ handle: "l", type: "organization", label: "AATS Norvegia" }],
      memories: [{ kind: "fact", text: "I am the coordinator of AATS Norvegia.", about: ["me", "l"] }] });
    const memId = (r.structuredContent as { created: { kind: string; id: string }[] }).created.find((c) => c.kind === "memory")!.id;

    const s = await cf.callTool(conn, "search", { query: "AATS coordinator" });
    expect(s.content[0].text).toContain(memId);
    const e = await cf.callTool(conn, "get_entity", { ref: "AATS Norvegia" });
    expect(e.content[0].text).toContain(memId);
    expect((await cf.callTool(conn, "get_context_brief", {})).content[0].text).toContain("results include ids");

    // …and with the id from the text, the model can end it.
    const id = /\[~ · (mem_[0-9A-Z]+)\]/.exec(s.content[0].text)![1];
    expect((await cf.callTool(conn, "forget", { ref: id, mode: "end", reason: "finished in 2024" })).isError).toBeFalsy();
  });
});
