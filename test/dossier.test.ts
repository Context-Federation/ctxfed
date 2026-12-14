// get_dossier (spec §5.4.6): sections, budget under the brief's estimator, drop order, access, space and text topics.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CF } from "../src/cf.js";
import type { Connection } from "../src/types.js";
import { estimateTokens } from "../src/util.js";

const world = JSON.parse(readFileSync(new URL("../conformance/fixtures/world.json", import.meta.url), "utf8"));
const id = world.ids as Record<string, string>;
const conn = (user: string, granted = ["~", "novapay"]): Connection =>
  ({ user, granted, default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "test-agent" });
type D = { markdown: string; topic: { kind: string; id?: string } | null; topic_resolution: string; estimated_tokens: number;
           sections: { name: string; items: { id: string; text: string; space: string }[] }[]; citations: { ref: string }[]; omitted: { count: number }; hidden: { count: number } };
const items = (d: D, name: string) => d.sections.find((s) => s.name === name)?.items.map((i) => i.id) ?? [];

/** The world plus a busy Payments API: many decisions, facts, neighbours with statuses, and their neighbours. */
async function busy() {
  const cf = new CF(); cf.loadSeed(world);
  const ents = Array.from({ length: 12 }, (_, i) => ({ handle: `#n${i}`, type: "system", label: `Neighbour ${i}`, description: `Service number ${i} of the platform.`, space: "novapay/engineering" }));
  const far = Array.from({ length: 20 }, (_, i) => ({ handle: `#f${i}`, type: "system", label: `Far ${i}`, space: "novapay/engineering" }));
  await cf.callTool(conn("sarah"), "remember", {
    entities: [...ents, ...far],
    links: [...ents.map((e) => ({ type: "depends_on", from: "payments-api", to: e.handle, space: "novapay/engineering" })),
            ...far.map((f, i) => ({ type: "depends_on", from: `#n${i % 12}`, to: f.handle, space: "novapay/engineering" }))],
    memories: [
      ...ents.map((e, i) => ({ kind: "status", text: `Neighbour ${i} is healthy and on version ${i}.`, about: [e.handle], space: "novapay/engineering" })),
      ...Array.from({ length: 9 }, (_, i) => ({ kind: "decision", text: `Payments decision number ${i}.`, detail: `Because of reason ${i}.`, about: ["payments-api"], space: "novapay/engineering" })),
      ...Array.from({ length: 9 }, (_, i) => ({ kind: "fact", text: `Payments fact number ${i}.`, about: ["payments-api"], space: "novapay/engineering" })),
      { kind: "status", text: "Payments API: cutover to Postgres 16 done.", about: ["payments-api"], space: "novapay/engineering" },
    ],
  });
  // Spread updated_at so "newest" is well defined: later saves are newer.
  let t = Date.parse("2026-11-01T00:00:00Z");
  for (const m of cf.store.memories(cf.store.spaces().map((s) => s.id)).sort((a, b) => a.id.localeCompare(b.id)))
    cf.store.put("memory", { ...m, updated_at: new Date((t += 60_000)).toISOString() });
  return cf;
}

describe("get_dossier", () => {
  it("gathers an entity's state, decisions, facts, links and second hop, with every memory cited", async () => {
    const cf = await busy();
    const d = (await cf.callTool(conn("sarah"), "get_dossier", { topic: "payments-api", budget_tokens: 16000 })).structuredContent as D;
    expect(d.topic).toMatchObject({ kind: "entity", id: id.payments_api });
    expect(d.sections.map((s) => s.name)).toEqual(["entity", "state", "memories", "links", "second_hop"]);
    expect(items(d, "memories")).toHaveLength(20);
    expect(items(d, "links")).toHaveLength(13);    // the ledger and 12 neighbours
    expect(items(d, "second_hop")).toHaveLength(15);   // at most 15
    expect(d.omitted.count).toBe(0);
    const shown = d.sections.flatMap((s) => s.items.map((i) => i.id)).filter((x) => x.startsWith("mem_"));
    for (const m of shown) expect(d.citations.map((c) => c.ref)).toContain(m);
    expect(d.markdown).toMatch(/Status: Neighbour 3 is healthy/);
    // Decisions first, newest first.
    expect(d.markdown.indexOf("decision number 8")).toBeLessThan(d.markdown.indexOf("decision number 0"));
    expect(d.markdown.indexOf("decision number 0")).toBeLessThan(d.markdown.indexOf("fact number 8"));
  });

  it("never exceeds the budget under the brief's estimator, and drops in the spec's order", async () => {
    const cf = await busy();
    let prev: D | undefined;
    for (const budget of [16000, 1500, 1200, 900, 700, 500, 300, 200]) {
      const d = (await cf.callTool(conn("sarah"), "get_dossier", { topic: "payments-api", budget_tokens: budget })).structuredContent as D;
      expect(estimateTokens(d.markdown)).toBeLessThanOrEqual(budget);
      expect(d.estimated_tokens).toBe(estimateTokens(d.markdown));
      expect(d.markdown.split("\n").every((l) => !l.endsWith("…") || l.includes("why"))).toBe(true);
      // The entity line and its status stay longest.
      expect(items(d, "entity")).toEqual([id.payments_api]);
      if (prev) expect(d.omitted.count).toBeGreaterThanOrEqual(prev.omitted.count);
      prev = d;
    }
    const at = async (budget: number) => (await cf.callTool(conn("sarah"), "get_dossier", { topic: "payments-api", budget_tokens: budget })).structuredContent as D;
    // Drop order invariants over a sweep: second-hop entries beyond 5 and link status suffixes go before any fact;
    // facts before the five newest decisions; links before the newest decisions.
    for (let budget = 2400; budget >= 300; budget -= 50) {
      const d = await at(budget);
      const mems = d.sections.find((x) => x.name === "memories")?.items.map((i) => i.text) ?? [];
      const facts = mems.filter((t) => /fact number/.test(t)).length, decisions = mems.filter((t) => /decision number/.test(t)).length;
      const hops = items(d, "second_hop").length;
      if (hops > 5) expect(d.omitted.count).toBe(15 - hops);   // only second-hop entries dropped so far
      if (facts < 9) { expect(items(d, "second_hop").length).toBeLessThanOrEqual(5); expect(d.markdown).not.toMatch(/Status: Neighbour/); }
      if (decisions < 5) { expect(facts).toBe(0); expect(items(d, "links")).toEqual([]); }
    }
    // With little room: decisions outlast facts, the five newest decisions outlast older ones.
    const small = await at(700);
    const text = small.sections.find((s) => s.name === "memories")?.items.map((i) => i.text).join("\n") ?? "";
    if (/fact number/.test(text)) expect(text).toMatch(/decision number 0/);
    if (/decision number 3/.test(text)) expect(text).toMatch(/decision number 8/);
    expect(items(await at(200), "state").length).toBeGreaterThan(0);
  });

  it("is a space overview for a space topic, and a search for unknown text", async () => {
    const cf = await busy();
    const s = (await cf.callTool(conn("sarah"), "get_dossier", { topic: "space:novapay/engineering" })).structuredContent as D;
    expect(s.topic).toMatchObject({ kind: "space", id: id.novapay_eng });
    expect(items(s, "rules")).toEqual([id.rule_eng]);    // not the rule scoped to one project
    expect(items(s, "state")).toContain(id.mobile_status);
    expect(items(s, "memories")).toContain(id.decision_pg);
    expect(s.sections.map((x) => x.name)).not.toContain("links");
    const q = (await cf.callTool(conn("sarah"), "get_dossier", { topic: "row-level locks settlement" })).structuredContent as D;
    expect(q.topic_resolution).toBe("query");
    expect(items(q, "memories")).toContain(id.decision_pg);
    const amb = (await cf.callTool(conn("sarah"), "get_dossier", { topic: "Alex" })).structuredContent as D;
    expect(amb.topic).toBeNull();
    expect(amb.sections).toEqual([]);
  });

  it("shows only what the connection can read, and counts the rest without naming it", async () => {
    const cf = new CF(); cf.loadSeed(world);
    // A connection granted only novapay: nothing from Sarah's personal spaces, nor from Mallory's.
    const work = (await cf.callTool(conn("sarah", ["novapay"]), "get_dossier", { topic: "payments-api" })).structuredContent as D;
    expect(work.markdown).not.toMatch(/Nightjar|Anniversary|Lisbon/);
    expect(work.hidden.count).toBeGreaterThan(0);
    const rob = (await cf.callTool(conn("rob"), "get_dossier", { topic: "space:novapay/leadership" })).structuredContent as D;
    expect(rob.topic_resolution).toBe("query");
    expect(rob.sections.flatMap((x) => x.items).every((i) => !i.space.includes("leadership"))).toBe(true);
    const bad = await cf.callTool(conn("sarah"), "get_dossier", { topic: "payments-api", budget_tokens: 20000 });
    expect(bad.isError).toBe(true);
  });
});
