// Every page, on every device: accessibility (axe), layout rules from the mobile audit, and visual snapshots.
import AxeBuilder from "@axe-core/playwright";
import { expect, PAGES, test } from "./fixtures";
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
      const r = await new AxeBuilder({ page: app }).disableRules(["region"]).analyze();
      const bad = r.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
      expect(bad.map((v) => `${v.id}: ${v.help} (${v.nodes.length}× e.g. ${v.nodes[0]?.target})`)).toEqual([]);
    });

    test("fits the screen and is usable by touch", async ({ app }, info) => {
      const overflow = await app.evaluate(() => document.scrollingElement!.scrollWidth - window.innerWidth);
      expect(overflow, "horizontal scroll").toBeLessThanOrEqual(0);
      if (!isPhone(info.project.name)) return;
      const problems = await app.evaluate(() => {
        const out: string[] = [];
        const visible = (el: Element) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden"; };
        // iOS zooms into fields under 16px.
        for (const el of document.querySelectorAll("input:not([type=hidden]):not([type=checkbox]):not([type=radio]), select, textarea"))
          if (visible(el) && parseFloat(getComputedStyle(el).fontSize) < 16) out.push(`field under 16px: ${(el as HTMLInputElement).name || el.id || el.outerHTML.slice(0, 60)}`);
        // Tap targets of at least 44×44 (WCAG 2.5.5); inline links in text are exempt.
        for (const el of document.querySelectorAll("button, [role=button], summary, select, a.inline-flex, nav a")) {
          if (!visible(el) || el.closest("[data-canvas]") || el.closest("canvas")) continue;
          const r = el.getBoundingClientRect();
          if (r.height < 43.5 || r.width < 43.5) out.push(`tap target ${Math.round(r.width)}×${Math.round(r.height)}: ${(el.textContent || el.getAttribute("aria-label") || el.tagName).trim().slice(0, 40)}`);
        }
        return out;
      });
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
