// Shared skills in the web app: a skill an AI tool proposed shows under Needs you, its diff puts permission changes and
// warnings first, and accepting it shares it. Also accessibility and fit on every device.
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "./fixtures";

const agent = { user: "sarah", granted: ["~", "novapay"], default_write_space: "novapay", elicitation: false, trusted_for_rules: false, client: "https://claude.ai/x" };
const md = (body: string, extra = "") => `---\nname: release-checklist\ndescription: Steps to cut and verify a release. Use before tagging.\n${extra}---\n\n# Release checklist\n\n${body}`;

test.describe("skills", () => {
  test("review a proposed skill, then a new version with its diff, and accept both", async ({ app, world }) => {
    const r = await world.cf.callTool(agent, "save_skill", { space: "novapay", files: [{ path: "SKILL.md", text: md("1. Run the tests.\n2. Tag the release.\n") }] });
    const id = (r.structuredContent as { skill: { id: string } }).skill.id;
    await app.goto(`${world.base}/app/review`);
    await expect(app.getByRole("heading", { name: "Skills" })).toBeVisible();
    // It says whose tool it was, and that it is a new one.
    await expect(app.getByText(/suggests? a new skill release-checklist/)).toBeVisible();
    await app.getByRole("link", { name: "Read it" }).click();
    await expect(app.getByRole("heading", { name: /Changes in release-checklist v1/ })).toBeVisible();
    await expect(app.getByText("A new skill: everything is new.")).toBeVisible();
    await app.getByRole("button", { name: "Accept" }).click();
    await expect(app.getByRole("heading", { name: "Version 1, as shared" })).toBeVisible();

    await world.cf.callTool(agent, "save_skill", { space: "novapay", note: "Check staging first",
      files: [{ path: "SKILL.md", text: md("1. Run the tests.\n2. Check staging.\n3. Tag the release.\n", "allowed-tools: Bash(git:*)\n") },
              { path: "scripts/check.sh", text: "#!/bin/sh\ngit status --short\n", executable: true }] });
    await app.goto(`${world.base}/app/review`);
    await expect(app.getByText(/changed the skill release-checklist/)).toBeVisible();
    await app.goto(`${world.base}/app/skills/${id}/versions/2`);
    await expect(app.getByRole("heading", { name: "Permission changes" })).toBeVisible();
    await expect(app.getByText("Bash(git:*)").first()).toBeVisible();
    await expect(app.getByText("Contains scripts").first()).toBeVisible();
    await expect(app.getByText("2. Check staging.")).toBeVisible();
    await expect(app.getByText("Compared with v1, the version shared now.")).toBeVisible();
    const axe = await new AxeBuilder({ page: app }).disableRules(["region"]).analyze();
    expect(axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id)).toEqual([]);
    const overflow = await app.evaluate(() => document.scrollingElement!.scrollWidth - window.innerWidth);
    expect(overflow, "horizontal scroll").toBeLessThanOrEqual(0);
    await app.getByRole("button", { name: "Accept" }).click();
    await expect(app.getByRole("heading", { name: "Version 2, as shared" })).toBeVisible();
    await app.getByRole("tab", { name: "scripts/check.sh (script)" }).click();
    await expect(app.getByText("git status --short")).toBeVisible();
    const got = await world.cf.callTool(agent, "get_skill", { ref: "release-checklist" });
    expect((got.structuredContent as { skill: { version: number } }).skill.version).toBe(2);
  });

  test("the skills list, and stopping sharing asks first", async ({ app, world }) => {
    const r = await world.cf.callTool(agent, "save_skill", { space: "novapay", files: [{ path: "SKILL.md", text: md("1. Tag.\n") }] });
    world.cf.confirmSkill("sarah", (r.structuredContent as { skill: { id: string } }).skill.id, 1);
    await app.goto(`${world.base}/app/skills`);
    await expect(app.getByRole("heading", { name: "Skills", exact: true })).toBeVisible();
    await app.getByRole("link", { name: "release-checklist" }).click();
    await app.getByRole("button", { name: "Stop sharing…" }).click();
    await app.getByRole("button", { name: "Stop sharing", exact: true }).click();
    await expect(app.getByText("No skills yet.")).toBeVisible();
  });
});
