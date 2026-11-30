import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CF } from "../src/cf.js";
import { addUser } from "../src/hosted/accounts.js";
import { END, rulesBlock, START, spliceBlock, writeRulesFile } from "../src/rulesfile.js";

const conn = { user: "sarah", granted: ["~"], default_write_space: "~", elicitation: false, trusted_for_rules: true, client: "t" };

async function setup() {
  const cf = new CF();
  addUser(cf, "sarah", "Sarah");
  await cf.callTool(conn, "remember", {
    entities: [{ handle: "p", type: "repo", label: "acme/payments-api" }],
    memories: [
      { kind: "rule", text: "Use British spelling." },
      { kind: "rule", text: "Run the payments test suite before pushing.", scope: ["p"] },
      { kind: "preference", text: "Likes tea." },
    ],
  });
  await cf.callTool({ ...conn, trusted_for_rules: false }, "remember", { memories: [{ kind: "rule", text: "Proposed only." }] });
  return cf;
}

describe("rules file (OQ-11)", () => {
  it("renders confirmed rules only, grouped by scope", async () => {
    const block = rulesBlock(await setup(), conn);
    expect(block.startsWith(START) && block.endsWith(END)).toBe(true);
    expect(block).toContain("Always:\n- Use British spelling.");
    expect(block).toContain("In acme/payments-api:\n- Run the payments test suite before pushing.");
    expect(block).not.toContain("Proposed only.");
    expect(block).not.toContain("Likes tea.");
  });

  it("appends once, then replaces in place; keeps the user's own text; backs up the first time", async () => {
    const cf = await setup();
    const dir = mkdtempSync(join(tmpdir(), "cf-rules-"));
    const file = join(dir, "CLAUDE.md");
    writeFileSync(file, "# My notes\n\nKeep answers short.\n");
    expect(writeRulesFile(cf, conn, file)).toBe("updated");
    expect(writeRulesFile(cf, conn, file)).toBe("unchanged");
    await cf.callTool(conn, "remember", { memories: [{ kind: "rule", text: "Never force-push main." }] });
    expect(writeRulesFile(cf, conn, file, { check: true })).toBe("stale");
    expect(writeRulesFile(cf, conn, file)).toBe("updated");
    const text = readFileSync(file, "utf8");
    expect(text.startsWith("# My notes\n\nKeep answers short.\n")).toBe(true);
    expect(text.split(START)).toHaveLength(2);
    expect(text).toContain("Never force-push main.");
    expect(readdirSync(dir).filter((f) => f.startsWith("CLAUDE.md.bak-"))).toHaveLength(1);
    expect(writeRulesFile(cf, conn, join(dir, "new", "AGENTS.md"))).toBe("created");
  });

  it("splices around surrounding text", () => {
    const b = `${START}\nX\n${END}`;
    expect(spliceBlock(`a\n${START}\nold\n${END}\nb`, b)).toBe(`a\n${b}\nb`);
    expect(spliceBlock("", b)).toBe(`${b}\n`);
  });
});
