import { describe, expect, it } from "vitest";
import { CF } from "../src/cf.js";
import { addUser, createSharedSpace } from "../src/hosted/accounts.js";
import { dismissDuplicate, duplicateSuggestions, memoryDuplicates, duplicates, mergeEntities } from "../src/hosted/merge.js";
import { tokens } from "../src/text.js";
import type { Entity, Link, Memory } from "../src/types.js";
import { NEAR_DUPLICATE } from "../src/write.js";

const conn = (user: string, granted = ["~"]) => ({ user, granted, default_write_space: granted[0], elicitation: false, trusted_for_rules: false, client: "t" });
const all = (cf: CF) => cf.store.spaces().map((s) => s.id);

describe("duplicates", () => {
  it("suggests initials, shared names and prefixes of the same type, and nothing else", async () => {
    const cf = new CF(); addUser(cf, "lena", "Lena");
    await cf.callTool(conn("lena"), "remember", { entities: [
      { handle: "a", type: "organization", label: "AATS" }, { handle: "b", type: "organization", label: "Asociatia Artistilor Tineri in Strainatate", distinct: true },
      { handle: "c", type: "organization", label: "Acme" }, { handle: "d", type: "organization", label: "Acme Corp", distinct: true },
      { handle: "e", type: "project", label: "Acme Corp", distinct: true }, { handle: "f", type: "person", label: "Priya Shah" }, { handle: "g", type: "person", label: "Rob Diaz" }],
      memories: [{ kind: "fact", text: "Coordinated AATS until 2024.", about: ["a"] }] });
    const s = duplicateSuggestions(cf, "lena");
    const labels = s.map((x) => x.items.map((i) => i.label).sort().join(" + "));
    expect(labels).toContain("AATS + Asociatia Artistilor Tineri in Strainatate");
    expect(labels).toContain("Acme + Acme Corp");
    expect(labels.join()).not.toContain("Priya");
    expect(s.every((x) => x.items[0].type === x.items[1].type)).toBe(true);
    const aats = s.find((x) => x.items.some((i) => i.label === "AATS"))!;
    expect(aats.items[0].label).toBe("AATS");                                   // keeps the one with memories attached
    dismissDuplicate(cf, "lena", aats.items[0].id, aats.items[1].id);
    expect(duplicateSuggestions(cf, "lena").some((x) => x.items.some((i) => i.label === "AATS"))).toBe(false);
  });

  it("merges: aliases kept, memories and links moved, the duplicate ended not deleted; others' records untouched", async () => {
    const cf = new CF(); addUser(cf, "sarah", "Sarah"); addUser(cf, "bob", "Bob");
    createSharedSpace(cf, { path: "team", owner: "sarah", description: "" });
    cf.store.setMember(cf.store.spaces().find((x) => x.name === "team" && !x.parent)!.id, "bob", "reader");
    const r = await cf.callTool(conn("sarah", ["team"]), "remember", { entities: [{ handle: "k", type: "organization", label: "Asociatia Artistilor Tineri in Strainatate" },
      { handle: "d", type: "organization", label: "AATS", distinct: true }, { handle: "p", type: "person", label: "Ana" }],
      links: [{ from: "p", type: "member_of", to: "d" }], memories: [{ kind: "fact", text: "AATS meets monthly.", about: ["d"] }] });
    const ids = Object.fromEntries((r.structuredContent as { created: { handle: string; id: string }[] }).created.filter((c) => c.handle).map((c) => [c.handle, c.id]));
    await cf.callTool(conn("bob", ["~", "team"]), "remember", { memories: [{ kind: "fact", text: "Bob's note on AATS.", space: "~", about: [ids.d] }] });
    expect(() => mergeEntities(cf, "bob", ids.k, ids.d)).toThrow();             // a reader can't merge
    mergeEntities(cf, "sarah", ids.k, ids.d);
    const keep = cf.store.get(ids.k) as Entity, drop = cf.store.get(ids.d) as Entity;
    expect(keep.aliases).toContain("AATS");
    expect(drop.valid_to).not.toBeNull();
    expect(drop.extensions["dev.contextfederation/merged_into"]).toBe(ids.k);
    const mem = cf.store.memories(all(cf)).find((m: Memory) => m.text === "AATS meets monthly.")!;
    expect(mem.about).toEqual([ids.k]);
    expect(cf.store.links(all(cf)).find((l: Link) => l.from === ids.p && !l.valid_to)?.to).toBe(ids.k);
    expect(cf.store.memories(all(cf)).find((m: Memory) => m.text === "Bob's note on AATS.")!.about).toEqual([ids.d]);   // Bob's own record untouched
    const brief = await cf.callTool(conn("sarah", ["team"]), "get_entity", { ref: "AATS" });
    expect(JSON.stringify(brief)).toContain("AATS meets monthly.");                 // the old name still finds it
  });
});

describe("deleting a shared space", () => {
  it("only owners can; it takes sub-spaces and contents, and cleans up others' references, grants and keys", async () => {
    const { deleteSharedSpace } = await import("../src/hosted/accounts.js");
    const { createHookKey, listHookKeys } = await import("../src/hosted/hookkeys.js");
    const cf = new CF(); addUser(cf, "sarah", "Sarah"); addUser(cf, "bob", "Bob");
    createSharedSpace(cf, { path: "club", owner: "sarah", description: "" });
    createSharedSpace(cf, { path: "club/events", owner: "sarah", description: "" });
    cf.store.setMember(cf.store.spaces().find((x) => x.name === "club" && !x.parent)!.id, "bob", "editor");
    const r = await cf.callTool(conn("sarah", ["club"]), "remember", { entities: [{ handle: "c", type: "organization", label: "Chess club" }],
      memories: [{ kind: "fact", text: "Meets on Tuesdays.", about: ["c"] }] });
    const ent = (r.structuredContent as { created: { handle?: string; id: string }[] }).created.find((c) => c.handle === "c")!.id;
    await cf.callTool(conn("bob", ["~", "club"]), "remember", { memories: [{ kind: "fact", text: "Bob plays black.", space: "~", about: [ent] }] });
    cf.store.db.exec("CREATE TABLE IF NOT EXISTS oauth_connections (id TEXT PRIMARY KEY, json TEXT NOT NULL, created_at TEXT NOT NULL, revoked_at TEXT)");
    cf.store.db.prepare("INSERT INTO oauth_connections (id, json, created_at) VALUES (?, ?, ?)").run("con_b", JSON.stringify({ id: "con_b", user: "bob", granted: ["~", "club"], default_write_space: "club" }), "2026-11-22");
    createHookKey(cf, "bob", "laptop", ["~", "club/events"]);

    expect(() => deleteSharedSpace(cf, "bob", "club")).toThrow(/Only an owner/);      // an editor can't
    const done = deleteSharedSpace(cf, "sarah", "club");
    expect(done.spaces.sort()).toEqual(["club", "club/events"]);
    expect(cf.store.spaces().some((x) => x.name === "club" || x.name === "events")).toBe(false);
    expect(cf.store.get(ent)).toBeUndefined();
    const bobs = cf.store.memories(all(cf)).find((m: Memory) => m.text === "Bob plays black.")!;
    expect(bobs.about).not.toContain(ent);                                               // Bob's note stays, without the dangling reference
    const c = JSON.parse((cf.store.db.prepare("SELECT json FROM oauth_connections WHERE id = 'con_b'").get() as { json: string }).json);
    expect(c).toMatchObject({ granted: ["~"], default_write_space: "ask" });      // no other place is chosen for him
    expect(listHookKeys(cf, "bob")[0].spaces).toEqual(["~"]);
  });

  /** Many memories about one project, and as many names, written straight into the store. */
  async function crowd(n: number, text: (i: number) => string) {
    const cf = new CF(); addUser(cf, "lena", "Lena");
    await cf.callTool(conn("lena"), "remember", { entities: [{ handle: "a", type: "project", label: "Seed" }], memories: [{ kind: "fact", text: "Seed one thing.", about: ["a"] }] });
    const ent = cf.store.entities(all(cf)).find((e) => e.label === "Seed")!, mem = cf.store.memories(all(cf))[0], id = (i: number) => String(i).padStart(26, "0");
    cf.store.tx(() => { for (let i = 0; i < n; i++) {
      cf.store.put("memory", { ...mem, id: `mem_${id(i)}`, text: text(i), updated_at: new Date(1.7e12 + i * 1000).toISOString() });
      cf.store.put("entity", { ...ent, id: `ent_${id(i)}`, label: text(i) }); } });
    return cf;
  }

  it("finds every pair of memories that comparing all of them would find", async () => {
    const words = "apollo invoice migration launch march kitchen cabinet dad gift reel fishing deploy".split(" ");
    let x = 7; const rnd = (n: number) => (x = (x * 1103515245 + 12345) % 2147483648) % n;
    for (let round = 0; round < 8; round++) {
      const cf = await crowd(24, () => Array.from({ length: 2 + rnd(6) }, () => words[rnd(words.length)]).join(" "));
      const ms = cf.store.memories(all(cf)), want: string[] = [];
      ms.forEach((a, i) => ms.slice(i + 1).forEach((b) => { const s = new Set(tokens(a.text)), t = new Set(tokens(b.text)), both = [...s].filter((w) => t.has(w)).length;
        if (both / (s.size + t.size - both) >= NEAR_DUPLICATE) want.push([a.id, b.id].sort().join()); }));
      const got = memoryDuplicates(cf, "lena").map((d) => d.items.map((m) => m.id).sort().join());
      // The page shows fifty and says that there are more.
      if (want.length <= 50) expect(got.sort()).toEqual(want.sort()); else expect(duplicates(cf, "lena")).toMatchObject({ memories: { length: 50 }, more: true });
    }
  });

  it("stays quick with 10,000 of each, alike or not: it runs each time the app opens", async () => {
    for (const text of [(i: number) => `Note ${i} about invoice ${i * 7} with ${i * 13}`, (i: number) => `Apollo invoice migration launch march ${i}`]) {
      const cf = await crowd(10_000, text), t = performance.now();
      memoryDuplicates(cf, "lena"); duplicateSuggestions(cf, "lena");
      expect(performance.now() - t).toBeLessThan(5000);
    }
  }, 60_000);
});
