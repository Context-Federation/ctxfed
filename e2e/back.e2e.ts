// Nothing is lost: ending and editing can be undone, what ended can be brought back, and an earlier version can count
// again, by one tap where nothing else happens and with it said first where something does.
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { sourcesFromEnv } from "../dist/knowledge/sources.js";
import { CFError } from "../dist/types.js";
import { fakeUpstreams } from "../test/fixtures/sources/fake.js";
import { expect, signIn, test, type World } from "./fixtures";

const GO = "Prefers Go for backend services.", RUST = "Prefers Rust for backend services.";
const visit = (page: Page, w: World, path: string) => page.goto(`${w.base}/app/${path}`);
/** What this person's AI tools are told. */
const told = async (w: World, user = "sarah", focus?: string) => ((await w.cf.callTool({ user, granted: ["~", "novapay"], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "https://claude.ai/x" },
  "get_context_brief", focus ? { focus } : {})) as unknown as { structuredContent: { markdown: string } }).structuredContent.markdown;
const message = (page: Page) => page.locator("[data-messages]");
const save = async (page: Page, words: string) => { await page.getByLabel("What your AI tools should know").fill(words); await page.getByRole("button", { name: "Save changes" }).click(); };
const rule = async (w: World, text: string) => { const r = await w.cf.callTool({ user: "sarah", granted: ["~", "novapay"], default_write_space: "~", elicitation: false, trusted_for_rules: true, client: "web" }, "remember", { memories: [{ kind: "rule", text, space: "novapay", about: ["Apollo"] }] });
  return (r as unknown as { structuredContent: { created: { id: string }[] } }).structuredContent.created[0].id; };

test("end a memory by mistake: Undo, and AI tools read it again", async ({ app, world }) => {
  await visit(app, world, "context");
  await app.getByText(GO).click();
  await app.getByRole("button", { name: "End it" }).click();
  await expect(message(app)).toContainText("Ended. Your AI tools stop using it.");
  expect(await told(world)).not.toContain(GO);
  await message(app).getByRole("button", { name: "Undo" }).dblclick();        // an impatient double tap does it once
  await expect(message(app)).toContainText("Undone.");
  await expect(app.getByRole("main").getByText(GO)).toBeVisible();
  expect(await told(world)).toContain(GO);
});

test("the message is gone: History opens it and brings it back; after a reload too", async ({ app, world }) => {
  await visit(app, world, "context");
  await app.getByText(GO).click();
  await app.getByRole("button", { name: "End it" }).click();
  await app.getByRole("button", { name: "Close message" }).click();
  await app.getByRole("button", { name: "More" }).click();
  await app.getByRole("link", { name: "History" }).click();
  await app.getByRole("button", { name: `Bring it back: ${GO}` }).click();
  await expect(message(app)).toContainText("It's back. Your AI tools use it again.");
  await expect(app.getByRole("button", { name: `Bring it back: ${GO}` })).toHaveCount(0);
  await expect(app.getByText("Brought back")).toBeVisible();
  expect(await told(world)).toContain(GO);
  // Its row opens the memory itself, to change it.
  await app.getByRole("button", { name: /^Brought back.*Prefers Go/ }).click();
  await expect(app.getByRole("dialog").getByLabel("What your AI tools should know")).toHaveValue(GO);
});

test("Undo after an edit, from Home too; every version stays", async ({ app, world }) => {
  await visit(app, world, "");
  await app.getByRole("main").getByText(GO).click();
  await save(app, RUST);
  await expect(message(app)).toContainText("Saved.");
  expect(await told(world)).toContain(RUST);
  await message(app).getByRole("button", { name: "Undo" }).click();
  await expect(message(app)).toContainText("Undone.");
  await expect(app.getByRole("main").getByText(GO)).toBeVisible();
  expect(await told(world)).not.toContain(RUST);
  await visit(app, world, "context");
  await app.getByText(GO).click();
  await app.getByRole("dialog").getByText("More", { exact: true }).click();
  const earlier = app.getByRole("dialog").getByRole("listitem");
  await expect(earlier).toHaveText([/Prefers Rust/]);                                  // each wording once, without the one that counts
  // And one of them counts again, with one tap.
  await earlier.first().getByRole("button", { name: "Use this version" }).click();
  await expect(message(app)).toContainText("Your AI tools use that version now.");
  await expect(app.getByRole("main").getByText(RUST)).toBeVisible();
  expect(await told(world)).toContain(RUST);
});

test("something newer took its place: it is named first, and a page that is out of date changes nothing", async ({ app, world }) => {
  const cf = world.cf, web = { user: "sarah", granted: ["~", "novapay"], default_write_space: "~", elicitation: false, trusted_for_rules: true, client: "web" };
  await cf.callTool(web, "forget", { ref: world.ids.status });
  await visit(app, world, "timeline");
  const bring = app.getByRole("button", { name: "Bring it back: Apollo launches in March." });
  await expect(bring).toBeVisible();
  // Meanwhile an AI tool saves how it stands now.
  await cf.callTool(web, "remember", { memories: [{ kind: "status", text: "Apollo launched.", about: [world.ids.apollo] }] });
  await bring.click();
  await expect(message(app)).toContainText("nothing was done");
  expect(await told(world, "sarah", "Apollo")).toContain("Apollo launched.");
  await bring.click();
  const sheet = app.getByRole("dialog");
  await expect(sheet.getByText("This takes the place of:Apollo launched.")).toBeVisible();
  await sheet.getByRole("button", { name: "Bring it back" }).click();
  await expect(message(app)).toContainText("It's back. \"Apollo launched.\" has ended.");
  const now = await told(world, "sarah", "Apollo");
  expect(now).toContain("Apollo launches in March.");
  expect(now).not.toContain("Apollo launched.");
});

test("a shared rule, brought back by an editor: a suggestion, said first, once, and the owner is told it ended before", async ({ page, world, errors }) => {
  void errors;
  const TWO = "Two people review every change.", id = await rule(world, TWO);
  await world.cf.callTool({ user: "sarah", granted: ["~", "novapay"], default_write_space: "~", elicitation: false, trusted_for_rules: true, client: "web" }, "forget", { ref: id });
  await signIn(page, world.base, "rob");
  await visit(page, world, "timeline?space=novapay");
  await expect(page.getByRole("button", { name: /^Ended.*Two people.*by Sarah Chen/ })).toBeVisible();
  await page.getByRole("button", { name: `Suggest it again: ${TWO}` }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByText("Sarah Chen has to accept this first. Until then no AI tool uses it.")).toBeVisible();
  await sheet.getByRole("button", { name: "Suggest it again" }).click();
  await expect(message(page)).toContainText("Suggested. It counts once Sarah Chen accepts it.");
  await expect(sheet).toHaveCount(0);
  expect(await told(world, "rob", "novapay")).not.toContain(TWO);
  // History says what it is, and there is nothing left to press twice.
  await expect(page.getByRole("button", { name: /^Suggested.*Two people.*Waiting for Sarah Chen/ })).toBeVisible();
  await expect(page.getByText("You suggested this again. Waiting for Sarah Chen.")).toBeVisible();
  await expect(page.getByRole("button", { name: /^(Suggest it again|Bring it back): Two/ })).toHaveCount(0);
  await page.getByRole("button", { name: `Open it: ${TWO}` }).click();
  await expect(sheet.getByRole("button", { name: "Take it back" })).toBeVisible();
  await page.context().clearCookies();
  await signIn(page, world.base);
  await visit(page, world, "review");
  const ask = page.getByRole("listitem").filter({ hasText: "Two people review" });
  await expect(ask.getByText(/^This rule ended on .* Rob Diaz wants it back\.$/)).toBeVisible();
  await ask.getByRole("button", { name: "Accept" }).click();
  await expect(message(page)).toContainText("Accepted for everyone in novapay");
  expect(await told(world, "rob", "novapay")).toContain(TWO);
});

test("an earlier version of a shared rule: an editor suggests it, and is told so before", async ({ page, world, errors }) => {
  void errors;
  const id = await rule(world, "Two people review every change."), web = { user: "sarah", granted: ["~", "novapay"], default_write_space: "~", elicitation: false, trusted_for_rules: true, client: "web" };
  await world.cf.callTool(web, "remember", { memories: [{ kind: "rule", text: "One person reviews every change.", space: "novapay", about: ["Apollo"], supersedes: id }] });
  await signIn(page, world.base, "rob");
  await visit(page, world, "context?space=novapay");
  await page.getByText("One person reviews every change.").click();
  await page.getByRole("dialog").getByText("More", { exact: true }).click();
  await expect(page.getByRole("dialog").getByText("Sarah Chen has to accept this first. Until then the rule stays as it is.")).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Suggest this version" }).click();
  await expect(message(page)).toContainText("Suggested. It counts once Sarah Chen accepts it.");
  expect(await told(world, "rob", "novapay")).toContain("One person reviews every change.");
  await page.context().clearCookies();
  await signIn(page, world.base);
  await visit(page, world, "review");
  await expect(page.getByText("Rob Diaz wants to go back to this earlier version.")).toBeVisible();
});

test("in the panel: a full plan and a page that is out of date are said there, above the button", async ({ app, world }) => {
  const web = { user: "sarah", granted: ["~", "novapay"], default_write_space: "~", elicitation: false, trusted_for_rules: true, client: "web" }, cf = world.cf;
  await cf.callTool(web, "remember", { memories: [{ kind: "status", text: "Apollo is in review.", about: [world.ids.apollo] }] });
  let full = true;
  (cf.hooks as { beforeTool?: unknown }).beforeTool = (_c: unknown, name: string) => { if (full && name === "remember") throw new CFError("limit_exceeded", "Your Free plan holds 200 memories."); };
  await visit(app, world, "timeline");
  // The one it replaced opens from its successor's earlier versions, or by its address.
  await visit(app, world, `timeline?show=${world.ids.status}`);
  const sheet = app.getByRole("dialog"), use = sheet.getByRole("button", { name: "Use this version" });
  await use.click();
  await expect(sheet.getByRole("alert")).toContainText("Your Free plan holds 200 memories.");
  await expect(message(app)).toBeEmpty();
  full = false;
  await cf.callTool(web, "remember", { memories: [{ kind: "status", text: "Apollo launched.", about: [world.ids.apollo] }] });
  await use.click();
  await expect(sheet.getByRole("alert")).toHaveText("This changed since you opened it, so nothing was done. This is how it is now:");
  await expect(sheet.getByText("Apollo launched.")).toBeVisible();
  expect(await told(world, "sarah", "Apollo")).toContain("Apollo launched.");
  await use.click();
  await expect(sheet).toHaveCount(0);
  await expect(message(app)).toContainText("Your AI tools use that version now.");
  await expect(app).toHaveURL(/\/timeline$/);
  expect(await told(world, "sarah", "Apollo")).toContain("Apollo launches in March.");
});

test("Back closes the panel, and stays on the page", async ({ app, world }) => {
  await visit(app, world, "timeline");
  const sheet = app.getByRole("dialog"), page = app.getByRole("main").getByRole("heading", { level: 1 });
  for (const row of [/^Ended.*Northwind/, /^Added.*Prefers Go/]) {
    await app.getByRole("button", { name: row }).click(); await expect(sheet).toBeVisible();
    await app.goBack(); await expect(sheet).toHaveCount(0); await expect(page).toHaveText("History");
  }
  await app.getByRole("button", { name: /^Ended.*Northwind/ }).click();
  await sheet.getByRole("button", { name: "Close" }).click(); await expect(sheet).toHaveCount(0);
  await expect(app).toHaveURL(/\/timeline$/);
  await visit(app, world, "knowledge?space=novapay");
  await app.getByRole("button", { name: "Add documents" }).click(); await expect(sheet).toBeVisible();
  await app.goBack(); await expect(sheet).toHaveCount(0); await expect(page).toHaveText("Documents");
});

test("several files: what arrived and what didn't is said in the panel, and only what can work is tried again", async ({ app, world, errors }) => {
  await visit(app, world, "knowledge?space=novapay&add=1");
  const sheet = app.getByRole("dialog"), field = sheet.getByLabel("Files"), md = (name: string, text = `# ${name}\n\nWords.`) => ({ name, mimeType: "text/markdown", buffer: Buffer.from(text) });
  await sheet.getByRole("button", { name: "Add files" }).click();
  await expect(sheet.getByRole("alert")).toHaveText("Choose one or more files first.");
  let down = true;
  await app.route("**/knowledge/documents?**", (r) => (down && r.request().url().includes("two.md") ? r.abort() : r.continue()));
  await field.setInputFiles([md("one.md"), md("two.md"), { name: "bad.pdf", mimeType: "application/pdf", buffer: Buffer.from("no pdf") }]);
  await expect(sheet.getByRole("alert")).toHaveCount(0);
  await sheet.getByRole("button", { name: "Add files" }).click();
  await expect(sheet.getByRole("alert")).toContainText(/Added: one\.md\.Not added:two\.md: We couldn't reach.*bad\.pdf: /);
  down = false; errors.length = 0;                                             // the browser's own word for the lost connection
  await sheet.getByRole("button", { name: "Try again" }).click();
  await expect(sheet).toHaveCount(0);
  await expect(message(app)).toContainText("Added: two.md.");
  // Closed while it is still on its way: said on the page, until it is there.
  let go = () => {}; const wait = new Promise<void>((ok) => { go = ok; });
  await app.route("**/knowledge/documents?**", async (r) => { await wait; await r.continue(); });
  await app.getByRole("button", { name: "Add documents" }).click();
  await field.setInputFiles([md("three.md"), md("four.md")]);
  await sheet.getByRole("button", { name: "Add files" }).click();
  await sheet.getByRole("button", { name: "Close" }).click();
  await expect(message(app)).toContainText("Still adding 2 documents.");
  go();
  await expect(message(app)).toContainText("Added: three.md, four.md.");
});

test("a source that needs a token has a place for it; a paused one says so", async ({ page, world, errors }) => {
  void errors;
  sourcesFromEnv(world.cf, { fetch: fakeUpstreams().fetch }, { CF_SOURCES_KEY: Buffer.alloc(32, 7).toString("base64") });
  const s = await world.cf.sources!.add("sarah", { space: "novapay", kind: "github", config: { repo: "novapay/expense-api" } });
  await world.cf.sources!.idle();
  await signIn(page, world.base);
  const main = page.getByRole("main"), sources = () => visit(page, world, "knowledge/sources?space=novapay");
  await sources();
  await expect(main.getByText("GitHub, branch main", { exact: true })).toBeVisible();
  await main.getByRole("button", { name: "Connect a source" }).click();
  await main.getByRole("button", { name: "Cancel" }).click();
  await expect(main.getByRole("button", { name: "Connect a source" })).toBeFocused();
  await world.cf.sources!.update("sarah", s.id, { state: "paused" });
  await visit(page, world, "knowledge?space=novapay");
  await expect(main.getByText("Paused. Documents from GitHub are not being updated.")).toBeVisible();
  // It went private: GitHub says it isn't there.
  const src = world.cf.knowledge.source(s.id)!;
  world.cf.knowledge.putSource({ ...src, state: "error", last_run: { ...src.last_run!, outcome: "failed", errors: [{ code: "not_found", message: "GitHub can't find the repository novapay/expense-api. If the repository is private, add a read-only token." }] } });
  await sources();
  await main.getByRole("button", { name: "Add a token" }).click();
  await expect(main.getByLabel("Token for novapay/expense-api")).toBeFocused();
  await page.context().clearCookies();
  await signIn(page, world.base, "rob");
  for (const at of ["knowledge/sources?space=novapay", "knowledge?space=novapay"]) {
    await visit(page, world, at);
    await expect(main.getByText(/add a read-only token\. An owner of novapay \(Sarah Chen\) can add one\./)).toBeVisible();
  }
  await expect(main.getByRole("button", { name: "Add a token" })).toHaveCount(0);
});

test("somebody who can only read opens it, and has no button", async ({ page, world, errors }) => {
  void errors;
  world.cf.store.setMember(world.cf.store.spaces().find((s) => s.slug === "novapay")!.id, "rob", "reader");
  await world.cf.callTool({ user: "sarah", granted: ["~", "novapay"], default_write_space: "~", elicitation: false, trusted_for_rules: true, client: "web" }, "forget", { ref: world.ids.team });
  await signIn(page, world.base, "rob");
  await visit(page, world, "timeline?space=novapay");
  await expect(page.getByRole("button", { name: /Bring it back/ })).toHaveCount(0);
  await page.getByRole("button", { name: /^Ended.*Deploys go out Tuesdays/ }).click();
  await expect(page.getByRole("dialog").getByText("You can read this, not change it: it is in novapay.")).toBeVisible();
});

test("words only you could read ask before they are shared", async ({ app, world }) => {
  await visit(app, world, "context");
  await app.getByText(GO).click();
  await save(app, "The team writes Rust.");
  await expect(message(app)).toContainText("Saved.");
  const now = world.cf.store.memories(world.cf.store.spaces().map((s) => s.id)).find((m) => m.text === "The team writes Rust.")!;
  world.cf.store.put("memory", { ...now, space: world.cf.store.spaces().find((s) => s.slug === "novapay")!.id });
  await app.reload();
  await app.getByText("The team writes Rust.").click();
  await app.getByRole("dialog").getByText("More", { exact: true }).click();
  await app.getByRole("button", { name: "Use this version" }).click();
  const ask = app.getByRole("alertdialog");
  await expect(ask).toContainText("Rob Diaz in novapay will see these words. They can't now.");
  await ask.getByRole("button", { name: "Cancel" }).click();
  expect(await told(world, "rob")).not.toContain(GO);
});

test("deleting for good says it is final, and offers no way back", async ({ app, world }) => {
  await visit(app, world, "context");
  await app.getByText(GO).click();
  await app.getByRole("dialog").getByText("More", { exact: true }).click();
  await app.getByRole("button", { name: "Delete for good" }).click();
  await expect(app.getByRole("alertdialog")).toContainText("This can't be undone.");
  await app.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
  await expect(message(app)).toContainText("Deleted.");
  await expect(message(app).getByRole("button", { name: "Undo" })).toHaveCount(0);
  await visit(app, world, "timeline");
  await expect(app.getByRole("heading", { name: "History" })).toBeVisible();
  await expect(app.getByText(GO)).toHaveCount(0);
});

test("a move an AI tool asked for, into a full plan: the reason in plain words, and it keeps waiting", async ({ app, world }) => {
  const why = "Your Free plan holds 200 memories. Upgrade to keep more.";
  await world.cf.callTool({ user: "sarah", granted: ["~", "novapay"], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "https://claude.ai/x" }, "remember", { bulk: [{ select: { ids: [world.ids.go] }, move_to: "novapay" }] });
  let full = true;
  (world.cf.hooks as { beforeTool?: unknown }).beforeTool = (_c: unknown, name: string) => { if (full && name === "remember") throw new CFError("limit_exceeded", why); };
  await visit(app, world, "review");
  const ask = app.getByRole("listitem").filter({ hasText: GO });
  await ask.getByRole("button", { name: /^Move/ }).click();
  await expect(app.getByRole("alert")).toContainText(why);
  await expect(ask).toBeVisible();
  full = false;
  await ask.getByRole("button", { name: /^Move/ }).click();
  await expect(ask).toHaveCount(0);
});

test("the new panels and pages pass the accessibility check, light and dark, and fit the screen", async ({ app, world }) => {
  const check = async (what: string, part = "[role=dialog]") => {                     // what is behind a panel is dimmed
    for (const colorScheme of ["light", "dark"] as const) {
      await app.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      // WebKit takes a moment to change every colour, sometimes more than a second: what stays wrong is wrong.
      await expect(async () => {
        const found = (await new AxeBuilder({ page: app }).include(part).disableRules(["region"]).analyze()).violations.filter((v) => v.impact === "serious" || v.impact === "critical");
        expect(found.map((v) => `${what}: ${v.id} ${v.nodes[0].html}`)).toEqual([]);
      }).toPass({ intervals: [300], timeout: 5000 });
    }
    expect(await app.evaluate(() => document.documentElement.scrollWidth - innerWidth), what).toBeLessThanOrEqual(0);
  };
  sourcesFromEnv(world.cf, { fetch: fakeUpstreams().fetch }, { CF_SOURCES_KEY: Buffer.alloc(32, 7).toString("base64") });
  await world.cf.sources!.add("sarah", { space: "novapay", kind: "github", config: { repo: "novapay/expense-api" } });
  await world.cf.sources!.idle();
  await visit(app, world, "timeline");
  await app.getByRole("button", { name: /^Ended.*Northwind/ }).click();
  await expect(app.getByRole("dialog").getByRole("button", { name: "Bring it back" })).toBeVisible();
  await check("a memory that ended");
  await visit(app, world, "knowledge?space=novapay&add=1");
  await app.getByText("More about files").click();
  await check("Add documents");
  await visit(app, world, "knowledge/sources?space=novapay");
  await app.getByRole("button", { name: "Connect a source" }).click();
  await app.getByText("More choices").click();
  await check("Sources", "main");
});
