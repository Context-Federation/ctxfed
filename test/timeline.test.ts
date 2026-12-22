import { describe, expect, it } from "vitest";
import { CF } from "../src/cf.js";
import { addUser } from "../src/hosted/accounts.js";
import { timeline } from "../src/hosted/timeline.js";
import type { Memory } from "../src/types.js";

const conn = (user: string) => ({ user, granted: ["~"], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "https://claude.ai/x" });
type Created = { created: { handle?: string; id: string }[] };

describe("timeline", () => {
  it("shows added, changed (with what it replaced) and ended, newest first, only for the reader, paged", async () => {
    const cf = new CF(); addUser(cf, "sarah", "Sarah"); addUser(cf, "rob", "Rob");
    const r = (await cf.callTool(conn("sarah"), "remember", { entities: [{ handle: "k", type: "project", label: "Kitchen" }],
      memories: [{ handle: "s", kind: "status", text: "Kitchen: cabinets ordered.", about: ["k"] }, { handle: "f", kind: "fact", text: "Has a bike." }] })).structuredContent as Created;
    const id = (h: string) => r.created.find((c) => c.handle === h)!.id;
    const at = (mid: string, iso: string) => { const m = cf.store.get(mid) as Memory; cf.store.put("memory", { ...m, created_at: iso, updated_at: iso }); };
    at(id("s"), "2026-11-01T10:00:00.000Z"); at(id("f"), "2026-11-01T09:00:00.000Z");
    await cf.callTool(conn("sarah"), "remember", { memories: [{ kind: "status", text: "Kitchen: cabinets installed.", about: [id("k")] }] });
    await cf.callTool(conn("sarah"), "forget", { ref: id("f"), mode: "end" });
    await cf.callTool(conn("rob"), "remember", { memories: [{ kind: "fact", text: "Rob's secret." }] });

    const t = timeline(cf, "sarah");
    const summary = t.events.map((e) => `${e.type}:${e.record.text}`);
    expect(summary).toContain("changed:Kitchen: cabinets installed.");
    expect(summary).toContain("ended:Has a bike.");
    expect(summary).toContain("added:Kitchen");
    expect(summary).not.toContain("ended:Kitchen: cabinets ordered.");          // shown once, as the change
    expect(summary.join()).not.toContain("Rob's secret");
    const changed = t.events.find((e) => e.type === "changed")!;
    expect(changed.replaces?.text).toBe("Kitchen: cabinets ordered.");
    expect(changed.by).toBeTruthy();
    expect(changed.record.about).toBe("Kitchen");
    expect([...t.events].sort((a, b) => b.at.localeCompare(a.at)).map((e) => e.at)).toEqual(t.events.map((e) => e.at));

    const p1 = timeline(cf, "sarah", { limit: 2 });
    expect(p1.events).toHaveLength(2);
    // Walking all pages two at a time gives exactly the full list, even where timestamps are equal.
    const all = [...p1.events];
    for (let next = p1.next; next;) { const p = timeline(cf, "sarah", { limit: 2, before: next }); all.push(...p.events); next = p.next; }
    expect(all.map((e) => `${e.type}${e.record.id}`)).toEqual(t.events.map((e) => `${e.type}${e.record.id}`));
  });

  it("says a connection between two people as a sentence, and what came from an import", async () => {
    const cf = new CF(); addUser(cf, "sarah", "Sarah");
    await cf.callTool({ ...conn("sarah"), client: "web-import" }, "remember", { entities: [{ handle: "a", type: "person", label: "Alex Rivera" }, { handle: "k", type: "organization", label: "NovaPay" }],
      links: [{ from: "me", type: "partner_of", to: "a" }, { from: "a", type: "works_at", to: "k" }] });
    const links = timeline(cf, "sarah").events.filter((e) => e.record.kind === "link");
    expect(links.map((e) => e.record.text).sort()).toEqual(["Alex Rivera works at NovaPay", "You are the partner of Alex Rivera"]);
    expect(JSON.stringify(links)).toContain("what you brought in");
  });
});
