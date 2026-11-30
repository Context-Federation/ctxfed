// Retrieval quality: a realistic seeded store and real-style questions, scored by recall@5 and mean reciprocal rank.
// Thresholds sit a little under today's numbers, so ranking changes that make search worse fail CI.
// Also: the text helpers, near-duplicate warnings and review, collisions, and timestamps.
import { describe, expect, it } from "vitest";
import { CF } from "../src/cf.js";
import { addUser, createSharedSpace } from "../src/hosted/accounts.js";
import { keepMemory, memoryDuplicates } from "../src/hosted/merge.js";
import { fold, oneEdit, similarity, stem, tokens } from "../src/text.js";
import type { Memory } from "../src/types.js";

const conn = (user: string, granted = ["~"]) => ({ user, granted, default_write_space: granted[0], elicitation: false, trusted_for_rules: true, client: "t" });
type Created = { created: { handle?: string; id: string }[]; warnings: { path: string; message: string }[]; merged: { id: string; reason: string }[] };
type Results = { results: { record: { kind: string; id: string }; score: number }[] };

// ---------------------------------------------------------------------------------------------------------------
// The seed: one person's context. Handles name each record so queries can say what they expect.
const ENTITIES = [
  ["ana", "person", "Ana Popescu", ["Ana"], "My sister"],
  ["mihai", "person", "Mihai Ionescu", ["Dad"], "My father"],
  ["elena", "person", "Elena", [], "My mother"],
  ["maria", "person", "Maria", [], "My partner"],
  ["priya", "person", "Priya Shah", [], "Engineering lead at Acme"],
  ["rob", "person", "Rob Diaz", [], "Designer"],
  ["tomas", "person", "Tomáš Novák", ["Tomas"], "Friend from university"],
  ["acme", "organization", "Acme Corp", ["Acme"], "Where I work"],
  ["aats", "organization", "Asociația Artiștilor Tineri din Străinătate", ["AATS"], "Artists' association"],
  ["billing", "project", "Billing service", ["billing-svc"], "Payments backend at Acme"],
  ["cf", "project", "Context Federation", ["cf"], "Context for every AI tool"],
  ["website", "project", "Marketing website", [], "contextfederation.dev"],
  ["kitchen", "project", "Kitchen renovation", [], "Home project"],
  ["japan", "project", "Japan trip", [], "Trip in April"],
  ["marathon", "project", "Berlin marathon", [], "Training plan"],
  ["guitar", "topic", "Guitar", [], "Learning to play"],
  ["postgres", "tool", "PostgreSQL", ["Postgres"], "Database"],
  ["vercel", "tool", "Vercel", [], "Hosting"],
  ["oslo", "place", "Oslo", [], "Where we live"],
  ["krakow", "place", "Kraków", ["Cracow"], "Hometown"],
] as const;

const MEMORIES: [string, string, string, string[], string?][] = [
  // [handle, kind, text, about, space]
  ["m_veg", "preference", "I'm vegetarian and don't eat fish either.", ["me"]],
  ["m_coffee", "preference", "Prefers oat milk flat white in the morning.", ["me"]],
  ["m_tabs", "preference", "Use two-space indentation in TypeScript, never tabs.", ["me"]],
  ["m_brief", "preference", "Keep answers short; bullet points over long paragraphs.", ["me"]],
  ["m_ana_bday", "fact", "Ana's birthday is on 14 March.", ["ana"]],
  ["m_ana_job", "fact", "Ana works as a pediatric nurse in Gdańsk.", ["ana"]],
  ["m_ana_gift", "fact", "Gave Ana a ceramics class voucher last Christmas; she loved it.", ["ana"]],
  ["m_dad_gift", "fact", "Christmas gift idea for Dad: a fly-fishing reel.", ["mihai"]],
  ["m_dad_health", "fact", "Dad has a knee surgery scheduled in January.", ["mihai"]],
  ["m_mom_allergy", "fact", "Mom is allergic to penicillin.", ["elena"]],
  ["m_mom_call", "fact", "Calls Mom every Sunday evening.", ["elena"]],
  ["m_maria_job", "fact", "Maria is an architect at a small studio.", ["maria"]],
  ["m_maria_food", "preference", "Maria doesn't like spicy food.", ["maria"]],
  ["m_maria_anniv", "fact", "Our anniversary with Maria is 2 September.", ["maria"]],
  ["m_priya_role", "fact", "Priya leads the payments engineering team.", ["priya"]],
  ["m_priya_pref", "preference", "Priya prefers written design docs before meetings.", ["priya"]],
  ["m_rob", "fact", "Rob owns the design system and the Figma library.", ["rob"]],
  ["m_tomas", "fact", "Tomáš lives in Prague and is visiting in May.", ["tomas"]],
  ["m_acme_role", "fact", "I'm a staff engineer at Acme, on the billing team.", ["me"]],
  ["m_acme_vacation", "fact", "Acme gives 25 vacation days a year; I have 9 left.", ["acme"]],
  ["m_aats", "fact", "Coordinated AATS outreach until 2024.", ["aats"]],
  ["m_bill_status", "status", "Billing service: migrating invoices to the new ledger, 70% done.", ["billing"]],
  ["m_bill_pg", "decision", "Billing uses PostgreSQL with row-level locking for invoices.", ["billing"]],
  ["m_bill_pg_why", "decision", "Chose Postgres over DynamoDB because invoices need transactions across tables.", ["billing"]],
  ["m_bill_retry", "rule", "Never retry a payment capture without an idempotency key.", ["billing"]],
  ["m_bill_owner", "fact", "Priya approves every schema change to the billing database.", ["billing"]],
  ["m_bill_deploy", "fact", "Billing deploys go out Tuesdays and Thursdays only.", ["billing"]],
  ["m_cf_status", "status", "Context Federation: invite-only beta live; working on retrieval quality.", ["cf"]],
  ["m_cf_sqlite", "decision", "Context Federation stores data in SQLite on one VM to stay on the free tier.", ["cf"]],
  ["m_cf_license", "decision", "Core is Apache-2.0; the hosted service is proprietary.", ["cf"]],
  ["m_cf_handoff", "handoff", "Next: retrieval benchmark, then onboarding for pilot testers.", ["cf"]],
  ["m_web_vercel", "decision", "The marketing website is hosted on Vercel.", ["website"]],
  ["m_web_waitlist", "fact", "Waitlist signups are stored as Resend contacts.", ["website"]],
  ["m_kitchen_budget", "fact", "Kitchen renovation budget is 18,000 EUR.", ["kitchen"]],
  ["m_kitchen_status", "status", "Kitchen: cabinets ordered, installation planned for February.", ["kitchen"]],
  ["m_kitchen_counter", "decision", "Picked oak countertops instead of quartz because of the price.", ["kitchen"]],
  ["m_japan_flights", "fact", "Flights to Tokyo booked for 3 April, returning 19 April.", ["japan"]],
  ["m_japan_hotel", "fact", "Staying at a ryokan in Kyoto for three nights.", ["japan"]],
  ["m_japan_rail", "fact", "Need to buy the JR rail pass before leaving.", ["japan"]],
  ["m_marathon_plan", "fact", "Running 4 times a week; long run on Saturdays.", ["marathon"]],
  ["m_marathon_goal", "fact", "Goal time for the Berlin marathon is under 3:45.", ["marathon"]],
  ["m_guitar", "fact", "Practising fingerstyle guitar, about 20 minutes a day.", ["guitar"]],
  ["m_cph", "fact", "We live in Grünerløkka, Oslo.", ["oslo"]],
  ["m_buc", "fact", "Grew up in Kraków, near the old town.", ["krakow"]],
  ["m_doctor", "fact", "My GP is Dr. Hansen; appointments booked through the app.", ["me"]],
  ["m_car", "fact", "Doesn't own a car; cycles everywhere.", ["me"]],
  ["m_lang", "fact", "Speaks Polish, English and some Norwegian.", ["me"]],
  ["m_music", "preference", "Likes jazz and old Polish folk songs.", ["me"]],
  ["m_budget", "fact", "Monthly savings goal is 1,500 EUR.", ["me"]],
  ["m_old_job", "fact", "Worked at Northwind Telecom before Acme.", ["me"]],
  ["m_editor", "preference", "Uses Neovim for editing code.", ["me"]],
  ["m_commit", "rule", "Commit messages in the imperative, no AI co-author lines.", ["me"]],
  ["m_reviews", "preference", "Code reviews: point out risks first, style last.", ["me"]],
  ["m_tz", "fact", "Works in the Oslo time zone (CET).", ["me"]],
];

// Ended memories (past): visible with include_past only.
const PAST: [string, string, string, string[]][] = [
  ["p_old_address", "fact", "Lived in Bergen until 2022.", ["me"]],
  ["p_mysql", "decision", "Billing used MySQL until the 2023 migration.", ["billing"]],
];

// Team space memories (shared).
const TEAM: [string, string, string, string[]][] = [
  ["t_oncall", "fact", "Billing on-call rotation changes every Monday at 10:00.", ["billing"]],
  ["t_runbook", "fact", "The payments incident runbook lives in the team wiki.", ["billing"]],
];

async function seed() {
  const cf = new CF();
  addUser(cf, "lena", "Lena");
  createSharedSpace(cf, { path: "acme", owner: "lena", description: "Work" });
  const ids: Record<string, string> = {};
  const r1 = (await cf.callTool(conn("lena"), "remember", {
    entities: ENTITIES.map(([handle, type, label, aliases, description]) => ({ handle, type, label, aliases: [...aliases], description, distinct: true })),
  })).structuredContent as Created;
  for (const c of r1.created) if (c.handle) ids[c.handle] = c.id;
  const ref = (h: string) => (h === "me" ? "me" : ids[h]);
  const r2 = (await cf.callTool(conn("lena"), "remember", {
    memories: MEMORIES.map(([handle, kind, text, about]) => ({ handle, kind, text, about: about.map(ref) })),
  })).structuredContent as Created;
  for (const c of r2.created) if (c.handle) ids[c.handle] = c.id;
  const r3 = (await cf.callTool(conn("lena"), "remember", {
    memories: PAST.map(([handle, kind, text, about]) => ({ handle, kind, text, about: about.map(ref) })),
  })).structuredContent as Created;
  for (const c of r3.created) if (c.handle) { ids[c.handle] = c.id; await cf.callTool(conn("lena"), "forget", { ref: c.id, mode: "end" }); }
  const r4 = (await cf.callTool(conn("lena", ["acme", "~"]), "remember", {
    memories: TEAM.map(([handle, kind, text, about]) => ({ handle, kind, text, about: about.map(ref), space: "acme" })),
  })).structuredContent as Created;
  for (const c of r4.created) if (c.handle) ids[c.handle] = c.id;
  if (!r4.created.length) throw new Error(JSON.stringify(r4));
  const missing = [...ENTITIES.map((e) => e[0]), ...MEMORIES.map((m) => m[0]), ...TEAM.map((m) => m[0])].filter((h) => !ids[h]);
  if (missing.length) throw new Error(`seed failed for ${missing.join(", ")}`);
  return { cf, ids };
}

// [query, expected handles (any one counts as found), options]
type Q = [string, string[], { focus?: string; past?: boolean; spaces?: string[] }?];
const QUERIES: Q[] = [
  // plain questions
  ["what does my sister do for work", ["m_ana_job"]],
  ["when is Ana's birthday", ["m_ana_bday"]],
  ["gift ideas for my father", ["m_dad_gift"]],
  ["what did I give Ana for Christmas", ["m_ana_gift"]],
  ["is mom allergic to anything", ["m_mom_allergy"]],
  ["what food does Maria like", ["m_maria_food"]],
  ["anniversary date", ["m_maria_anniv"]],
  ["who leads payments engineering", ["m_priya_role", "priya"]],
  ["how does Priya like to prepare for meetings", ["m_priya_pref"]],
  ["who owns the design system", ["m_rob"]],
  ["how many vacation days do I have left", ["m_acme_vacation"]],
  ["where do we live", ["m_cph"]],
  ["kitchen budget", ["m_kitchen_budget"]],
  ["when are the cabinets being installed", ["m_kitchen_status"]],
  ["flights to Tokyo", ["m_japan_flights"]],
  ["where are we staying in Kyoto", ["m_japan_hotel"]],
  ["marathon goal time", ["m_marathon_goal"]],
  ["how often do I run", ["m_marathon_plan"]],
  ["billing deploy days", ["m_bill_deploy"]],
  ["who approves schema changes", ["m_bill_owner"]],
  // inflections: plurals, -ing, -ed
  ["payment captures retries", ["m_bill_retry"]],
  ["invoice migration status", ["m_bill_status"]],
  ["practicing guitar", ["m_guitar"]],
  ["booking flight", ["m_japan_flights"]],
  // related words (no shared word)
  ["what does my wife do", ["m_maria_job"]],
  ["dietary restrictions", ["m_veg"]],
  ["Dad's medical issues", ["m_dad_health"]],
  ["holiday days at work", ["m_acme_vacation"]],
  ["what music do I like", ["m_music"]],
  // typos
  ["vegeterian", ["m_veg"]],
  ["anniversery", ["m_maria_anniv"]],
  ["renovaton budget", ["m_kitchen_budget"]],
  // accents, either way
  ["Krakow", ["m_buc", "krakow"]],
  ["Asociatia Artistilor", ["aats", "m_aats"]],
  ["Grünerløkka", ["m_cph"]],
  ["Tomas visiting", ["m_tomas"]],
  // names, aliases and identifiers
  ["AATS", ["aats", "m_aats"]],
  ["billing-svc", ["billing"]],
  ["Postgres", ["postgres", "m_bill_pg", "m_bill_pg_why"]],
  // decision intent
  ["why did we choose Postgres", ["m_bill_pg_why"]],
  ["why oak countertops", ["m_kitchen_counter"]],
  ["why SQLite", ["m_cf_sqlite"]],
  // status and handoff
  ["what's next for Context Federation", ["m_cf_handoff", "m_cf_status"]],
  // past (ended) items, only when asked for
  ["where did I live before", ["p_old_address"], { past: true }],
  ["MySQL", ["p_mysql"], { past: true }],
  // a shared space
  ["on-call rotation", ["t_oncall"], { spaces: ["acme"] }],
  ["incident runbook", ["t_runbook"], { spaces: ["~", "acme"] }],
  // focus
  ["status", ["m_kitchen_status"], { focus: "kitchen" }],
  ["decisions", ["m_bill_pg", "m_bill_pg_why"], { focus: "billing" }],
];

async function run(cf: CF, ids: Record<string, string>, [query, expected, o = {}]: Q) {
  const granted = o.spaces ?? ["~", "acme"];
  const r = (await cf.callTool(conn("lena", granted), "search", {
    query, limit: 10, max_tokens: 4000, ...(o.focus ? { focus: ids[o.focus] } : {}), ...(o.past ? { include_past: true } : {}),
  })).structuredContent as Results;
  const want = new Set(expected.map((h) => ids[h]));
  const rank = r.results.findIndex((x) => want.has(x.record.id));
  return rank < 0 ? 0 : rank + 1;
}

describe("retrieval benchmark", () => {
  it("finds the right memory for real-style questions (recall@5, MRR)", async () => {
    const { cf, ids } = await seed();
    const ranks: { q: string; rank: number }[] = [];
    for (const q of QUERIES) ranks.push({ q: q[0], rank: await run(cf, ids, q) });
    const recall5 = ranks.filter((r) => r.rank > 0 && r.rank <= 5).length / ranks.length;
    const recall1 = ranks.filter((r) => r.rank === 1).length / ranks.length;
    const mrr = ranks.reduce((s, r) => s + (r.rank ? 1 / r.rank : 0), 0) / ranks.length;
    const misses = ranks.filter((r) => !r.rank || r.rank > 5).map((r) => `${r.q} → ${r.rank || "not found"}`);
    console.log(`retrieval: ${QUERIES.length} queries, recall@1 ${recall1.toFixed(2)}, recall@5 ${recall5.toFixed(2)}, MRR ${mrr.toFixed(2)}${misses.length ? `\n  misses: ${misses.join("; ")}` : ""}`);
    expect(recall5).toBeGreaterThanOrEqual(0.95);
    expect(recall1).toBeGreaterThanOrEqual(0.8);
    expect(mrr).toBeGreaterThanOrEqual(0.85);
  });

  it("never returns ended items unless asked, nor spaces the connection wasn't granted", async () => {
    const { cf, ids } = await seed();
    const search = async (query: string, granted: string[], extra = {}) =>
      ((await cf.callTool(conn("lena", granted), "search", { query, limit: 25, ...extra })).structuredContent as Results).results.map((x) => x.record.id);
    expect(await search("lived in Bergen", ["~"])).not.toContain(ids.p_old_address);
    expect(await search("lived in Bergen", ["~"], { include_past: true })).toContain(ids.p_old_address);
    expect(await search("on-call rotation", ["~"])).not.toContain(ids.t_oncall);
  });

  it("among equally good matches, the most recently updated comes first", async () => {
    const cf = new CF(); addUser(cf, "uu", "U");
    const r = (await cf.callTool(conn("uu"), "remember", { memories: [
      { handle: "old", kind: "fact", text: "Team lunch is at the Thai place." },
      { handle: "new", kind: "fact", text: "Team lunch is at the pizza place." }] })).structuredContent as Created;
    const id = (h: string) => r.created.find((c) => c.handle === h)!.id;
    const age = (h: string, at: string) => { const m = cf.store.get(id(h)) as Memory; cf.store.put("memory", { ...m, updated_at: at }); };
    age("old", "2026-01-01T00:00:00.000Z"); age("new", "2026-06-01T00:00:00.000Z");
    const ids = async () => ((await cf.callTool(conn("uu"), "search", { query: "team lunch" })).structuredContent as Results).results.map((x) => x.record.id);
    expect((await ids())[0]).toBe(id("new"));
    age("old", "2026-09-01T00:00:00.000Z");
    expect((await ids())[0]).toBe(id("old"));
  });
});

describe("text helpers", () => {
  it("folds accents and case", () => {
    expect(fold("Artiștilor Tineri Kraków")).toBe("artistilor tineri krakow");
    expect(tokens("Tomáš's café")).toEqual([stem("tomas"), stem("cafe")]);
  });
  it("stems common inflections without over-stemming", () => {
    expect(stem("flights")).toBe("flight");
    expect(stem("parties")).toBe("party");
    expect(stem("running")).toBe("run");
    expect(stem("booked")).toBe("book");
    expect(stem("boxes")).toBe("box");
    expect(stem("status")).toBe("status");
    expect(stem("analysis")).toBe("analysis");
    expect(stem("glass")).toBe("glass");
    expect(stem("engineering")).not.toBe(stem("engine"));
  });
  it("one edit: insert, delete, substitute, swap; not two", () => {
    expect(oneEdit("vegetarian", "vegeterian")).toBe(true);
    expect(oneEdit("renovation", "renovaton")).toBe(true);
    expect(oneEdit("recieve", "receive")).toBe(true);
    expect(oneEdit("kitchen", "kitchens2")).toBe(false);
    expect(oneEdit("budget", "gadget")).toBe(false);
  });
  it("similarity is word overlap after folding and stemming", () => {
    expect(similarity("Ana's birthday is on 14 March", "Ana birthday: 14 March")).toBeGreaterThanOrEqual(0.6);
    expect(similarity("Ana's birthday is on 14 March", "Dad has knee surgery in January")).toBe(0);
  });
});

describe("storage: duplicates, near-duplicates, collisions, timestamps", () => {
  it("merges an exact duplicate (case and spacing ignored), adding the new source", async () => {
    const cf = new CF(); addUser(cf, "uu", "U");
    const a = (await cf.callTool(conn("uu"), "remember", { memories: [{ kind: "fact", text: "Ana's birthday is on 14 March." }] })).structuredContent as Created;
    const b = (await cf.callTool(conn("uu"), "remember", { memories: [{ kind: "fact", text: "  ana's birthday   is on 14 march. ", source: { kind: "conversation", ref: "chat-2" } }] })).structuredContent as Created;
    expect(b.created).toHaveLength(0);
    expect(b.merged[0]).toMatchObject({ id: a.created[0].id, reason: "duplicate_memory" });
    expect(cf.store.memories(cf.store.spaces().map((s) => s.id)).filter((m: Memory) => /birthday/.test(m.text))).toHaveLength(1);
  });

  it("warns about a near-duplicate about the same subject and names it; supersedes ends the old one", async () => {
    const cf = new CF(); addUser(cf, "uu", "U");
    const a = (await cf.callTool(conn("uu"), "remember", { entities: [{ handle: "ana", type: "person", label: "Ana" }],
      memories: [{ kind: "fact", text: "Ana works as a nurse in Gdańsk.", about: ["ana"] }] })).structuredContent as Created;
    const old = a.created.find((c) => c.id.startsWith("mem_"))!.id;
    const b = (await cf.callTool(conn("uu"), "remember", { memories: [{ kind: "fact", text: "Ana works as a nurse in Kraków.", about: ["Ana"] }] })).structuredContent as Created;
    expect(b.created).toHaveLength(1);
    expect(b.warnings[0].message).toContain(old);
    // A different subject, or a different kind, isn't flagged.
    const c = (await cf.callTool(conn("uu"), "remember", { memories: [{ kind: "preference", text: "Ana works as a nurse in Gdańsk.", about: ["Ana"] }] })).structuredContent as Created;
    expect(c.warnings).toHaveLength(0);
    // Saving with supersedes: no warning, the old one ends, history links them.
    const d = (await cf.callTool(conn("uu"), "remember", { memories: [{ kind: "fact", text: "Ana works as a nurse in Kraków since May.", about: ["Ana"], supersedes: old }] })).structuredContent as Created;
    expect(d.warnings).toHaveLength(0);
    expect((cf.store.get(old) as Memory).valid_to).not.toBeNull();
    expect((cf.store.get(d.created[0].id) as Memory).supersedes).toBe(old);
  });

  it("lists near-duplicate memories for review; keeping one ends the other, 'keep both' hides the pair", async () => {
    const cf = new CF(); addUser(cf, "uu", "U");
    const r = (await cf.callTool(conn("uu"), "remember", { entities: [{ handle: "d", type: "person", label: "Dad" }], memories: [
      { handle: "a", kind: "fact", text: "Christmas gift idea for Dad: a fly-fishing reel.", about: ["d"] },
      { handle: "b", kind: "fact", text: "Gift idea for Dad for Christmas: fly-fishing reel", about: ["d"] },
      { handle: "c", kind: "fact", text: "Dad has knee surgery in January.", about: ["d"] }] })).structuredContent as Created;
    const id = (h: string) => r.created.find((c) => c.handle === h)!.id;
    const pairs = memoryDuplicates(cf, "uu");
    expect(pairs).toHaveLength(1);
    expect(pairs[0].items.map((i) => i.id).sort()).toEqual([id("a"), id("b")].sort());
    keepMemory(cf, "uu", id("a"), id("b"));
    const dropped = cf.store.get(id("b")) as Memory;
    expect(dropped.valid_to).not.toBeNull();
    expect(dropped.extensions["dev.contextfederation/replaced_by"]).toBe(id("a"));
    expect(memoryDuplicates(cf, "uu")).toHaveLength(0);
    expect(() => keepMemory(cf, "uu", id("a"), id("b"))).toThrow();          // already ended
  });

  it("parallel writes of the same memory collide into one (each write is one transaction)", async () => {
    const cf = new CF(); addUser(cf, "uu", "U");
    await Promise.all(Array.from({ length: 10 }, (_, i) =>
      cf.callTool(conn("uu"), "remember", { memories: [{ kind: "fact", text: "The wifi password hint is the dog's name.", source: { kind: "conversation", ref: `c${i}` } }] })));
    const ms = cf.store.memories(cf.store.spaces().map((s) => s.id)).filter((m: Memory) => /wifi/.test(m.text));
    expect(ms).toHaveLength(1);
    expect(ms[0].provenance.sources.length).toBe(10);
  });

  it("parallel status updates leave exactly one current status, the others ended", async () => {
    const cf = new CF(); addUser(cf, "uu", "U");
    await Promise.all(Array.from({ length: 5 }, (_, i) =>
      cf.callTool(conn("uu"), "remember", { memories: [{ kind: "status", text: `Kitchen: step ${i} done.` }] })));
    const ms = cf.store.memories(cf.store.spaces().map((s) => s.id)).filter((m: Memory) => m.kind === "status");
    expect(ms).toHaveLength(5);
    expect(ms.filter((m) => m.valid_to === null)).toHaveLength(1);
  });

  it("timestamps: created and updated are ISO UTC; a merge bumps updated, not created; ending sets valid_to", async () => {
    const cf = new CF(); addUser(cf, "uu", "U");
    const a = (await cf.callTool(conn("uu"), "remember", { memories: [{ kind: "fact", text: "Plays chess on Fridays." }] })).structuredContent as Created;
    const m0 = cf.store.get(a.created[0].id) as Memory;
    expect(m0.created_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/);
    expect(m0.updated_at).toBe(m0.created_at);
    await new Promise((r) => setTimeout(r, 5));
    await cf.callTool(conn("uu"), "remember", { memories: [{ kind: "fact", text: "Plays chess on Fridays.", source: { kind: "conversation", ref: "x" } }] });
    const m1 = cf.store.get(m0.id) as Memory;
    expect(m1.created_at).toBe(m0.created_at);
    expect(m1.updated_at > m0.updated_at).toBe(true);
    await cf.callTool(conn("uu"), "forget", { ref: m0.id, mode: "end" });
    const m2 = cf.store.get(m0.id) as Memory;
    expect(m2.valid_to).not.toBeNull();
    expect(m2.valid_to! >= m1.updated_at).toBe(true);
  });
});
