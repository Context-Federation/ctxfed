// Moving things and seeing what happened: who will see them is said first, one tap moves, Undo takes them back,
// a rule still waits for the space's owner, and messages are in view wherever you are on the page.
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, OFFLINE, PASSWORD, signIn, test, type World } from "./fixtures";
import { addMember, addUser, createSharedSpace, inviteToSpace, setPassword } from "../dist/hosted/accounts.js";

const agent = (user: string, granted: string[]) => ({ user, granted, default_write_space: granted[0], elicitation: false, trusted_for_rules: false, client: "https://claude.ai/x" });
const spaceOf = (w: World, id: string) => w.cf.store.spaces().find((s) => s.id === w.cf.store.get(id)!.space)!.slug;
const novapay = (page: Page) => page.getByRole("radio", { name: "novapay", exact: true });
const message = (page: Page) => page.locator("[data-messages]");
const facts = (page: Page) => page.locator("[data-move-facts]");
/** Everything the sheet says about the chosen space is on the screen, above the button that agrees to it. */
async function readable(page: Page) {
  const button = (await page.getByRole("dialog").getByRole("button", { name: /^Move .* to / }).boundingBox())!;
  for (const line of await facts(page).locator("p").all()) {
    await expect(line).toBeInViewport({ ratio: 1 });
    const b = (await line.boundingBox())!;
    expect(b.y + b.height).toBeLessThanOrEqual(button.y);
  }
}

test("from the edit panel: see who will read it, move it, see it there, take it back", async ({ app, world }) => {
  const { ids } = world;
  inviteToSpace(world.cf, "novapay", "kim@example.com", "reader", "sarah");
  await app.goto(`${world.base}/app/context`);
  await app.getByText("Prefers Go for backend services.").click();
  await app.getByRole("dialog", { name: "Preference" }).getByRole("button", { name: "Move", exact: true }).click();
  const sheet = app.getByRole("dialog", { name: "Move this memory" });
  await expect(sheet.getByText("Only you can see it now.")).toBeVisible();
  // The one shared space is chosen already, and it says who is in it, invited people too.
  await expect(novapay(app)).toBeChecked();
  await expect(facts(app)).toContainText("Rob Diaz will see it. 1 invited person will too, once they join.");
  await readable(app);
  expect(spaceOf(world, ids.go)).not.toBe("novapay");
  await sheet.getByRole("button", { name: "Move this memory to novapay" }).click();

  await expect(message(app)).toContainText("1 memory is now in novapay.");
  await expect(message(app)).toBeInViewport();
  await expect(message(app).locator("[tabindex]")).toBeFocused();              // so Undo is the next Tab for a keyboard
  expect(spaceOf(world, ids.go)).toBe("novapay");
  expect(world.cf.store.pendingMoves()).toHaveLength(0);

  await message(app).getByRole("link", { name: "See it" }).click();
  await expect(app).toHaveURL(/space=novapay/);
  await expect(message(app)).toContainText("Moved to novapay.");
  await expect(app.getByText("Prefers Go for backend services.")).toBeVisible();
  await message(app).getByRole("button", { name: "Undo" }).click();
  await expect(message(app)).toContainText("Taken back. Only you can see it now. Someone may already have read it.");
  await expect(app.getByText("Prefers Go for backend services.")).toHaveCount(0);
  await expect(message(app).locator("[tabindex]")).toBeFocused();
  expect(spaceOf(world, ids.go)).not.toBe("novapay");
});

test("closing the Move sheet goes back to the edit panel, and unsaved words are never lost to a move", async ({ app, world }) => {
  await app.goto(`${world.base}/app/context`);
  await app.getByText("Prefers Go for backend services.").click();
  const edit = app.getByRole("dialog", { name: "Preference" });
  await edit.getByRole("button", { name: "Move", exact: true }).click();
  await expect(app.getByRole("dialog", { name: "Move this memory" })).toBeVisible();
  await app.keyboard.press("Escape");
  await expect(edit).toBeVisible();
  await edit.getByLabel("What your AI tools should know").fill("Prefers Rust.");
  await edit.getByRole("button", { name: "Move", exact: true }).click();
  await expect(edit.getByText("Save your changes first, then move it.")).toBeVisible();
  await expect(edit.getByLabel("What your AI tools should know")).toHaveValue("Prefers Rust.");
});

test("tick a project, move everything about it in one go, with the project itself", async ({ app, world }, info) => {
  const { ids } = world;
  createSharedSpace(world.cf, { path: "climbing", owner: "sarah" });
  await app.goto(`${world.base}/app/context`);
  await app.getByRole("button", { name: "More" }).click();
  await app.getByRole("button", { name: "Select several" }).click();
  await app.getByRole("checkbox", { name: "Select all about Apollo" }).check();
  const bar = app.getByRole("region", { name: "Selected memories" });
  await expect(bar.getByText("3 selected")).toBeVisible();
  await expect(bar).toBeInViewport();
  await bar.getByRole("button", { name: "Move" }).click();

  const sheet = app.getByRole("dialog", { name: "Move 3 memories" });
  await expect(sheet.getByRole("checkbox", { name: /Move Apollo too/ })).toBeChecked();
  await expect(sheet.getByRole("listitem").filter({ hasText: "climbing" })).toContainText("Nobody else yet");
  // Two places: nothing is chosen for you, and pressing Move says what's missing.
  await sheet.getByRole("button", { name: "Move", exact: true }).click();
  await expect(sheet.getByText("Choose where to first.")).toBeVisible();
  await novapay(app).check();
  await expect(facts(app)).toContainText("Rob Diaz will see them.");
  await expect(facts(app)).toContainText("Apollo moves too.");
  await readable(app);
  const r = await new AxeBuilder({ page: app }).disableRules(["region"]).analyze();
  expect(r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id)).toEqual([]);
  if (info.project.name === "phone") for (const el of await sheet.getByRole("button").all()) expect((await el.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
  await sheet.getByRole("button", { name: "Move 3 memories to novapay" }).click();

  await expect(message(app)).toContainText("3 memories and Apollo are now in novapay.");
  for (const id of [ids.apollo, ids.status, ids.pg, ids.handoff]) expect(spaceOf(world, id)).toBe("novapay");
  await message(app).getByRole("button", { name: "Undo" }).click();
  await expect(message(app)).toContainText("Taken back.");
  for (const id of [ids.apollo, ids.status, ids.pg, ids.handoff]) expect(spaceOf(world, id)).not.toBe("novapay");
});

test("leaving the project behind is one untick, and says what that means", async ({ app, world }) => {
  const { ids } = world;
  await app.goto(`${world.base}/app/context`);
  await app.getByText("Apollo launches in March.").click();
  await app.getByRole("button", { name: "Move", exact: true }).click();
  await app.getByRole("checkbox", { name: /Move Apollo too/ }).uncheck();
  await expect(app.getByText("Without it, others don't see who or what is meant.")).toBeVisible();
  await app.getByRole("button", { name: "Move this memory to novapay" }).click();
  await expect(message(app)).toContainText("1 memory is now in novapay.");
  expect(spaceOf(world, ids.status)).toBe("novapay");
  expect(spaceOf(world, ids.apollo)).not.toBe("novapay");
});

test("what no list shows is said before it moves: other names and longer notes", async ({ app, world }) => {
  await world.cf.callTool(agent("sarah", ["~"]), "remember", { entities: [{ handle: "k", type: "project", label: "Harbour deal", description: "Buying the harbour office", aliases: ["Project Kite"], attributes: { budget: 2400000 } }],
    memories: [{ kind: "status", text: "The harbour deal closes in May.", detail: "Our ceiling is 4 million.", about: ["k"] }] });
  await app.goto(`${world.base}/app/context`);
  await app.getByText("The harbour deal closes in May.").click();
  await app.getByRole("button", { name: "Move", exact: true }).click();
  const sheet = app.getByRole("dialog", { name: "Move this memory" });
  await expect(sheet.getByText("Buying the harbour office. Also called Project Kite.").first()).toBeVisible();
  await sheet.getByText("Read everything that moves").click();
  await expect(sheet.getByText("Longer notes, details or sources saved with it move too.")).toBeVisible();
  await expect(sheet.getByText("Our ceiling is 4 million.")).toBeVisible();
  await expect(sheet.getByText("budget: 2400000")).toBeVisible();
});

test("a rule moved in by someone who isn't an owner waits for the owner, and the sheet says so first", async ({ page, world }) => {
  const r = await world.cf.callTool({ ...agent("rob", ["~"]), client: "web", trusted_for_rules: true }, "remember", { memories: [{ kind: "rule", text: "Run the linter before pushing." }] });
  const id = (r.structuredContent as { created: { id: string }[] }).created[0].id;
  await signIn(page, world.base, "rob");
  await page.goto(`${world.base}/app/context`);
  await page.getByText("Run the linter before pushing.").click();
  await page.getByRole("button", { name: "Move", exact: true }).click();
  await expect(facts(page)).toContainText("This is a rule. It goes to Sarah Chen to accept first. After that, only an owner of novapay can take it back. If they say no, it is deleted, for you too.");
  await readable(page);
  await page.getByRole("button", { name: "Move this memory to novapay" }).click();
  await expect(message(page)).toContainText("It is a rule, so it waits for Sarah Chen to accept it.");
  expect(spaceOf(world, id)).toBe("novapay");
  expect((world.cf.store.get(id) as { state: string }).state).toBe("proposed");
  // The owner accepts it before Undo is pressed: it stays, and the message says who and why.
  world.cf.confirm("sarah", id);
  await message(page).getByRole("button", { name: "Undo" }).click();
  await expect(message(page)).toContainText("Not taken back: Sarah Chen accepted this rule, so only an owner of novapay can move it out.");
  expect(spaceOf(world, id)).toBe("novapay");
});

test("everyone who will see it can be looked up by name, and the button stays below what it agrees to", async ({ app, world }) => {
  for (const [id, name] of [["ana", "Ana-Maria Constantinescu"], ["lee", "Lee Wu"], ["max", "Maximilian von Hohenzollern"], ["mia", "Mia Park"]]) { addUser(world.cf, id, name); addMember(world.cf, "novapay", id, "reader"); }
  await app.goto(`${world.base}/app/context`);
  await app.getByText("Prefers Go for backend services.").click();
  await app.getByRole("button", { name: "Move", exact: true }).click();
  await expect(facts(app)).toContainText("Ana-Maria Constantinescu, Lee Wu and 3 others will see it.");
  await readable(app);
  await facts(app).getByRole("button", { name: "3 others: show their names" }).click();
  await expect(facts(app)).toContainText("Ana-Maria Constantinescu, Lee Wu, Maximilian von Hohenzollern, Mia Park and Rob Diaz will see it.");
  await readable(app);
});

test("no shared space yet: name one in the sheet, and the memory goes there", async ({ page, world }) => {
  addUser(world.cf, "nina", "Nina Berg"); setPassword(world.cf, "nina", PASSWORD);
  const r = await world.cf.callTool(agent("nina", ["~"]), "remember", { memories: [{ kind: "fact", text: "The spare key is with the neighbour." }] });
  const id = (r.structuredContent as { created: { id: string }[] }).created[0].id;
  await signIn(page, world.base, "nina");
  await page.goto(`${world.base}/app/context`);
  // On the memory itself nothing speaks of spaces: there is only one. Selecting is the way to share what is there.
  await page.getByText("The spare key is with the neighbour.").click();
  await expect(page.getByRole("button", { name: "Move", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("button", { name: "Select several" }).click();
  await page.getByLabel("Select: The spare key is with the neighbour.").check();
  const bar = page.getByRole("region", { name: "Selected memories" });
  await expect(bar.getByRole("button", { name: "End it" })).toBeVisible();
  await bar.getByRole("button", { name: "More" }).click();
  await bar.getByRole("button", { name: "Move to a shared space" }).click();
  await expect(page.getByRole("radio", { name: "New shared space" })).toBeChecked();
  await page.getByRole("dialog").getByLabel("Name", { exact: true }).fill("Our Family");
  await page.getByRole("button", { name: "Create Our Family" }).click();
  // Made, chosen, and nothing moved yet: that takes its own click, after reading what it means.
  await expect(page.getByRole("radio", { name: "Our Family" })).toBeChecked();
  await expect(facts(page)).toContainText("Nobody else is in it yet.");
  expect(spaceOf(world, id)).not.toBe("our-family");
  await page.getByRole("button", { name: "Move this memory to Our Family" }).click();
  await expect(message(page)).toContainText("1 memory is now in Our Family.");
  expect(spaceOf(world, id)).toBe("our-family");
});

test("what a search hides stays ticked, and the bar and the sheet say so", async ({ app, world }) => {
  await app.goto(`${world.base}/app/context`);
  await app.getByRole("button", { name: "More" }).click();
  await app.getByRole("button", { name: "Select several" }).click();
  await app.getByLabel("Select: Vegetarian; doesn't eat fish either.").check();
  await app.getByRole("searchbox").or(app.getByLabel("Search")).first().fill("Go for backend");
  const bar = app.getByRole("region", { name: "Selected memories" });
  await expect(bar.getByText("1 not shown here")).toBeVisible();
  await app.getByLabel("Select: Prefers Go for backend services.").check();
  await expect(bar.getByText("2 selected")).toBeVisible();
  await bar.getByRole("button", { name: "Move" }).click();
  const sheet = app.getByRole("dialog", { name: "Move 2 memories" });
  await sheet.getByText("Read everything that moves").click();
  await expect(sheet.getByText("Vegetarian; doesn't eat fish either.")).toBeVisible();
});

test("Undo without a connection keeps the way back: Try again finishes it", async ({ app, context, world, errors }) => {
  const { ids } = world;
  await app.goto(`${world.base}/app/context`);
  await app.getByText("Prefers Go for backend services.").click();
  await app.getByRole("button", { name: "Move", exact: true }).click();
  await app.getByRole("button", { name: "Move this memory to novapay" }).click();
  await expect(message(app)).toContainText("1 memory is now in novapay.");
  await context.setOffline(true);
  await message(app).getByRole("button", { name: "Undo" }).click();
  await expect(message(app)).toContainText("We couldn't reach Context Federation, so it is probably still in novapay.");
  await expect(app.getByRole("alert")).toBeFocused();
  await context.setOffline(false);
  await message(app).getByRole("button", { name: "Try again" }).click();
  await expect(message(app)).toContainText("Taken back.");
  expect(spaceOf(world, ids.go)).not.toBe("novapay");
  expect(errors.filter((e) => !OFFLINE.test(e) && !/access control/.test(e))).toEqual([]);
  errors.length = 0;
});

test("while it moves, the sheet can't be closed as if that cancelled it", async ({ app, world }) => {
  let go = () => undefined as void;
  const wait = new Promise<void>((r) => { go = r; });
  await app.route("**/api/v1/bulk", async (r) => { await wait; await r.continue(); });
  await app.goto(`${world.base}/app/context`);
  await app.getByText("Prefers Go for backend services.").click();
  await app.getByRole("button", { name: "Move", exact: true }).click();
  await app.getByRole("button", { name: "Move this memory to novapay" }).click();
  await expect(app.getByRole("button", { name: "Moving…" })).toBeVisible();
  await app.keyboard.press("Escape");
  await app.getByRole("button", { name: "Close" }).click();
  await expect(app.getByRole("dialog", { name: "Move this memory" })).toBeVisible();
  go();
  await expect(message(app)).toContainText("1 memory is now in novapay.");
});

test("someone joins while the sheet is open: it says so and asks again", async ({ app, world }) => {
  const { ids } = world;
  await app.goto(`${world.base}/app/context`);
  await app.getByText("Prefers Go for backend services.").click();
  await app.getByRole("button", { name: "Move", exact: true }).click();
  await expect(app.getByText("Rob Diaz will see it.")).toBeVisible();
  addUser(world.cf, "mia", "Mia Park"); addMember(world.cf, "novapay", "mia", "reader");
  await app.getByRole("button", { name: "Move this memory to novapay" }).click();
  await expect(app.getByRole("dialog").getByText("Mia Park joined novapay since you looked, so nothing was moved. Move now?")).toBeVisible();
  await expect(facts(app)).toContainText("Mia Park and Rob Diaz will see it.");
  expect(spaceOf(world, ids.go)).not.toBe("novapay");
  await app.getByRole("button", { name: "Move this memory to novapay" }).click();
  await expect(message(app)).toContainText("1 memory is now in novapay.");
  expect(spaceOf(world, ids.go)).toBe("novapay");
});

test("taking a colleague's memory for yourself says whose it is and who loses it", async ({ app, world }) => {
  const r = await world.cf.callTool({ ...agent("rob", ["~", "novapay"]), client: "web" }, "remember", { memories: [{ kind: "fact", text: "The invoice tool logs out after ten minutes.", space: "novapay" }] });
  const id = (r.structuredContent as { created: { id: string }[] }).created[0].id;
  await app.goto(`${world.base}/app/context`);
  await expect(app.getByRole("button", { name: /The invoice tool logs out/ })).toContainText("Rob Diaz");
  await app.getByText("The invoice tool logs out after ten minutes.").click();
  await app.getByRole("button", { name: "Move", exact: true }).click();
  await expect(app.getByText("Now in novapay, where 1 other sees it.")).toBeVisible();
  await app.getByRole("radio", { name: "Personal" }).check();
  await expect(facts(app)).toContainText("Only you will see it.");
  await expect(facts(app)).toContainText("Rob Diaz, who wrote it, will stop seeing it.");
  await app.getByRole("button", { name: "Move this memory to your own space" }).click();
  await expect(message(app)).toContainText("Moved. Only you can see it now.");
  expect(spaceOf(world, id)).not.toBe("novapay");
});

test("an AI tool rewrites it while the sheet is open: the sheet shows the new words before asking again", async ({ app, world }) => {
  const { ids } = world;
  await app.goto(`${world.base}/app/context`);
  await app.getByText("Prefers Go for backend services.").click();
  await app.getByRole("button", { name: "Move", exact: true }).click();
  await expect(facts(app)).toBeVisible();
  world.cf.store.put("memory", { ...world.cf.store.get(ids.go) as never as object, detail: "Because the last team hated Java." } as never);
  await app.getByRole("button", { name: "Move this memory to novapay" }).click();
  await expect(app.getByText("What you are moving changed since you looked, so nothing was moved.")).toBeVisible();
  await expect(app.getByText("Because the last team hated Java.")).toBeInViewport({ ratio: 1 });
  expect(spaceOf(world, ids.go)).not.toBe("novapay");
});

test("saving something far down the page: the message is in view, above the bottom bar", async ({ app, world }) => {
  await app.goto(`${world.base}/app/context`);
  const item = app.getByText("Kitchen: cabinets ordered, installation planned for February.");
  await item.scrollIntoViewIfNeeded();
  await item.click();
  await app.getByLabel("What your AI tools should know").fill("Kitchen: done.");
  await app.getByRole("button", { name: "Save changes" }).click();
  await expect(message(app)).toHaveText(/^Saved\./);
  await expect(message(app)).toBeInViewport({ ratio: 1 });
  const bottom = app.getByRole("navigation").filter({ visible: true }).last();
  const box = (await message(app).boundingBox())!, bar = (await bottom.boundingBox())!;
  if (bar.y > 400) expect(box.y + box.height).toBeLessThanOrEqual(bar.y);       // the phone's bottom bar
  // The keyboard is at Undo; closing the message brings it to what was saved.
  await expect(message(app).locator(":focus")).toHaveCount(1);
  await message(app).getByRole("button", { name: "Close message" }).click();
  await expect(app.getByRole("button", { name: /Kitchen: done/ })).toBeFocused();
  await app.getByRole("link", { name: /^AI tools/ }).filter({ visible: true }).first().click();
  await expect(message(app)).toHaveText("");
});

test("a new page starts at its top with its heading focused", async ({ app, world }) => {
  await app.goto(`${world.base}/app/context`);
  await app.getByText("Lives in Grünerløkka, Oslo.").scrollIntoViewIfNeeded();
  await app.evaluate(() => window.scrollTo(0, 600));
  await app.getByRole("link", { name: /^AI tools/ }).filter({ visible: true }).first().click();
  await expect(app.getByRole("heading", { level: 1, name: "AI tools" })).toBeFocused();
  expect(await app.evaluate(() => window.scrollY)).toBe(0);
});

test("no connection: plain words, and Try again brings the page back", async ({ app, context, errors }) => {
  await context.setOffline(true);
  await app.getByRole("link", { name: "Context", exact: true }).filter({ visible: true }).first().click();
  await expect(app.getByText("We couldn't reach Context Federation. Check your connection and try again.")).toBeVisible();
  await context.setOffline(false);
  await app.getByRole("button", { name: "Try again" }).first().click();
  await expect(app.getByText("We couldn't reach Context Federation. Check your connection and try again.")).toHaveCount(0);
  await expect(app.getByText("Lives in Grünerløkka, Oslo.").first()).toBeVisible();
  await expect(app.getByRole("heading", { level: 1, name: "Context" })).toBeFocused();      // the button is gone
  // The browser notes the lost connection itself; nothing else may have gone wrong.
  expect(errors.filter((e) => !OFFLINE.test(e))).toEqual([]);
  errors.length = 0;
});
