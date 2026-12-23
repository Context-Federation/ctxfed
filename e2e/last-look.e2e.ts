// What the last look at the whole app asked for: nothing typed is lost, long lists stay short, several things end at once,
// answers reach whoever suggested something, and the pages hold on a small phone and with large text.
import { addMember, addUser, createSharedSpace, setPassword } from "../dist/hosted/accounts.js";
import type { Memory } from "../dist/types.js";
import { expect, PASSWORD, signIn, test, type World } from "./fixtures.js";

const agent = (user: string, granted: string[]) => ({ user, granted, default_write_space: granted[0], elicitation: false, trusted_for_rules: false, client: "https://claude.ai/x" });
const at = (world: World, id: string) => world.cf.store.get(id) as Memory;
const many = async (world: World, n: number, text: (i: number) => string) => {
  const r = await world.cf.callTool(agent("sarah", ["~"]), "remember", { entities: [{ handle: "g", type: "project", label: "Garden", distinct: true }],
    memories: Array.from({ length: n }, (_, i) => ({ kind: "fact", text: text(i), about: ["g"] })) });
  return (r.structuredContent as { created: { id: string }[] }).created.map((c) => c.id).filter((id) => id.startsWith("mem_"));
};
const WORDS = ["roses", "fence", "compost", "shed", "lawn", "pond", "hedge", "tools", "seeds", "bench"];

test("an edit that wasn't saved is there again, also after another memory was opened", async ({ app, world }) => {
  await app.goto(`${world.base}/app/context`);
  const row = app.getByRole("button", { name: /Vegetarian; doesn't eat fish either/ });
  await row.click();
  const words = app.getByRole("dialog").getByLabel("What your AI tools should know");
  await words.fill("Vegetarian, and no eggs.");
  await app.keyboard.press("Escape");
  expect(at(world, world.ids.veg).text).toBe("Vegetarian; doesn't eat fish either.");
  await app.reload();
  await row.click();
  await expect(words).toHaveValue("Vegetarian, and no eggs.");
  await app.getByRole("dialog").getByRole("button", { name: "Save changes" }).click();
  await expect(app.getByRole("dialog")).toHaveCount(0);
  await expect(app.getByRole("button", { name: /Vegetarian, and no eggs/ })).toBeInViewport();
});

test("a long list shows five of each and the rest on request; several end at once, and Undo brings them back", async ({ app, world }) => {
  const ids = await many(world, 9, (i) => `The ${WORDS[i]} in the garden need work in ${2030 + i}.`);
  await app.goto(`${world.base}/app/context`);
  const rows = app.getByRole("button", { name: /in the garden need work/ });
  await expect(rows).toHaveCount(5);
  await app.getByRole("button", { name: "Show all 9" }).click();
  await expect(rows).toHaveCount(9);
  await app.getByRole("button", { name: "More", exact: true }).click();
  await app.getByRole("button", { name: "Select several" }).click();
  for (const w of ["roses", "fence", "shed"]) await app.getByLabel(new RegExp(`^Select: The ${w}`)).check();
  await app.getByRole("region", { name: "Selected memories" }).getByRole("button", { name: "End them" }).click();
  await expect(app.getByText("Ended 3.", { exact: true })).toBeVisible();
  expect(ids.filter((id) => at(world, id).valid_to)).toHaveLength(3);
  await app.getByRole("button", { name: "Undo" }).click();
  await expect(app.getByText("Undone.", { exact: true })).toBeVisible();
  expect(ids.filter((id) => at(world, id).valid_to)).toHaveLength(0);
});

test("whoever suggested a rule reads what became of it, and can suggest it again", async ({ app, browser, world }) => {
  await world.cf.callTool(agent("rob", ["novapay", "~"]), "remember", { space: "novapay", memories: [{ kind: "rule", text: "Never deploy after lunch." }] });
  const rule = (text: string) => world.cf.store.memories(world.cf.store.spaces().map((s) => s.id)).find((m) => m.text === text), id = rule("Never deploy after lunch.")!.id;
  world.cf.confirm("sarah", world.ids.rule);
  setPassword(world.cf, "rob", PASSWORD);
  const other = await browser.newContext(), rob = await other.newPage();
  await signIn(rob, world.base, "rob");
  await expect(rob.getByText(/1 rule you suggested waits for Sarah Chen/)).toBeVisible();
  await app.reload();
  await app.getByRole("button", { name: "Dismiss" }).click();
  await expect(app.getByRole("alertdialog")).toContainText("Rob Diaz");
  await app.getByRole("alertdialog").getByRole("button", { name: "Delete it" }).click();
  await expect.poll(() => world.cf.store.get(id)).toBeUndefined();
  await rob.reload();
  await expect(rob.getByText(/Sarah Chen didn't accept/)).toBeVisible();
  await expect(rob.getByText(/Never deploy after lunch\./)).toBeVisible();
  await rob.getByRole("button", { name: "Edit and suggest again" }).click();
  const sheet = rob.getByRole("dialog");
  await expect(sheet.getByLabel("What your AI tools should know")).toHaveValue("Never deploy after lunch.");
  await sheet.getByLabel("What your AI tools should know").fill("Never deploy on Friday afternoon.");
  await sheet.getByRole("button", { name: "Add", exact: true }).click();
  await expect.poll(() => rule("Never deploy on Friday afternoon.")?.state).toBe("proposed");
  await other.close();
});

test("before an account or a space goes, the page says what goes with it and how to keep it", async ({ app, world }) => {
  await app.goto(`${world.base}/app/spaces/novapay`);
  await app.getByRole("button", { name: "More", exact: true }).click();
  await app.getByRole("button", { name: /^Delete/ }).click();
  await expect(app.getByRole("alertdialog")).toContainText("This deletes 1 memory and 1 document.");
  await expect(app.getByRole("alertdialog")).toContainText("To keep what is in it, use Download everything in Settings first, and check that the file opens.");
});

test("each page has its own title", async ({ app, world }) => {
  for (const [path, title] of [["context", "Context"], ["review", "Needs you"], ["connections", "AI tools"], ["settings", "Settings"], ["spaces/novapay", "novapay"]]) {
    await app.goto(`${world.base}/app/${path}`);
    await expect(app, path).toHaveTitle(new RegExp(`^${title}`));
  }
});

const PAGES = ["", "context", "review", "connections", "spaces", "spaces/novapay", "spaces/novapay#people", "settings", "settings/import", "knowledge?space=novapay", "timeline"];
for (const [name, width, size] of [["a phone of 320 pixels", 320, 100], ["text at 200%", 390, 200]] as const)
  test(`nothing runs off the page: ${name}`, async ({ app, world }) => {
    addUser(world.cf, "max", "Maximiliana Oosterhuis-van der Berg"); addMember(world.cf, "novapay", "max", "editor");
    createSharedSpace(world.cf, { path: "operations", owner: "sarah", name: "Operations and administration" });
    await app.setViewportSize({ width, height: 700 });
    if (size !== 100) await app.addInitScript((s) => { const on = () => { document.documentElement.style.fontSize = `${s}%`; }; if (document.documentElement) on(); else addEventListener("DOMContentLoaded", on); }, size);
    for (const path of PAGES) {
      await app.goto(`${world.base}/app/${path}`); await app.reload();
      await expect(app.getByRole("heading").first()).toBeVisible();
      await app.waitForLoadState("networkidle");
      const over = await app.evaluate(() => { const w = innerWidth;
        return [document.documentElement.scrollWidth - w, ...[...document.querySelectorAll<HTMLElement>("main *, [role=dialog] *, nav *")].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 1 && r.height > 1 && r.right > w + 1 && getComputedStyle(e).visibility !== "hidden" && !e.closest("[class*=overflow-x]"); }).slice(0, 3).map((e) => e.outerHTML.slice(0, 160))]; });
      expect.soft(over, path).toEqual([0]);
    }
  });
