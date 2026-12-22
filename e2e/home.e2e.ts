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
    await expect(page.getByRole("heading", { name: "Check that Claude reads it" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Copy question" })).toBeVisible();
    await expect(page.getByText("Waiting for Claude to read your context…")).toBeVisible();
    await accessible(page);
    world.cf.store.db.prepare("UPDATE oauth_connections SET last_read_at = ? WHERE id = ?").run(new Date().toISOString(), id);
    await expect(page.getByText("It works. Claude read your context just now.")).toBeVisible({ timeout: 10_000 });
    await page.getByRole("button", { name: "Done" }).click();
    await expect(page.getByText("Claude read your context just now. Nothing needs you.")).toBeVisible();
    // One more thing to try, once. It stays away when told so.
    await page.getByRole("button", { name: "Don't show this again" }).click();
    await expect(page.getByText("use it in a second AI tool")).toHaveCount(0);
    await page.reload();
    await expect(page.getByText(/Nothing needs you\./)).toBeVisible();
    await expect(page.getByText("use it in a second AI tool")).toHaveCount(0);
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
    await expect(page.getByRole("heading", { name: "Check that Claude reads it" })).toHaveCount(0);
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
    await field.fill("Allergic to peanuts."); await field.press("Enter");
    const sheet = page.getByRole("dialog", { name: "Add a memory" });
    await expect(sheet.getByLabel("What your AI tools should know")).toHaveValue("Allergic to peanuts.");
    expect(world.cf.store.memories(world.cf.store.spaces().map((s) => s.id)).some((m) => m.text.includes("peanuts"))).toBe(false);
    await sheet.getByRole("button", { name: "Add", exact: true }).click();
    await expect(main(page).getByRole("button", { name: "Allergic to peanuts." })).toBeVisible();
  });
});

test.describe("what needs an answer", () => {
  test("one at a time on Home: accept, take it back, edit, dismiss", async ({ app, world }) => {
    const second = ((await world.cf.callTool(agent("sarah", ["novapay", "~"]), "remember", { memories: [{ kind: "rule", text: "Two people review payments." }] })).structuredContent as { created: { id: string }[] }).created[0].id;
    await app.reload();
    await expect(menu(app).getByRole("link", { name: "Home 2 waiting for you" })).toBeVisible();
    await expect(app.getByRole("heading", { name: "Needs you, 1 of 2" })).toBeVisible();
    await expect(app.getByRole("button", { name: "Accept" })).toHaveCount(1);
    await expect(app.getByText(/accept all/i)).toHaveCount(0);
    // It says who asks, where, and who will follow it.
    await expect(card(app)).toContainText("Two people review payments.");
    await expect(card(app)).toContainText("Rule from claude.ai, in novapay");
    await expect(card(app)).toContainText("the AI tools of everyone in novapay follow it.");
    await accessible(app);

    await card(app).getByRole("button", { name: "Accept" }).click();
    await expect(said(app)).toContainText("Accepted. Your AI tools follow it from their next conversation.");
    expect(at(world, second)!.state).toBe("confirmed");
    await expect(card(app)).toContainText("Always answer in British English.");                      // the next one
    await said(app).getByRole("button", { name: "Undo" }).click();
    await expect(said(app)).toContainText("It waits for you again.");
    expect(at(world, second)!.state).toBe("proposed");
    await expect(card(app)).toContainText("Two people review payments.");

    await card(app).getByRole("button", { name: "Edit" }).click();
    await card(app).getByLabel("What your AI tools should know").fill("Two people review every payment.");
    await card(app).getByRole("button", { name: "Save and accept" }).click();
    await expect(said(app)).toContainText("Accepted.");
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
    await app.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect(app.getByRole("heading", { name: "Needs you, 1 of 2" })).toBeVisible();
    await expect(menu(app).getByRole("link", { name: "Home 2 waiting for you" })).toBeVisible();
    // Words being typed are never lost to it.
    await card(app).getByRole("button", { name: "Edit" }).click();
    await card(app).getByLabel("What your AI tools should know").fill("Never book flights before ten.");
    await world.cf.callTool(agent("sarah"), "remember", { memories: [{ kind: "rule", text: "Always book a window seat." }] });
    await app.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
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
    await expect(card(app)).toContainText("An AI tool wants to move 2 memories to novapay.");
    await expect(card(app)).toContainText("Rob Diaz will see them.");
    await accessible(app);
    addUser(world.cf, "mia", "Mia Park"); addMember(world.cf, "novapay", "mia", "reader");
    await card(app).getByRole("button", { name: "Move 2" }).click();
    await expect(said(app)).toContainText("changed since you looked");
    await expect(card(app)).toContainText("Mia Park and Rob Diaz will see them.");
    expect(at(world, world.ids.veg)!.space).toBe(at(world, world.ids.ana_job)!.space);
    await card(app).getByRole("button", { name: "Keep them here" }).click();
    await expect(said(app)).toContainText("They stay where they are.");
    await expect(app.getByText(/Nothing needs you|No AI tool has read/)).toBeVisible();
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
    await expect(page.getByText("Claude can use choir now.")).toBeVisible();
    expect(world.hosted.provider.listConnections("ivy")[0].granted).toContain("choir");
  });

  test("Not now puts it away here, and it can still be answered from Settings", async ({ page, world, errors }) => {
    void errors; invited(world);
    await signIn(page, world.base, "ivy");
    await page.getByRole("button", { name: "Not now" }).click();
    await expect(page.getByRole("heading", { name: "Start with one of these" })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("heading", { name: "Start with one of these" })).toBeVisible();
    await expect(page.getByText(/invites you/)).toHaveCount(0);
    expect(world.cf.store.members().some((m) => m.user === "ivy" && m.role === "editor")).toBe(false);
    await menu(page).getByRole("link", { name: "Settings" }).click();
    await main(page).getByRole("link", { name: /^Invitation to choir/ }).click();
    await expect(page.getByRole("button", { name: "Join choir" })).toBeVisible();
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
