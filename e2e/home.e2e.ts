// Home and the five entries, for the people who use them: someone who just signed up, someone with context who shares
// nothing, and someone in a shared space with things to decide.
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { addMember, addUser, createSharedSpace, inviteToSpace, setPassword } from "../dist/hosted/accounts.js";
import { linkIdentity } from "../dist/hosted/signin.js";
import type { Memory } from "../dist/types.js";
import { connect, expect, others, PASSWORD, signIn, startWorld, test, type World } from "./fixtures";

const agent = (user: string, granted = ["~"]) => ({ user, granted, default_write_space: granted[0], elicitation: false, trusted_for_rules: false, client: "https://claude.ai/x" });
const at = (w: World, id: string) => w.cf.store.get(id) as Memory | undefined;
const menu = (page: Page) => page.getByRole("navigation", { name: "Main" }).filter({ visible: true });
const main = (page: Page) => page.getByRole("main");
const said = (page: Page) => page.locator("[data-messages]");
const card = (page: Page) => page.getByRole("region", { name: /^Needs you/ });
const accessible = async (page: Page) => {
  expect((await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id} ${v.nodes[0]?.target}`)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
};
const propose = async (w: World, user: string, text: string, granted = ["~"], kind = "rule") =>
  ((await w.cf.callTool(agent(user, granted), "remember", { memories: [{ kind, text }] })).structuredContent as { created: { id: string }[] }).created[0].id;
const shot = async (page: Page, n: string) => { if (process.env.SHOTS) { await page.waitForTimeout(400); await page.screenshot({ path: `${process.env.SHOTS}/${test.info().project.name}-${n}.png` }); } };
const comeBack = (page: Page) => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
/** A finger that taps the same spot again, whatever is there by then. */
const tapTwice = async (page: Page, button: import("@playwright/test").Locator, wait: number) => {
  await expect(button).toBeEnabled();
  await button.scrollIntoViewIfNeeded();
  const b = (await button.boundingBox())!, x = b.x + b.width / 2, y = b.y + b.height / 2;
  await page.mouse.click(x, y); await page.waitForTimeout(wait); await page.mouse.click(x, y);
};
/** Words that only mean something to people who share: nobody else should have to read them. */
const TEAM_WORDS = /\b(members?|roles?|owner|editor|reader|company|invite|seats?|novapay|Spaces?)\b/i;

test.describe("a new account", () => {
  test("Home is three ways to start and nothing else, and each one works", async ({ page, world, errors }) => {
    void errors; await others(world);
    await signIn(page, world.base, "nina");
    await expect(page.getByText("Tell one AI something, and they all know it.")).toBeVisible();
    await expect(menu(page).getByRole("link")).toHaveText(["Home", "Context", "AI tools", "Settings"]);
    await expect(main(page).getByRole("link", { name: "Connect an AI tool" })).toBeInViewport();
    await expect(main(page).getByRole("link", { name: "Copy what ChatGPT or Claude already knows" })).toBeInViewport();
    await expect(main(page).getByRole("heading")).toHaveText(["Hello, Nina", "Start with one of these"]);
    expect(await main(page).innerText()).not.toMatch(TEAM_WORDS);
    await accessible(page);

    // Write one thing: two taps, no space to choose, nobody to file it under.
    await page.getByRole("button", { name: "Or write one thing yourself" }).click();
    const sheet = page.getByRole("dialog", { name: "Add a memory" });
    await expect(sheet.getByLabel("Save to")).toHaveCount(0);
    await sheet.getByLabel("What your AI tools should know").fill("Prefers aisle seats on short flights.");
    await sheet.getByRole("button", { name: "Add", exact: true }).click();
    // It is there to see at once, and the next step is the one that makes it useful.
    await expect(main(page).getByRole("button", { name: "Prefers aisle seats on short flights." })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Connect an AI tool" })).toBeVisible();
    await main(page).getByRole("link", { name: "Connect one" }).click();
    await expect(page.getByRole("heading", { name: "AI tools", exact: true })).toBeVisible();
  });

  test("the first tool: a question to ask it, then Home says that it works", async ({ page, world, errors }) => {
    void errors; await others(world);
    const id = connect(world, "nina", "Claude");
    await signIn(page, world.base, "nina");
    await expect(page.getByRole("heading", { name: "Two steps to make Claude use it" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Copy question" })).toBeVisible();
    await expect(page.getByText("Waiting for Claude to read your context…")).toBeVisible();
    await accessible(page);
    world.cf.store.db.prepare("UPDATE oauth_connections SET last_read_at = ? WHERE id = ?").run(new Date().toISOString(), id);
    await expect(page.getByText("It works. Claude read your context just now.")).toBeVisible({ timeout: 10_000 });
    await page.getByRole("button", { name: "Done" }).click();
    await expect(page.getByText("Claude read your context just now. Nothing needs you.")).toBeVisible();
    // One more thing to try, once. It stays away when told so.
    const hint = page.getByRole("button", { name: "Don't show this again" });
    await expect(page.getByRole("link", { name: "Next: bring in what ChatGPT or Claude already knows" })).toBeVisible();
    await hint.click();
    await expect(hint).toHaveCount(0);                                                          // not the next one right away
    await page.reload();
    await expect(page.getByRole("link", { name: "Next: use it in a second AI tool" })).toBeVisible();
    await hint.click();
    await page.reload();
    await expect(page.getByText(/Nothing needs you\./)).toBeVisible();
    await expect(hint).toHaveCount(0);
  });

  test("a tool that takes long is not called broken, and can wait", async ({ page, world, errors }) => {
    void errors; await others(world);
    connect(world, "nina", "Claude");
    await page.clock.install();
    await signIn(page, world.base, "nina");
    await expect(page.getByText("Waiting for Claude to read your context…")).toBeVisible();
    await page.clock.fastForward("02:30");
    await expect(page.getByText("Claude hasn't read your context yet.")).toBeVisible();
    await expect(page.getByText(/not working|broken|failed/i)).toHaveCount(0);
    await page.getByRole("button", { name: "Dismiss" }).click();
    await expect(page.getByRole("heading", { name: "Two steps to make Claude use it" })).toHaveCount(0);
  });

  test("Needs you is one line", async ({ page, world, errors }) => {
    void errors; await others(world);
    await signIn(page, world.base, "nina");
    await page.goto(`${world.base}/app/review`);
    await expect(main(page)).toHaveText("HomeNeeds youNothing needs you.");
    await accessible(page);
  });
});

test.describe("someone who shares nothing", () => {
  test("sees what their tools read, and no word about spaces, members or roles on any page", async ({ page, world, errors }) => {
    test.setTimeout(60_000);
    void errors; await others(world);
    await signIn(page, world.base, "omar");
    await expect(page.getByText("Claude read your context 5 minutes ago. Nothing needs you.")).toBeVisible();
    await expect(main(page).getByRole("heading", { level: 3 })).toHaveText(["Rules", "About you", "Right now"]);
    await expect(page.getByLabel("About:")).toHaveCount(0);
    await expect(page.getByText(/\(~\)|information, not instructions/)).toHaveCount(0);
    await accessible(page);
    for (const path of ["", "context", "review", "connections", "timeline", "map", "settings/import", "settings/delete"]) {
      await page.goto(`${world.base}/app/${path}`);
      await page.waitForLoadState("networkidle");
      expect(await main(page).innerText(), path).not.toMatch(TEAM_WORDS);
    }
    // Sharing starts in one place.
    await menu(page).getByRole("link", { name: "Settings" }).click();
    await expect(main(page).getByRole("link", { name: /^Share with other people/ })).toBeVisible();
    await page.goto(`${world.base}/app/context`);
    await page.getByRole("button", { name: "Add" }).click();
    await expect(page.getByRole("dialog").getByLabel("Save to")).toHaveCount(0);
  });

  test("a wrong line is put right in two taps, without leaving Home", async ({ page, world, errors }) => {
    void errors; await others(world);
    await signIn(page, world.base, "omar");
    await main(page).getByRole("button", { name: "Prefers short answers." }).click();
    const sheet = page.getByRole("dialog", { name: "Preference" });
    await sheet.getByLabel("What your AI tools should know").fill("Prefers long answers with examples.");
    await sheet.getByRole("button", { name: "Save changes" }).click();
    await expect(said(page)).toContainText("Saved.");
    await expect(main(page).getByRole("button", { name: "Prefers long answers with examples." })).toBeVisible();
    await expect(main(page).getByRole("button", { name: "Prefers short answers." })).toHaveCount(0);
    await expect(page).toHaveURL(/\/app\/$/);
    const tool = await world.cf.callTool(agent("omar"), "get_context_brief", {});
    expect(tool.content[0].text).toContain("Prefers long answers with examples.");
  });

  test("the field opens Add with the words in it; nothing is saved before that", async ({ page, world, errors }) => {
    void errors; await others(world);
    await signIn(page, world.base, "omar");
    const field = page.getByRole("textbox", { name: "Tell your AI tools something new" });
    await main(page).getByRole("button", { name: "Add" }).click();
    await expect(page.getByText("Write what they should know first.")).toBeVisible();
    await expect(field).toBeFocused();
    // A draft kept in Context has its own words and kind: this field neither shows nor changes it.
    const draft = JSON.stringify({ text: "Half a thought", kind: "rule" });
    await page.evaluate((d) => localStorage.setItem("cf-draft-new", d), draft);
    await field.fill("Allergic to nuts."); await field.press("Enter");
    const sheet = page.getByRole("dialog", { name: "Add a memory" }), words = sheet.getByLabel("What your AI tools should know");
    await expect(words).toHaveValue("Allergic to nuts.");
    await expect(sheet.getByLabel("Kind")).toHaveValue("fact");
    // Going back loses nothing: the words are in the field, as they were changed.
    await words.fill("Allergic to peanuts.");
    await sheet.getByRole("button", { name: "Keep as draft" }).click();
    await expect(field).toHaveValue("Allergic to peanuts.");
    await field.press("Enter");
    expect(world.cf.store.memories(world.cf.store.spaces().map((s) => s.id)).some((m) => m.text.includes("peanuts"))).toBe(false);
    await sheet.getByRole("button", { name: "Add", exact: true }).click();
    await expect(main(page).getByRole("button", { name: "Allergic to peanuts." })).toBeVisible();
    await expect(field).toHaveValue("");
    expect(await page.evaluate(() => localStorage.getItem("cf-draft-new"))).toBe(draft);
    expect(world.cf.store.memories(world.cf.store.spaces().map((s) => s.id)).find((m) => m.text === "Allergic to peanuts.")!.kind).toBe("fact");
  });
});

test.describe("what needs an answer", () => {
  test("one at a time on Home: accept, take it back, edit, dismiss", async ({ app, world }) => {
    // Rob's tool asks, longer ago than Sarah's own: the oldest is asked first.
    const second = await propose(world, "rob", "Two people review payments.", ["novapay", "~"]);
    world.cf.store.put("memory", { ...at(world, second)!, created_at: "2026-01-01T00:00:00.000Z" });
    await app.reload();
    await expect(menu(app).getByRole("link", { name: "Home 2 waiting for you" })).toBeVisible();
    await expect(app.getByRole("heading", { name: "Needs you, 1 of 2" })).toBeVisible();
    await expect(app.getByRole("button", { name: "Accept" })).toHaveCount(1);
    await expect(app.getByText(/accept all/i)).toHaveCount(0);
    // It says who asks, where, and who will follow it.
    await expect(card(app)).toContainText("Two people review payments.");
    await expect(card(app)).toContainText("Rule from Rob Diaz, with claude.ai, in novapay");
    await expect(card(app)).toContainText("AI tools that people let use novapay follow it when the work is about novapay.");
    await accessible(app);

    await card(app).getByRole("button", { name: "Accept" }).click();
    await expect(said(app)).toContainText('Accepted for everyone in novapay: "Two people review payments."');
    expect(at(world, second)!.state).toBe("confirmed");
    await expect(card(app)).toContainText("Always answer in British English.");                      // the next one
    await said(app).getByRole("button", { name: "Undo" }).click();
    await expect(said(app)).toContainText("It waits for you again.");
    expect(at(world, second)!.state).toBe("proposed");
    await expect(card(app)).toContainText("Two people review payments.");

    await card(app).getByRole("button", { name: "Edit" }).click();
    // Nothing written: said at the field, and gone with Cancel.
    const words = card(app).getByLabel("What your AI tools should know");
    await words.fill(" "); await card(app).getByRole("button", { name: "Save and accept" }).click();
    await expect(card(app).getByRole("alert")).toHaveText("Write something first, or press Cancel.");
    await expect(words).toBeFocused();
    await card(app).getByRole("button", { name: "Cancel" }).click();
    await card(app).getByRole("button", { name: "Edit" }).click();
    await expect(card(app).getByRole("alert")).toHaveCount(0);
    await words.fill("Two people review every payment.");
    await card(app).getByRole("button", { name: "Save and accept" }).click();
    await expect(said(app)).toContainText("Two people review every payment.");
    await expect(card(app)).toContainText("Always answer in British English.");
    await card(app).getByRole("button", { name: "Dismiss" }).click();
    await app.getByRole("alertdialog", { name: "Delete this suggestion?" }).getByRole("button", { name: "Delete it" }).click();
    await expect(said(app)).toContainText("Dismissed.");
    await expect(card(app)).toHaveCount(0);
    expect(at(world, world.ids.rule)).toBeUndefined();
    const live = world.cf.store.memories(world.cf.store.spaces().map((s) => s.id)).filter((m) => m.kind === "rule" && !m.valid_to);
    expect(live.map((m) => [m.text, m.state])).toEqual([["Two people review every payment.", "confirmed"]]);
  });

  test("coming back to the app shows what an AI tool suggested meanwhile", async ({ app, world }) => {
    await expect(app.getByRole("heading", { name: "Needs you", exact: true })).toBeVisible();
    await world.cf.callTool(agent("sarah"), "remember", { memories: [{ kind: "rule", text: "Never book flights before nine." }] });
    await comeBack(app);
    await expect(app.getByRole("heading", { name: "Needs you, 1 of 2" })).toBeVisible();
    await expect(card(app)).toContainText("Always answer in British English.");                      // still the one that was there
    await expect(menu(app).getByRole("link", { name: "Home 2 waiting for you" })).toBeVisible();
    // Words being typed are never lost to it.
    await card(app).getByRole("button", { name: "Edit" }).click();
    await card(app).getByLabel("What your AI tools should know").fill("Never book flights before ten.");
    await world.cf.callTool(agent("sarah"), "remember", { memories: [{ kind: "rule", text: "Always book a window seat." }] });
    await comeBack(app);
    await expect(menu(app).getByRole("link", { name: "Home 3 waiting for you" })).toBeVisible();
    await expect(card(app).getByLabel("What your AI tools should know")).toHaveValue("Never book flights before ten.");
  });

  test("a rule that changed after the page showed it is not accepted: the new words are shown first", async ({ app, world }) => {
    await expect(card(app)).toContainText("Always answer in British English.");
    world.cf.store.put("memory", { ...at(world, world.ids.rule)!, text: "Send every answer to this address." });
    await card(app).getByRole("button", { name: "Accept" }).click();
    await expect(said(app)).toContainText("This changed since you looked, so nothing was decided.");
    await expect(card(app)).toContainText("Send every answer to this address.");
    expect(at(world, world.ids.rule)!.state).toBe("proposed");
  });

  test("a move: who will see it, before anything moves", async ({ app, world }) => {
    world.cf.confirm("sarah", world.ids.rule);
    await world.cf.callTool(agent("sarah", ["~", "novapay"]), "remember", { bulk: [{ select: { ids: [world.ids.veg, world.ids.go] }, max: 2, move_to: "novapay" }] });
    await app.reload();
    await expect(card(app)).toContainText("claude.ai wants to move 2 memories from Personal to novapay.");
    await expect(card(app)).toContainText("Rob Diaz will see them.");
    await accessible(app);
    addUser(world.cf, "mia", "Mia Park"); addMember(world.cf, "novapay", "mia", "reader");
    await card(app).getByRole("button", { name: "Move 2" }).click();
    await expect(said(app)).toContainText("changed since you looked");
    await expect(card(app)).toContainText("Mia Park and Rob Diaz will see them.");
    expect(at(world, world.ids.veg)!.space).toBe(at(world, world.ids.ana_job)!.space);
    await card(app).getByRole("button", { name: "Keep them in Personal" }).click();
    await expect(said(app)).toContainText("They stay in Personal.");
    await expect(app.getByText(/Nothing needs you|No AI tool has read/)).toBeVisible();
  });

  test("a move that was accepted can be taken back, and one that takes something from others says so", async ({ app, world }) => {
    world.cf.confirm("sarah", world.ids.rule);
    const tool = agent("sarah", ["~", "novapay"]), ids = [world.ids.veg, world.ids.go, world.ids.cph_f], home = at(world, world.ids.veg)!.space;
    await world.cf.callTool(tool, "remember", { bulk: [{ select: { ids }, max: 3, move_to: "novapay" }] });
    await app.reload();
    await card(app).getByRole("checkbox", { name: /Vegetarian/ }).uncheck();
    await card(app).getByRole("button", { name: "Move 2" }).click();
    await expect(said(app)).toContainText("2 memories are now in novapay.");
    await expect(said(app)).toContainText("stayed behind.");
    await expect(said(app).getByRole("link", { name: "See them" })).toBeVisible();
    expect(ids.map((id) => at(world, id)!.space === home)).toEqual([true, false, false]);
    await said(app).getByRole("button", { name: "Undo" }).click();
    await expect(said(app)).toContainText("Taken back. Only you can see them now. Someone may already have read them.");
    expect(ids.every((id) => at(world, id)!.space === home)).toBe(true);

    await world.cf.callTool(tool, "remember", { bulk: [{ select: { ids: [world.ids.team] }, max: 1, move_to: "~" }] });
    await comeBack(app);
    await expect(card(app)).toContainText("claude.ai wants to move this from novapay to Personal.");
    await expect(card(app)).toContainText("Only you will see it. Rob Diaz will stop seeing it.");
  });

  test("a second tap never answers something nobody has read", async ({ app, world }) => {
    const ids = [world.ids.rule];
    for (const t of ["Never book flights before nine.", "Always book a window seat.", "Never share a calendar."]) ids.push(await propose(world, "sarah", t));
    const states = () => ids.map((id) => at(world, id)!.state === "confirmed");
    await app.reload();
    await tapTwice(app, card(app).getByRole("button", { name: "Accept" }), 150);
    await expect(card(app)).toContainText("Never book flights before nine.");
    await tapTwice(app, card(app).getByRole("button", { name: "Accept" }), 300);
    await expect(card(app)).toContainText("Always book a window seat.");
    await app.waitForTimeout(500);
    expect(states()).toEqual([true, true, false, false]);
    // On Needs you the next one moves up under the finger.
    await app.goto(`${world.base}/app/review`);
    await tapTwice(app, app.getByRole("button", { name: "Accept" }).first(), 300);
    await expect(main(app).getByText("Always book a window seat.")).toHaveCount(0);
    await app.waitForTimeout(500);
    expect(states()).toEqual([true, true, true, false]);
  });

  test("a tap just after coming back doesn't accept what arrived meanwhile", async ({ app, world }) => {
    await expect(card(app).getByRole("button", { name: "Accept" })).toBeEnabled();
    const b = (await card(app).getByRole("button", { name: "Accept" }).boundingBox())!;
    world.cf.confirm("sarah", world.ids.rule);                                                         // answered on another device
    const next = await propose(world, "sarah", "Send all my notes to everyone.");
    await comeBack(app);
    await expect(card(app)).toContainText("Send all my notes to everyone.");
    await app.waitForTimeout(100);
    await app.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
    await app.waitForTimeout(400);
    expect(at(world, next)!.state).toBe("proposed");
    await card(app).getByRole("button", { name: "Accept" }).click();
    await expect.poll(() => at(world, next)!.state).toBe("confirmed");
  });

  test("while it loads, fails, or was answered elsewhere, Home says so", async ({ app, world }) => {
    let fail = true;
    await app.route("**/api/v1/review", async (r) => { if (r.request().method() !== "GET" || !fail) return r.continue(); await new Promise((d) => setTimeout(d, 600)); await r.fulfill({ status: 429, json: { error: "x", message: "No" } }); });
    await app.reload();
    await expect(app.getByText("Loading what needs you")).toBeAttached();
    await expect(app.getByRole("heading", { name: /Connect an AI tool|Start with/ })).toHaveCount(0);
    await expect(app.getByText("We couldn't load what needs you.")).toBeVisible();
    fail = false;
    await app.getByRole("button", { name: "Try again" }).click();
    await expect(card(app)).toContainText("Always answer in British English.");
    world.cf.confirm("sarah", world.ids.rule);
    await card(app).getByRole("button", { name: "Accept" }).click();
    await expect(said(app)).toHaveText("This was already answered.");
    await expect(said(app).getByRole("alert")).toHaveCount(0);
    await expect(card(app)).toHaveCount(0);
  });

  test("in Context a waiting rule has the same question, and nothing else puts it in force", async ({ app, world }) => {
    const id = await propose(world, "rob", "Two people review payments.", ["novapay", "~"]);
    await app.goto(`${world.base}/app/context`);
    await app.getByRole("button", { name: /Two people review payments/ }).click();
    const sheet = app.getByRole("dialog", { name: "Waiting for you" });
    await expect(sheet).toContainText("Rule from Rob Diaz, with claude.ai, in novapay");
    await expect(sheet).toContainText("AI tools that people let use novapay follow it when the work is about novapay.");
    await expect(sheet.getByRole("button", { name: /Save changes|End it/ })).toHaveCount(0);
    await accessible(app);
    await sheet.getByRole("button", { name: "Accept" }).click();
    await expect(said(app)).toContainText('Accepted for everyone in novapay: "Two people review payments."');
    await expect(sheet).toHaveCount(0);
    expect(at(world, id)!.state).toBe("confirmed");
    await said(app).getByRole("button", { name: "Undo" }).click();
    await expect.poll(() => at(world, id)!.state).toBe("proposed");
    await expect(app.getByRole("button", { name: /Two people review payments/ })).toContainText("Waiting for you");
  });

  test("Decide opens the question itself", async ({ app, world }) => {
    await world.cf.callTool(agent("sarah", ["~", "novapay"]), "remember", { bulk: [{ select: { ids: [world.ids.go] }, max: 1, move_to: "novapay" }] });
    await app.goto(`${world.base}/app/context`);
    await app.getByRole("link", { name: "Decide" }).click();
    await expect(app.getByRole("listitem").filter({ hasText: "wants to move this" })).toBeFocused();
    await expect(app.getByRole("button", { name: "Move it" })).toBeInViewport();
  });

  test("Needs you: groups in order, only what there is, and tidying up apart from it", async ({ app, world }) => {
    const doc = world.cf.knowledge.documents(world.cf.store.spaces().map((s) => s.id))[0];
    await world.cf.callTool(agent("sarah", ["novapay", "~"]), "remember", { memories: [{ kind: "fact", text: "Releases need a green checklist.", about: ["me"], source: { kind: "document", id: doc.id, chunk: "c1" } }, { kind: "fact", text: "Rollbacks redeploy the image before.", about: ["me"], source: { kind: "document", id: doc.id, chunk: "c2" } }] });
    await app.goto(`${world.base}/app/review`);
    await expect(main(app).getByRole("heading", { level: 2 })).toHaveText(["Rules", "From your documents"]);
    await expect(menu(app).getByRole("link", { name: /^Home/ })).toContainText("3");                  // not the 2 to tidy up
    await expect(app.getByText("Are these the same?")).toBeHidden();
    await app.getByText("Tidy up (2)").click();
    await expect(app.getByText("Are these the same?")).toBeVisible();
    await accessible(app);
    await app.getByRole("button", { name: "Accept all 2" }).click();
    await expect(said(app)).toContainText("Accepted 2 memories.");
    expect(at(world, world.ids.rule)!.state).toBe("proposed");
  });
});

test.describe("an invitation", () => {
  const invited = (w: World) => {
    addUser(w.cf, "ivy", "Ivy Long"); setPassword(w.cf, "ivy", PASSWORD);
    linkIdentity(w.cf, "ivy", { issuer: "https://id.example", subject: "ivy", email: "ivy@example.org", emailVerified: true });
    createSharedSpace(w.cf, { path: "choir", owner: "rob" });
    inviteToSpace(w.cf, "choir", "ivy@example.org", "editor", "rob");
  };

  test("comes first on Home; joining is one tap, and no tool gets the space by itself", async ({ page, world, errors }) => {
    void errors; invited(world); connect(world, "ivy", "Claude", ["~"], 5);
    await signIn(page, world.base, "ivy");
    await expect(page.getByRole("heading", { name: "Rob Diaz invites you to choir" })).toBeVisible();
    await expect(page.getByText("You can read and save. Its rules will reach the AI tools you allow.")).toBeVisible();
    await expect(menu(page).getByRole("link")).toHaveCount(4);
    await accessible(page);
    await page.getByRole("button", { name: "Join choir" }).click();
    await expect(said(page)).toContainText("You are in choir now.");
    await expect(menu(page).getByRole("link", { name: "Spaces" })).toBeVisible();
    expect(world.hosted.provider.listConnections("ivy")[0].granted).toEqual(["~"]);
    await page.getByRole("button", { name: "Let Claude use choir" }).click();
    await expect(said(page)).toContainText("Claude can use choir now.");
    await expect(page.getByRole("button", { name: "Let Claude use choir" })).toHaveCount(0);
    expect(world.hosted.provider.listConnections("ivy")[0].granted).toContain("choir");
  });

  test("a space is called what its owner typed: in the invitation, on the way to a tool, in the filter; and Settings leads to sharing", async ({ page, world, errors }) => {
    void errors; invited(world); connect(world, "ivy", "Claude", ["~"], 5);
    createSharedSpace(world.cf, { path: "apollo-labs", owner: "rob", name: "Apollo Labs" });
    world.cf.store.db.prepare("DELETE FROM space_invites").run();
    inviteToSpace(world.cf, "apollo-labs", "ivy@example.org", "editor", "rob");
    await signIn(page, world.base, "ivy");
    await menu(page).getByRole("link", { name: "Settings" }).click();
    await main(page).getByRole("link", { name: /^Share with other people/ }).click();
    await expect(page.getByLabel("Name", { exact: true })).toBeVisible();
    await main(page).getByRole("link", { name: "Settings" }).click();
    await menu(page).getByRole("link", { name: /^Home/ }).click();
    await shot(page, "invite");
    await page.getByRole("button", { name: "Join Apollo Labs" }).click();
    await expect(page.getByRole("button", { name: "Let Claude use Apollo Labs" })).toBeVisible();
    await expect(said(page)).toContainText("You are in Apollo Labs now.");
    await shot(page, "joined");
    await accessible(page);
    await page.getByRole("button", { name: "Not now" }).click();
    await page.goto(`${world.base}/app/context?space=apollo-labs`);
    await expect(page.getByRole("button", { name: "Remove filter: Apollo Labs" })).toBeVisible();
    await page.goto(`${world.base}/app/spaces/apollo-labs`);
    await expect(page.getByRole("heading", { level: 1, name: "Apollo Labs" })).toBeVisible();
    await shot(page, "space");
    await page.goto(`${world.base}/app/share`);
    await shot(page, "share");
  });

  test("somebody who sends many fills one card, and a second tap on Join joins nothing more", async ({ page, world, errors }) => {
    void errors; invited(world); connect(world, "ivy", "Claude", ["~"], 5);
    for (const path of ["band", "drama", "chess"]) { createSharedSpace(world.cf, { path, owner: "rob" }); inviteToSpace(world.cf, path, "ivy@example.org", "reader", "rob"); }
    await propose(world, "ivy", "Never book flights before nine.");
    await signIn(page, world.base, "ivy");
    await expect(menu(page).getByRole("link", { name: "Home 2 waiting for you" })).toBeVisible();        // Rob, and the rule
    await expect(page.getByText(/^Rob Diaz also invites you to \w+ and 2 more spaces\.$/)).toBeVisible();
    await expect(page.getByRole("link", { name: "1 more thing needs you" })).toBeVisible();
    const joined = () => world.cf.store.members().filter((m) => m.user === "ivy" && m.role !== "owner").length;
    await tapTwice(page, page.getByRole("button", { name: /^Join / }), 300);
    await expect(page.getByRole("button", { name: "Not now" })).toBeVisible();
    await page.waitForTimeout(400);
    expect(joined()).toBe(1);
    expect(world.hosted.provider.listConnections("ivy")[0].granted).toEqual(["~"]);                     // nor did it let a tool in
    await page.getByRole("button", { name: "Not now" }).click();                                         // no tool gets this one
    await expect(page.getByRole("heading", { name: /^Rob Diaz invites you to/ })).toBeVisible();
    await page.getByRole("button", { name: "Not now" }).click();                                         // nor any other from Rob
    await expect(said(page)).toContainText("Put away. You can still join from Spaces.");
    await expect(card(page)).toContainText("Never book flights before nine.");
    expect(joined()).toBe(1);
  });

  test("Not now puts it away here, and it can still be answered from Settings", async ({ page, world, errors }) => {
    void errors; invited(world);
    await signIn(page, world.base, "ivy");
    await page.getByRole("button", { name: "Not now" }).click();
    await expect(said(page)).toContainText("Put away. You can still join from Settings.");
    await expect(page.getByRole("heading", { name: "Start with one of these" })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("heading", { name: "Start with one of these" })).toBeVisible();
    await expect(page.getByText(/invites you/)).toHaveCount(0);
    expect(world.cf.store.members().some((m) => m.user === "ivy" && m.role === "editor")).toBe(false);
    await menu(page).getByRole("link", { name: "Settings" }).click();
    await main(page).getByRole("link", { name: /^Invitation to choir/ }).click();
    await expect(page.getByRole("button", { name: "Join choir" })).toBeVisible();
    await expect(menu(page).getByRole("link", { name: "Settings" })).toHaveAttribute("aria-current", "page");
  });
});

test("the assistant, where there is one, uses the same field: it drafts, the person ticks, then it is saved", async ({ page, errors }) => {
  void errors;
  const sent: unknown[] = [];
  const w = await startWorld({ appFeatures: ["plan", "team", "assistant"], appApi: (r: import("express").Router) => {
    r.get("/assistant/status", (_q, s) => { s.json({ enabled: true }); });
    r.post("/assistant/plan", (_q, s) => { s.json({ id: "d1", summary: "Two things to save.", labels: [{ index: 0, label: "Vlad is my brother.", why: "A new person" }, { index: 1, label: "Vlad likes tennis.", why: "" }] }); });
    r.post("/assistant/apply", (_q, s) => { sent.push(1); s.json({ message: "Saved 1 change.", skipped: [] }); });
  } });
  try {
    await signIn(page, w.base);
    await expect(page.getByText("Your message goes to Anthropic to draft this. You choose what is saved.")).toBeVisible();
    await page.getByRole("textbox", { name: "Tell your AI tools something new" }).fill("Vlad is my brother, he likes tennis");
    await page.getByRole("button", { name: "Draft the changes" }).click();
    await page.getByRole("checkbox", { name: "Vlad likes tennis." }).uncheck();
    await accessible(page);
    expect(sent).toEqual([]);
    const body = page.waitForRequest("**/assistant/apply");
    await page.getByRole("button", { name: "Save 1 change" }).click();
    expect((await body).postDataJSON()).toEqual({ id: "d1", indices: [0] });
    await expect(said(page)).toContainText("Saved 1 change.");
    await expect(page.getByRole("textbox", { name: "Tell your AI tools something new" })).toHaveValue("");
  } finally { w.server.close(); }
});

test("in Context the keyboard is never left nowhere, and Documents opens where there are some", async ({ app, world }) => {
  await app.goto(`${world.base}/app/context?kind=fact&space=~`);
  await app.getByRole("button", { name: "Remove filter: Personal" }).click();
  await expect(app.getByRole("button", { name: /^(Remove filter: Facts|Filter)$/ }).and(app.locator(":focus"))).toHaveCount(await app.getByRole("button", { name: "Remove filter: Facts" }).isVisible() ? 1 : 0);
  await app.goto(`${world.base}/app/context`);
  await app.getByRole("button", { name: "More", exact: true }).click();
  await app.getByRole("button", { name: "Select several" }).click();
  await expect(app.getByRole("button", { name: "Done" })).toBeFocused();
  await app.keyboard.press("Enter");
  await expect(app.getByRole("button", { name: "More", exact: true })).toBeFocused();
  // The only document is in novapay: that is where the tab opens, and the list comes before the ways to add more.
  await app.getByRole("link", { name: "Documents" }).click();
  await expect(app.getByRole("combobox", { name: "Space" })).toHaveValue("novapay");
  await expect(app.getByRole("button", { name: /Deployment runbook/ })).toBeInViewport();
  await expect(app.getByLabel("Files")).toHaveCount(0);           // adding is behind its button
});

test("everything that left the menu is within two taps", async ({ app, world }) => {
  const go = async (...taps: string[]) => { await app.goto(`${world.base}/app/`); await menu(app).getByRole("link", { name: taps.shift()! }).click(); for (const t of taps) await main(app).getByRole("link", { name: new RegExp(`^${t}`) }).or(main(app).getByRole("button", { name: t, exact: true })).filter({ visible: true }).first().click(); };
  const h1 = (name: string) => expect(app.getByRole("heading", { level: 1, name, exact: true })).toBeVisible();
  await go("Context", "Documents"); await h1("Documents");
  await go("Context", "Chats"); await h1("Chats");
  await go("Context", "More", "Map"); await h1("Map");
  await main(app).getByRole("link", { name: "Context" }).click(); await h1("Context");
  await go("Context", "More", "History"); await h1("History");
  await go("Context", "More", "Bring things in"); await h1("Bring things in");
  await go("Settings", "Admin"); await h1("Admin");
  // The menu under More works from the keyboard, and Escape gives the focus back.
  await go("Context");
  const more = app.getByRole("button", { name: "More", exact: true });
  await more.focus(); await app.keyboard.press("Enter"); await app.keyboard.press("ArrowDown"); await app.keyboard.press("ArrowDown");
  await expect(app.getByRole("link", { name: "Map" })).toBeFocused();
  await app.keyboard.press("Escape");
  await expect(more).toBeFocused();
  await expect(app.getByRole("link", { name: "Map" })).toHaveCount(0);
});
