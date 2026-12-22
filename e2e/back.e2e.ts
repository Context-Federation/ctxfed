// Nothing is lost: ending and editing can be undone, what ended can be brought back, and an earlier version can count
// again, by one tap where nothing else happens and with it said first where something does.
import type { Page } from "@playwright/test";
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
  await expect(earlier).toHaveText([/Prefers Rust/, /Prefers Go/]);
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
  await expect(sheet.getByText("This one ends then: Apollo launched.")).toBeVisible();
  await sheet.getByRole("button", { name: "Bring it back" }).click();
  await expect(message(app)).toContainText("Your AI tools use that version now.");
  const now = await told(world, "sarah", "Apollo");
  expect(now).toContain("Apollo launches in March.");
  expect(now).not.toContain("Apollo launched.");
});

test("a shared rule, brought back by an editor, waits for the owner; the page says so first", async ({ page, world, errors }) => {
  void errors;
  const id = await rule(world, "Two people review every change.");
  await world.cf.callTool({ user: "sarah", granted: ["~", "novapay"], default_write_space: "~", elicitation: false, trusted_for_rules: true, client: "web" }, "forget", { ref: id });
  await signIn(page, world.base, "rob");
  await visit(page, world, "timeline?space=novapay");
  await page.getByRole("button", { name: "Bring it back: Two people review every change." }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByText("It counts once an owner of novapay (Sarah Chen) accepts it.")).toBeVisible();
  await sheet.getByRole("button", { name: "Bring it back" }).click();
  await expect(message(page)).toContainText("Saved as a suggestion. It counts once an owner of novapay (Sarah Chen) accepts it.");
  expect(await told(world, "rob", "novapay")).not.toContain("Two people review every change.");
  await page.context().clearCookies();
  await signIn(page, world.base);
  await visit(page, world, "review");
  await page.getByRole("listitem").filter({ hasText: "Two people review" }).getByRole("button", { name: "Accept" }).click();
  await expect(message(page)).toContainText("Accepted for everyone in novapay");
  expect(await told(world, "rob", "novapay")).toContain("Two people review every change.");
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
