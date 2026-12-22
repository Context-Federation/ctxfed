// A space's page: who is in it, what needs you, where things stand and what it knows, and everything an owner does with a
// space (invite, change what someone can do, cancel, describe, leave, delete) done from there.
import { addMember, addUser, createSharedSpace, inviteToSpace, setPassword } from "../dist/hosted/accounts.js";
import { AxeBuilder } from "@axe-core/playwright";
import { copying, expect, PASSWORD, signIn, test, type World } from "./fixtures";

const agent = (user: string, granted: string[]) => ({ user, granted, default_write_space: granted[0], elicitation: false, trusted_for_rules: false, client: "https://claude.ai/x" });
const id = (world: World, slug: string) => world.cf.store.spaces().find((s) => s.slug === slug)!.id;
/** A space that is no longer new, so its page has no first steps. */
const settle = (world: World, slug = "novapay") => { const s = world.cf.store.spaces().find((x) => x.slug === slug)!; world.cf.store.putSpace({ ...s, created_at: "2026-01-01T00:00:00.000Z" }); };
const menu = async (app: import("@playwright/test").Page, name: string, item: string) => { await app.getByRole("button", { name, exact: true }).click(); const main = app.getByRole("main"); await main.getByRole("button", { name: item, exact: true }).or(main.getByRole("link", { name: item, exact: true })).click(); };

test("opens from Spaces and says who is in it, where things stand and what it knows", async ({ app, world }) => {
  settle(world);
  createSharedSpace(world.cf, { path: "novapay/engineering", owner: "sarah", name: "Engineering" });
  await world.cf.callTool(agent("sarah", ["novapay"]), "remember", { space: "novapay", entities: [{ handle: "c", type: "project", label: "Checkout" }],
    memories: [{ kind: "status", text: "Checkout is in beta with five merchants.", about: ["c"] }] });
  const m = world.cf.store.memories(world.cf.store.spaces().map((s) => s.id)).find((x) => x.text.startsWith("Checkout"))!;
  const old = new Date(Date.now() - 60 * 86_400_000).toISOString();
  world.cf.store.put("memory", { ...m, created_at: old, updated_at: old });
  await app.goto(`${world.base}/app/spaces`);
  await expect(app.getByRole("link", { name: /^Engineering/ })).toContainText("You, Rob Diaz");
  await app.getByRole("link", { name: /^novapay/ }).click();
  await expect(app).toHaveURL(/\/app\/spaces\/novapay$/);
  await expect(app.getByRole("heading", { level: 1 })).toHaveText("novapay");
  await expect(app.getByRole("button", { name: /^People: You, Rob Diaz/ })).toBeInViewport();
  const standing = app.getByRole("region", { name: "Where things stand" });
  await expect(standing.getByText("Deploys go out Tuesdays and Thursdays only.")).toBeVisible();
  await expect(standing.getByRole("listitem").filter({ hasText: "Checkout is in beta" })).toContainText("Needs an update");
  await expect(app.getByRole("region", { name: "What it knows" }).getByRole("link", { name: /^Checkout/ })).toContainText("Project, 1 memory");
  await expect(app.getByRole("link", { name: /^Documents \(1\)/ })).toBeVisible();
  await expect(app.locator("[data-first-steps]")).toBeHidden();
  // What isn't there isn't mentioned.
  await expect(app.getByRole("main")).not.toContainText(/Skills|nothing|None/i);
  // An old status leads to the place to write a new one.
  await standing.getByRole("link", { name: "See Checkout" }).click();
  await expect(app).toHaveURL(new RegExp(`/app/context\\?about=${m.about[0]}`));
});

test("shows what AI tools read about the space without leaving the page", async ({ app, world }) => {
  await app.goto(`${world.base}/app/spaces/novapay`);
  await app.getByText("What AI tools read about novapay").click();
  await expect(app.locator("#brief").getByText("Deploys go out Tuesdays and Thursdays only.")).toBeVisible();
});

test("the owner invites someone, copies the invitation, and cancels it, all on the space's page", async ({ app, world }) => {
  const copied = await copying(app);
  await app.goto(`${world.base}/app/spaces/novapay`);
  await app.getByRole("button", { name: "Invite", exact: true }).click();
  const sheet = app.getByRole("dialog", { name: "People in novapay" }), email = sheet.getByLabel("Invite someone by email");
  await expect(email).toBeFocused();
  await email.fill("ana@"); await email.press("Enter");
  await expect(sheet.getByText('Check "ana@": an email address looks like name@example.com.')).toBeVisible();
  await email.fill("Ana Vega <ana@example.com>");
  await sheet.getByLabel("What they can do").selectOption({ label: "Can read" });
  await sheet.getByRole("button", { name: "Invite", exact: true }).click();
  const row = sheet.locator('[data-invited="ana@example.com"]');
  await expect(row).toContainText("ana@example.com is invited. We don't send emails: copy the invitation and send it to them.");
  await expect(row.getByRole("button", { name: "Copy invitation for ana@example.com" })).toBeFocused();
  expect(world.cf.store.db.prepare("SELECT email, role FROM space_invites").all()).toEqual([{ email: "ana@example.com", role: "reader" }]);
  await sheet.getByRole("button", { name: "Copy invitation for ana@example.com" }).click();
  expect(await copied()).toBe(`I've shared novapay with you on Context Federation. Sign in at ${world.base} with ana@example.com and press Join.`);
  await sheet.getByRole("button", { name: "Cancel the invitation for ana@example.com" }).click();
  await expect(sheet.getByText("The invitation for ana@example.com is cancelled.")).toBeInViewport();
  await expect(sheet.getByText("ana@example.com", { exact: true })).toHaveCount(0);
  expect(world.cf.store.db.prepare("SELECT email FROM space_invites").all()).toEqual([]);
  // What someone can do changes in the same place.
  await sheet.getByLabel("What Rob Diaz can do").selectOption({ label: "Can read" });
  expect(world.cf.store.members().find((m) => m.user === "rob" && m.space === id(world, "novapay"))!.role).toBe("editor");   // choosing isn't saving
  await sheet.getByRole("button", { name: "Save what Rob Diaz can do" }).click();
  await expect(sheet.locator("[data-person=rob]")).toContainText("Rob Diaz can read novapay now.");
  await expect(sheet.getByLabel("What Rob Diaz can do")).toHaveValue("reader");
  expect(world.cf.store.members().find((m) => m.user === "rob" && m.space === id(world, "novapay"))!.role).toBe("reader");
  await app.keyboard.press("Escape");
  await expect(app.getByRole("button", { name: "Invite", exact: true })).toBeVisible();
});

test("an owner who gives up their own place is asked first; nobody changes places in the list", async ({ app, world }) => {
  addUser(world.cf, "mia", "Mia Park"); addMember(world.cf, "novapay", "mia", "owner");
  await app.goto(`${world.base}/app/spaces/novapay#people`);
  const sheet = app.getByRole("dialog", { name: "People in novapay" }), order = () => sheet.locator("[data-person]").evaluateAll((xs) => xs.map((x) => x.getAttribute("data-person")));
  await expect(sheet.locator("[data-person=mia]")).toBeVisible();
  expect(await order()).toEqual(["sarah", "mia", "rob"]);
  await sheet.getByLabel("What Rob Diaz can do").selectOption({ label: "Owner" });
  await sheet.getByRole("button", { name: "Save what Rob Diaz can do" }).click();
  await app.getByRole("alertdialog").getByRole("button", { name: "Make Rob Diaz an owner" }).click();
  await expect(sheet.locator("[data-person=rob]")).toContainText("Rob Diaz is an owner of novapay now.");
  expect(await order()).toEqual(["sarah", "mia", "rob"]);
  const mine = sheet.getByLabel("What Sarah Chen can do", { exact: true }), role = () => world.cf.store.members().find((m) => m.user === "sarah" && m.space === id(world, "novapay"))!.role;
  await mine.selectOption({ label: "Can read" }); await sheet.getByRole("button", { name: "Save what Sarah Chen can do" }).click();
  const ask = app.getByRole("alertdialog", { name: "Stop being an owner of novapay?" });
  await ask.getByRole("button", { name: "Cancel" }).click();
  await expect(ask).toHaveCount(0); await expect(mine).toHaveValue("owner"); await expect(mine).toBeFocused();
  expect(role()).toBe("owner");
  await mine.selectOption({ label: "Can read" }); await sheet.getByRole("button", { name: "Save what Sarah Chen can do" }).click();
  await ask.getByRole("button", { name: "Stop being an owner" }).click();
  await expect(sheet.locator("[data-person=sarah]")).toContainText("You can read novapay now.");
  await expect(sheet.locator("[data-person=sarah]")).toBeFocused();
  await expect(sheet.getByRole("combobox")).toHaveCount(0);
  expect(role()).toBe("reader");
});

test("the list says what somebody can really do when the space around it gives them more", async ({ app, world }) => {
  createSharedSpace(world.cf, { path: "novapay/family", owner: "sarah", name: "Family" }); addMember(world.cf, "novapay/family", "rob", "reader");
  await app.goto(`${world.base}/app/spaces/novapay/family#people`);
  const rob = app.getByRole("dialog", { name: "People in Family" }).locator("[data-person=rob]");
  await expect(rob).toContainText("Can add and edit, through novapay");
  await rob.getByRole("combobox").selectOption({ label: "Owner" }); await rob.getByRole("button", { name: /^Save/ }).click();
  await app.getByRole("alertdialog").getByRole("button", { name: "Make Rob Diaz an owner" }).click();
  await expect(rob).toContainText("Rob Diaz is an owner of Family now.");
  await expect(rob).not.toContainText("through novapay");
});

test("an old status can be read in light and dark, and inner spaces that are only for some say so", async ({ app, world }) => {
  createSharedSpace(world.cf, { path: "novapay/board", owner: "sarah", name: "Board", restricted: true });
  await world.cf.callTool(agent("sarah", ["novapay"]), "remember", { space: "novapay", entities: [{ handle: "c", type: "project", label: "Checkout" }],
    memories: [{ kind: "status", text: "Checkout is in beta.", about: ["c"] }, { kind: "handoff", text: "Ask the bank about refunds.", about: ["c"] }] });
  const m = world.cf.store.memories([id(world, "novapay")]).find((x) => x.text.startsWith("Checkout is"))!, old = new Date(Date.now() - 60 * 86_400_000).toISOString();
  world.cf.store.put("memory", { ...m, created_at: old, updated_at: old });
  await app.goto(`${world.base}/app/spaces/novapay`);
  const standing = app.getByRole("region", { name: "Where things stand" }).getByRole("listitem");
  await expect(standing.filter({ hasText: "Ask the bank about refunds." })).toContainText("Next step");
  await app.getByText("Spaces inside (1)").click();
  await expect(app.getByRole("link", { name: "Board (only some members)" })).toBeVisible();
  for (const colorScheme of ["light", "dark"] as const) {
    await app.emulateMedia({ colorScheme });
    await expect(app.getByText("Needs an update").first()).toBeVisible();
    expect((await new AxeBuilder({ page: app }).withTags(["wcag2a", "wcag2aa"]).analyze()).violations.map((v) => `${colorScheme} ${v.id}: ${v.nodes[0].html}`)).toEqual([]);
  }
});

test("the owner describes the space from the More menu, with the keyboard", async ({ app, world }) => {
  await app.goto(`${world.base}/app/spaces/novapay`);
  const more = app.getByRole("button", { name: "More", exact: true });
  await more.press("Enter"); await app.keyboard.press("Escape");
  await expect(more).toBeFocused();
  await more.press("Enter"); await app.keyboard.press("Tab"); await app.keyboard.press("Enter");
  const field = app.getByLabel("What this space is for"), name = app.getByLabel("Name", { exact: true });
  await expect(name).toBeFocused();
  await name.fill("NovaPay Group");
  await expect(app.getByText("People will see NovaPay Group (novapay).")).toBeVisible();
  await field.fill("Payments: the team, its projects and runbooks"); await field.press("Enter");
  await expect(app.getByText("Payments: the team, its projects and runbooks")).toBeVisible();
  await expect(more).toBeFocused();
  expect(world.cf.store.spaces().find((s) => s.slug === "novapay")!.description).toBe("Payments: the team, its projects and runbooks");
  await expect(app.getByRole("heading", { level: 1 })).toHaveText("NovaPay Group (novapay)");
  await expect(app).toHaveTitle(/^NovaPay Group \(novapay\)/);
});

test("one banner says what waits for the owner, and what waits leaves with a decision", async ({ app, world }) => {
  await world.cf.callTool(agent("rob", ["novapay"]), "remember", { space: "novapay", entities: [{ handle: "d", type: "system", label: "Deploy pipeline" }], memories: [{ kind: "rule", text: "Never deploy on Fridays.", about: ["d"] }] });
  await app.goto(`${world.base}/app/spaces`);
  await expect(app.getByRole("link", { name: /^novapay/ })).toContainText("1 needs you");
  await app.getByRole("link", { name: /^novapay/ }).click();
  await expect(app.getByText("1 rule needs you")).toBeVisible();
  await app.locator("#review").getByRole("link", { name: "Look" }).click();
  await expect(app.getByText("Never deploy on Fridays.")).toBeVisible();
});

test("a new member sees the space and the offer for their AI tools, and none of the owner's work", async ({ page, world }) => {
  addUser(world.cf, "nina", "Nina Berg"); setPassword(world.cf, "nina", PASSWORD);
  addMember(world.cf, "novapay", "nina", "reader"); inviteToSpace(world.cf, "novapay", "secret.hire@example.com", "editor", "sarah");
  await world.cf.callTool(agent("rob", ["novapay"]), "remember", { space: "novapay", entities: [{ handle: "d", type: "system", label: "Deploy pipeline" }], memories: [{ kind: "rule", text: "Never deploy on Fridays.", about: ["d"] }] });
  await signIn(page, world.base, "nina");
  await page.goto(`${world.base}/app/spaces/novapay`);
  await expect(page.getByRole("button", { name: /^People: You, Rob Diaz, Sarah Chen/ })).toContainText("You can read");
  await expect(page.getByRole("region", { name: "Where things stand" })).toBeVisible();
  const main = page.getByRole("main");
  await expect(main).not.toContainText(/Move in|Invite people|needs you|invited|secret\.hire/);
  await expect(page.getByRole("button", { name: "Invite", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Add", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "More", exact: true }).click();
  await expect(main.getByRole("listitem").filter({ hasText: /^(Edit|Add a|New space|Delete)/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: /^People: / }).click();
  const sheet = page.getByRole("dialog", { name: "People in novapay" });
  await expect(sheet.locator("[data-person=sarah]")).toContainText("Owner");
  await expect(sheet.getByRole("combobox")).toHaveCount(0);
  await expect(sheet).not.toContainText("@");
  await page.keyboard.press("Escape");
  // Leaving is theirs to do.
  await menu(page, "More", "Leave…");
  await page.getByRole("alertdialog", { name: "Leave novapay?" }).getByRole("button", { name: "Leave" }).click();
  await expect(page).toHaveURL(/\/app\/spaces$/);
  await expect(page.getByText("You left novapay.")).toBeVisible();
  expect(world.cf.store.members().some((m) => m.user === "nina" && m.space === id(world, "novapay"))).toBe(false);
});

test("deleting a space says who loses it and needs its name typed", async ({ app, world }) => {
  await app.goto(`${world.base}/app/spaces/novapay`);
  await menu(app, "More", "Delete…");
  const box = app.getByRole("alertdialog", { name: "Delete novapay?" });
  await expect(box).toContainText("Rob Diaz loses it right away.");
  await box.getByRole("button", { name: "Delete" }).click();
  expect(world.cf.store.spaces().some((s) => s.slug === "novapay")).toBe(true);
  await box.getByRole("button", { name: "Cancel" }).click();
  await expect(app.getByRole("button", { name: "More", exact: true })).toBeFocused();
  await menu(app, "More", "Delete…");
  await box.getByLabel(/Type novapay/).fill("novapay");
  await box.getByRole("button", { name: "Delete" }).click();
  await expect(app.getByText(/^Deleted novapay/)).toBeVisible();
  expect(world.cf.store.spaces().some((s) => s.slug === "novapay")).toBe(false);
});

test("the owner of the space around it manages an inner one, and sees that it comes from there", async ({ page, world }) => {
  addUser(world.cf, "mia", "Mia Park"); setPassword(world.cf, "mia", PASSWORD);
  addMember(world.cf, "novapay", "mia", "owner"); createSharedSpace(world.cf, { path: "novapay/sales", owner: "sarah" });
  await signIn(page, world.base, "mia");
  await page.goto(`${world.base}/app/spaces/novapay/sales`);
  await expect(page.getByText("You manage this through novapay")).toBeVisible();
  await page.getByRole("button", { name: "More", exact: true }).click();
  await expect(page.getByRole("button", { name: "Leave…" })).toHaveCount(0);
});

test("adding a memory from the space's page saves it there", async ({ app, world }) => {
  await app.goto(`${world.base}/app/spaces/novapay`);
  await menu(app, "Add", "A memory");
  const sheet = app.getByRole("dialog");
  await sheet.getByRole("textbox").first().fill("The office closes at six.");
  await expect(sheet).toContainText("Everyone in novapay and their AI tools can see this.");
  await sheet.getByRole("button", { name: "Add", exact: true }).click();
  await expect(app).toHaveURL(/\/app\/spaces\/novapay$/);                                  // back where they started
  await expect(app.getByRole("status").filter({ hasText: "Added to novapay." })).toBeVisible();
  expect(world.cf.store.memories([id(world, "novapay")]).some((m) => m.text === "The office closes at six." && m.kind === "fact")).toBe(true);
});

test("words begun for yourself never wait in a shared space's panel", async ({ app, world }) => {
  await app.goto(`${world.base}/app/context?add=1`);
  await app.getByRole("dialog").getByRole("textbox").first().fill("I am looking for another job.");
  await app.getByRole("button", { name: "Keep as draft" }).click();
  await app.goto(`${world.base}/app/spaces/novapay`);
  await menu(app, "Add", "A memory");
  const text = app.getByRole("dialog").getByRole("textbox").first();
  await expect(app.getByRole("dialog", { name: "Add to novapay" })).toBeVisible();
  await expect(text).toHaveValue("");
  await text.fill("The office closes at six."); await app.waitForTimeout(400);               // longer than the search field waits
  await text.fill("The office closes at seven.");
  await app.getByRole("button", { name: "Keep as draft" }).click();
  await expect(app).toHaveURL(/\/app\/spaces\/novapay$/);
  await app.goto(`${world.base}/app/context?add=1`);
  await expect(app.getByRole("dialog").getByRole("textbox").first()).toHaveValue("I am looking for another job.");
  await app.goto(`${world.base}/app/spaces/novapay`); await menu(app, "Add", "A memory");
  await expect(text).toHaveValue("The office closes at seven.");
});

test("a source that stopped working is an error line on the page", async ({ app, world }) => {
  await app.route("**/spaces/novapay/overview*", async (route) => {
    const r = await route.fetch(), body = await r.json();
    body.knowledge = { ...body.knowledge, documents: 0, sources: { enabled: true, items: [{ id: "src_1", name: "Handbook", space: "novapay", state: "error", running: false, current: false, last_ok_at: null,
      last_run: { finished_at: "2026-11-01T00:00:00.000Z", outcome: "failed", errors: [{ code: "auth", message: "GitHub no longer accepts the token." }] } }] } };
    await route.fulfill({ response: r, json: body });
  });
  await app.goto(`${world.base}/app/spaces/novapay#knowledge`);
  await expect(app.getByText("Handbook: GitHub no longer accepts the token.")).toBeInViewport();
  await expect(app.getByRole("link", { name: /^Documents/ })).toHaveCount(0);
});

test("a plan without documents says so in the Add menu, and nowhere else", async ({ app, world }) => {
  const { CFError } = await import("../dist/types.js");
  world.cf.hooks.beforeKnowledge = (op: { action: string }) => { if (op.action === "read") throw new CFError("unsupported", "Documents are part of the Team plan.", { upgrade_to: "team" }); };
  await app.goto(`${world.base}/app/spaces/novapay`);
  await expect(app.getByRole("heading", { name: "Where things stand" })).toBeVisible();
  await expect(app.getByRole("main")).not.toContainText("Team plan");
  await app.getByRole("button", { name: "Add", exact: true }).click();
  await expect(app.getByRole("listitem").filter({ hasText: "Documents" })).toContainText("Team plan");
  await expect(app.getByRole("alert")).toHaveCount(0);
});

test("map and history of the space are in the More menu; Home still leads here", async ({ app, world }) => {
  await app.goto(`${world.base}/app/spaces/novapay`);
  await menu(app, "More", "Map");
  await expect(app).toHaveURL(/\/app\/map\?space=novapay/);
  await app.goto(`${world.base}/app/spaces/novapay`);
  await menu(app, "More", "History");
  await expect(app).toHaveURL(/\/app\/timeline\?space=novapay/);
  await app.goto(`${world.base}/app/`);
  await app.getByLabel("About:").selectOption("novapay");
  await app.getByRole("link", { name: "Open this space" }).click();
  await expect(app.getByRole("heading", { level: 1 })).toHaveText("novapay");
});

test("a space you can't see shows a not-found page with a way back; your own space is Context", async ({ app, world }) => {
  await app.goto(`${world.base}/app/spaces/nowhere`);
  await expect(app.getByRole("heading", { level: 1 })).toHaveText("Space not found");
  await app.getByRole("link", { name: "Go to Spaces" }).click();
  await expect(app.getByRole("heading", { level: 1 })).toHaveText("Spaces");
  await app.goto(`${world.base}/app/spaces/~`);
  await expect(app).toHaveURL(/\/app\/context\?space=~$|\/app\/context\?space=%7E$/);
});

test("links from other pages land on the part they mean", async ({ app, world }) => {
  for (const [hash, name] of [["members", "People in novapay"], ["people", "People in novapay"]] as const) {
    await app.goto("about:blank"); await app.goto(`${world.base}/app/spaces/novapay#${hash}`);
    await expect(app.getByRole("dialog", { name })).toBeVisible();
  }
  await app.goto("about:blank"); await app.goto(`${world.base}/app/spaces/novapay#gaps`);
  await expect(app.getByRole("heading", { name: "Where things stand" })).toBeInViewport();
  await app.goto("about:blank"); await app.goto(`${world.base}/app/spaces/novapay#knowledge`);
  await expect(app.getByRole("link", { name: /^Documents \(1\)/ })).toBeInViewport();
});
