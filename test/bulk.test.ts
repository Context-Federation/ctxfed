// remember.bulk (spec §5.4.4.1), review groups (§8.1) and a space as the brief's focus (§6.1), on the fixtures' world.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CF } from "../src/cf.js";
import { createSharedSpace } from "../src/hosted/accounts.js";
import type { Connection, Memory } from "../src/types.js";

const world = JSON.parse(readFileSync(new URL("../conformance/fixtures/world.json", import.meta.url), "utf8"));
const id = world.ids as Record<string, string>;
const conn = (user: string, granted = ["~", "novapay"]): Connection =>
  ({ user, granted, default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "test-agent" });
const fresh = () => { const cf = new CF(); cf.loadSeed(world); return cf; };
type Bulk = { matched: number; moved: { done: number; proposed: number }; retagged: number; skipped: { count: number; by_code: Record<string, number> };
              review_group?: string; sample_ids: string[]; truncated: boolean };
const bulk = async (cf: CF, c: Connection, items: unknown[], dry_run = false) => {
  const r = await cf.callTool(c, "remember", { bulk: items, ...(dry_run ? { dry_run } : {}) });
  return r.structuredContent as { ok: boolean; bulk: Bulk[]; skipped: { code: string; details?: { matched: number } }[]; moved: { id: string; state: string }[]; updated: unknown[]; warnings: { message: string }[] };
};
const mem = (cf: CF, m: string) => cf.store.get(m) as Memory;

describe("bulk moves", () => {
  it("moves within the same audience at once, and widening moves as one review group", async () => {
    const cf = fresh();
    // ~ to ~/travel: nobody new sees it.
    const a = await bulk(cf, conn("sarah"), [{ select: { ids: [id.lisbon_pref] }, move_to: "~/travel" }]);
    expect(a.bulk[0]).toMatchObject({ matched: 1, moved: { done: 1, proposed: 0 } });
    expect(a.bulk[0].review_group).toBeUndefined();
    expect(mem(cf, id.lisbon_pref).space).toBe(id.sarah_travel);
    // ~ to novapay: Rob would see them, so they wait, together.
    const b = await bulk(cf, conn("sarah"), [{ select: { ids: [id.pref_prs, id.lisbon_pref] }, move_to: "novapay" }]);
    expect(b.bulk[0]).toMatchObject({ matched: 2, moved: { done: 0, proposed: 2 } });
    const group = b.bulk[0].review_group!;
    expect(group).toMatch(/^rvg_/);
    expect(cf.store.pendingMoves().filter((m) => m.review_group === group)).toHaveLength(2);
    expect(mem(cf, id.pref_prs).space).toBe(id.sarah_root);
    // Rob, a reader of novapay, can't confirm; Sarah confirms the group but keeps one where it is.
    expect(cf.confirm("rob", group)).toBe(false);
    expect(cf.confirm("sarah", group, [id.lisbon_pref])).toBe(true);
    expect(mem(cf, id.pref_prs).space).toBe(id.novapay);
    expect(mem(cf, id.lisbon_pref).space).toBe(id.sarah_travel);
    expect(cf.store.pendingMoves().filter((m) => m.review_group === group)).toHaveLength(0);
    // Asking twice doesn't queue the same move twice.
    for (let i = 0; i < 2; i++) await bulk(cf, conn("sarah"), [{ select: { ids: [id.lisbon_pref] }, move_to: "novapay" }]);
    expect(cf.store.pendingMoves().filter((m) => m.record === id.lisbon_pref)).toHaveLength(1);
  });

  it("rejects a whole group, leaving everything in place", async () => {
    const cf = fresh();
    const b = await bulk(cf, conn("sarah"), [{ select: { space: "~", kinds: ["preference"] }, move_to: "novapay" }]);
    expect(b.bulk[0].moved.proposed).toBe(3);
    expect(cf.rejectMove("sarah", b.bulk[0].review_group!)).toBe(true);
    expect(cf.store.pendingMoves()).toHaveLength(0);
    expect(mem(cf, id.pref_prs).space).toBe(id.sarah_root);
  });

  it("selects by space subtree, kind, about and query; counts what it can't change", async () => {
    const cf = fresh();
    const sub = await bulk(cf, conn("sarah"), [{ select: { space: "novapay/engineering", include_sub_spaces: true, record_types: ["memory"] }, add_about: ["ledger"] }], true);
    expect(sub.bulk[0].matched).toBe(6);   // two rules, the decision, two facts and the mobile status
    const own = await bulk(cf, conn("sarah"), [{ select: { space: "novapay/engineering" , record_types: ["memory"] }, add_about: ["ledger"] }], true);
    expect(own.bulk[0].matched).toBe(sub.bulk[0].matched - 1);   // the mobile status lives in the sub-space
    const about = await bulk(cf, conn("sarah"), [{ select: { space: "novapay/engineering", about: "payments-api" }, add_about: ["ledger"] }], true);
    expect(about.bulk[0].sample_ids.sort()).toEqual([id.decision_pg, id.fact_pg_version].sort());
    const q = await bulk(cf, conn("sarah"), [{ select: { query: "Postgres", kinds: ["decision"] }, add_about: ["ledger"] }], true);
    expect(q.bulk[0].sample_ids).toEqual([id.decision_pg]);
    // Rob reads novapay but can't write it; unknown ids are not_found; Mallory's records don't exist for him.
    const rob = await bulk(cf, conn("rob"), [{ select: { ids: [id.decision_pg, id.mallory_secret, "mem_000000000000000000000ZZZZZ"] }, add_about: ["ledger"] }]);
    expect(rob.bulk[0]).toMatchObject({ matched: 0, retagged: 0, skipped: { count: 3, by_code: { forbidden_space: 1, not_found: 2 } } });
    expect(mem(cf, id.decision_pg).about).toEqual([id.payments_api]);
  });

  it("re-tags memories in place, never their main subject, and skips entities", async () => {
    const cf = fresh();
    const r = await bulk(cf, conn("sarah"), [{ select: { ids: [id.decision_pg, id.fact_pg_version, id.ledger, id.rule_eng] }, add_about: ["ledger", "payments-api"] }]);
    expect(r.bulk[0]).toMatchObject({ matched: 4, retagged: 3, skipped: { count: 1, by_code: { invalid_input: 1 } } });
    expect(mem(cf, id.decision_pg).about).toEqual([id.payments_api, id.ledger]);   // appended, no duplicates
    expect(mem(cf, id.rule_eng).about).toEqual([id.expense_api, id.ledger, id.payments_api]);   // rules can be re-tagged
    expect(mem(cf, id.rule_eng).state).toBe("confirmed");
    const again = await bulk(cf, conn("sarah"), [{ select: { ids: [id.decision_pg] }, add_about: ["ledger"] }]);
    expect(again.bulk[0].retagged).toBe(0);   // nothing to change
    const rm = await bulk(cf, conn("sarah"), [{ select: { ids: [id.decision_pg, id.fact_pg_version] }, remove_about: ["ledger"] }]);
    expect(rm.bulk[0].retagged).toBe(2);
    expect(mem(cf, id.decision_pg).about).toEqual([id.payments_api]);
  });

  it("refuses too many, bad input and non-writable destinations without changing anything", async () => {
    const cf = fresh();
    const over = await bulk(cf, conn("sarah"), [{ select: { space: "~", kinds: ["preference"] }, move_to: "~/travel", max: 2 }]);
    expect(over.skipped[0]).toMatchObject({ code: "limit_exceeded", details: { matched: 3 } });
    expect(mem(cf, id.pref_prs).space).toBe(id.sarah_root);
    for (const bad of [{ select: {} , move_to: "~" }, { select: { ids: [id.pref_prs] } }, { select: { ids: [id.pref_prs] }, move_to: "~", max: 501 },
                       { select: { ids: [id.pref_prs], colour: "red" }, move_to: "~" }]) {
      const r = await bulk(cf, conn("sarah"), [bad]);
      expect(r.skipped[0].code).toBe("invalid_input");
    }
    const ro = await bulk(cf, conn("rob"), [{ select: { ids: ["x"] }, move_to: "novapay" }]);
    expect(ro.skipped[0].code).toBe("forbidden_space");
    const hidden = await bulk(cf, conn("sarah", ["novapay"]), [{ select: { space: "~" }, move_to: "novapay" }]);
    expect(hidden.skipped[0].code).toBe("forbidden_space");
  });
});

describe("a space as the brief's focus", () => {
  it("resolves paths and space: refs, prefers entities, and never reaches unreadable spaces", async () => {
    const cf = fresh();
    const brief = async (c: Connection, focus: string) => (await cf.callTool(c, "get_context_brief", { focus })).structuredContent as
      { focus_resolution: string; focus: { id: string; type: string } | null; markdown: string };
    expect((await brief(conn("sarah"), "~/travel")).focus).toMatchObject({ id: id.sarah_travel, type: "space" });
    expect((await brief(conn("sarah"), "space:" + id.novapay_eng)).focus).toMatchObject({ id: id.novapay_eng, type: "space" });
    // "novapay/api" is a repo key (an entity) before it could be a space path.
    expect((await brief(conn("sarah"), "novapay/api")).focus).toMatchObject({ id: id.novapay_api, type: "repo" });
    expect((await brief(conn("sarah"), "space:novapay/api")).focus_resolution).toBe("not_found");
    // Rob isn't in the restricted leadership space; Sarah's personal spaces don't exist for him.
    expect((await brief(conn("rob"), "space:novapay/leadership")).focus_resolution).toBe("not_found");
    expect((await brief(conn("rob"), "space:" + id.sarah_travel)).focus_resolution).toBe("not_found");
    // People say the name. A person or project of that name comes first; two spaces of that name are both offered.
    expect((await brief(conn("sarah"), "NOVAPAY")).focus).toMatchObject({ id: id.novapay, type: "space" });
    expect((await brief(conn("sarah"), "space: Nova-Pay ")).focus).toMatchObject({ id: id.novapay });
    expect((await brief(conn("rob"), "Leadership")).focus_resolution).toBe("not_found");
    createSharedSpace(cf, { path: "novapay-2", owner: "sarah", name: "Nova Pay" });
    const two = await brief(conn("sarah", ["~", "novapay", "novapay-2"]), "NovaPay");
    expect(two).toMatchObject({ focus: null, focus_resolution: "ambiguous" });
    expect(two.markdown).toContain('"NovaPay" matches more than one thing: the space novapay, the space novapay-2. Ask which one, then use its path as the focus.');
    expect((await brief(conn("sarah", ["~", "novapay", "novapay-2"]), "novapay-2")).focus).toMatchObject({ type: "space" });
    const travel = await brief(conn("sarah"), "space:~/travel");
    expect(travel.markdown).toContain("Lisbon trip: Flights booked; hotel still open.");
    expect(travel.markdown).not.toContain("## Active");
  });

  it("keeps its first status lines and stays within budget", async () => {
    const cf = fresh();
    const r = (await cf.callTool(conn("sarah"), "get_context_brief", { focus: "novapay", max_tokens: 120 })).structuredContent as { markdown: string };
    expect(Math.ceil([...r.markdown].length / 4)).toBeLessThanOrEqual(120);
    expect(r.markdown).toContain("Beta build 0.9 in TestFlight.");
  });
});
