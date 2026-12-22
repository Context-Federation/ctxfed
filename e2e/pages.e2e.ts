// Every page, on every device: accessibility (axe), layout rules from the mobile audit, and visual snapshots.
import { expect, PAGES, seriousProblems, test, touchProblems } from "./fixtures";
import { createSharedSpace } from "../dist/hosted/accounts.js";

const isPhone = (name: string) => name === "phone" || name === "android";

for (const p of PAGES) {
  test.describe(p.name, () => {
    test.beforeEach(async ({ app, world }) => {
      await app.goto(`${world.base}${p.path}`);
      await app.locator("main h1").first().waitFor();
      if (p.ready) await app.locator("main").getByText(p.ready).first().waitFor();
      await app.waitForLoadState("networkidle");
    });

    test("has no serious accessibility problems", async ({ app }) => {
      expect(await seriousProblems(app)).toEqual([]);
    });

    test("fits the screen and is usable by touch", async ({ app }, info) => {
      const overflow = await app.evaluate(() => document.scrollingElement!.scrollWidth - window.innerWidth);
      expect(overflow, "horizontal scroll").toBeLessThanOrEqual(0);
      if (!isPhone(info.project.name)) return;
      const problems = await touchProblems(app);
      expect(problems).toEqual([]);
    });

    test("looks as approved @visual", async ({ app }, info) => {
      test.skip(p.name === "map", "the map's layout has randomness; covered by its own test");
      await app.addStyleTag({ content: "*{transition:none!important;animation:none!important}" });
      await expect(app).toHaveScreenshot(`${p.name}.png`, { fullPage: true, mask: [app.locator("time"), app.locator("[data-dynamic]")] });
      await app.emulateMedia({ colorScheme: "dark" });
      await expect(app).toHaveScreenshot(`${p.name}-dark.png`, { fullPage: true, mask: [app.locator("time"), app.locator("[data-dynamic]")] });
      void info;
    });
  });
}

test("a long space name doesn't make any page wider than the screen", async ({ app, world }) => {
  const long = "engineering-platform-and-infrastructure";
  createSharedSpace(world.cf, { path: long, owner: "sarah" }); createSharedSpace(world.cf, { path: `${long}/${long}`, owner: "sarah" });
  for (const p of [...PAGES, { name: "its own page", path: `/app/spaces/${long}/${long}` }]) {
    await app.goto(`${world.base}${p.path}`);
    await app.locator("main h1").first().waitFor();
    await app.waitForLoadState("networkidle");
    expect([p.name, await app.evaluate(() => Math.max(0, document.scrollingElement!.scrollWidth - window.innerWidth))]).toEqual([p.name, 0]);
  }
});
