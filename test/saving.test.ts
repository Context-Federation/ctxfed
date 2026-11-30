// Saving quality: hints when the kind looks wrong, and counters of how saves go (never content).
import { describe, expect, it } from "vitest";
import { CF } from "../src/cf.js";
import { addUser } from "../src/hosted/accounts.js";
import { health } from "../src/metrics.js";
import { kindHint } from "../src/write.js";

const conn = { user: "sarah", granted: ["~"], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "t" };

describe("kind hints", () => {
  it("flags likings saved as rules, finished things saved as statuses, instructions saved as preferences", () => {
    expect(kindHint("rule", "I prefer tea over coffee.")?.id).toBe("rule_is_preference");
    expect(kindHint("rule", "Never push to main without review.")).toBeUndefined();
    expect(kindHint("status", "Finished the AATS coordinator role in 2024.")?.id).toBe("status_is_past");
    expect(kindHint("status", "Kitchen: cabinets ordered, installation next.")).toBeUndefined();
    expect(kindHint("status", "Finished the frontend; now working on the API.")).toBeUndefined();
    expect(kindHint("preference", "Never use emojis in answers.")?.id).toBe("preference_is_rule");
    expect(kindHint("preference", "Likes short answers.")).toBeUndefined();
    expect(kindHint("fact", "I prefer tea.")).toBeUndefined();
  });

  it("returns the hint as a warning, still saves, and counts it", async () => {
    const cf = new CF(); addUser(cf, "sarah", "Sarah");
    const r = (await cf.callTool(conn, "remember", { memories: [{ kind: "rule", text: "I love jazz." }, { kind: "fact", text: "Has a cat." }] })).structuredContent as
      { created: unknown[]; warnings: { path: string; message: string }[] };
    expect(r.created).toHaveLength(2);
    expect(r.warnings).toEqual([expect.objectContaining({ path: "/memories/0", message: expect.stringContaining("preference") })]);
    const rows = cf.store.db.prepare("SELECT name, SUM(count) n FROM metrics_hourly WHERE kind = 'saving' GROUP BY name").all() as { name: string; n: number }[];
    const n = Object.fromEntries(rows.map((x) => [x.name, x.n]));
    expect(n).toMatchObject({ saved_rule: 1, saved_fact: 1, kind_hint_rule_is_preference: 1 });
    await cf.callTool(conn, "remember", { memories: [{ kind: "fact", text: "has a cat." }] });
    expect((cf.store.db.prepare("SELECT SUM(count) n FROM metrics_hourly WHERE kind = 'saving' AND name = 'exact_duplicate'").get() as { n: number }).n).toBe(1);
    expect(health(cf.store.db, 1)).toBeTruthy();
  });
});
