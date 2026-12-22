// Functional flows, one per test, each on a fresh seeded server. Runs on every project (desktop, phone, tablet).
import { expect, signIn, test } from "./fixtures";
import { addMember, deleteUser } from "../dist/hosted/accounts.js";
import { sourcesFromEnv } from "../dist/knowledge/sources.js";
import { fakeUpstreams } from "../test/fixtures/sources/fake";
import { makePdf } from "../test/fixtures/pdf";

const SOURCES_KEY = Buffer.alloc(32, 7).toString("base64");

/** One of the five entries: the same names in the bar at the bottom of a phone and in the sidebar. */
const nav = (page: import("@playwright/test").Page, name: "Home" | "Context" | "AI tools" | "Spaces" | "Settings") =>
  page.getByRole("navigation", { name: "Main" }).filter({ visible: true }).getByRole("link", { name: new RegExp(`^${name}\\b`) }).click();
/** Another page of the app, by its address. How a person gets there is tested in home.e2e.ts. */
const visit = (page: import("@playwright/test").Page, path: string) => page.goto(new URL(`/app/${path}`, page.url()).href);

test.describe("signing in", () => {
  test("wrong password is refused, right one lands on Home, sign out works", async ({ page, world }) => {
    await page.goto(`${world.base}/`);
    await page.fill("input[name=user]", "sarah");
    await page.fill("input[name=password]", "wrong password here");
    await page.click("button[type=submit]");
    await expect(page.getByText(/didn.t match|wrong|incorrect/i)).toBeVisible();
    await signIn(page, world.base);
    await expect(page.getByRole("heading", { name: "Hello, Sarah" })).toBeVisible();
    await nav(page, "Settings");
    await page.getByRole("button", { name: "Sign out" }).click();
    await page.waitForURL((u) => !u.pathname.startsWith("/app"));
    await page.goto(`${world.base}/app/`);
    await expect(page.locator("input[name=password]")).toBeVisible();
  });
});

test.describe("context", () => {
  test("add, edit, end and delete a memory", async ({ app }) => {
    await nav(app, "Context");
    await app.getByRole("button", { name: "Add" }).click();
    await app.getByRole("dialog").getByLabel("Kind", { exact: true }).selectOption("fact");
    await app.getByLabel("What your AI tools should know").fill("Lives in Lisbon.");
    await app.getByRole("dialog").getByRole("button", { name: "Add" }).click();
    await expect(app.getByText(/^Added\./)).toBeVisible();
    await expect(app.getByText("Lives in Lisbon.")).toBeVisible();

    await app.getByText("Prefers Go for backend services.").click();
    await app.getByLabel("What your AI tools should know").fill("Prefers Rust for backend services.");
    await app.getByRole("button", { name: "Save changes" }).click();
    await expect(app.getByText("Saved.")).toBeVisible();
    await expect(app.getByText("Prefers Go for backend services.")).toHaveCount(0);

    await app.getByText("Apollo launches in March.").click();
    await app.getByRole("button", { name: "End it" }).click();
    await expect(app.getByText(/^Ended\./)).toBeVisible();
    await expect(app.getByText("Apollo launches in March.")).toHaveCount(0);

    await app.getByText("Lives in Lisbon.").click();
    await app.getByRole("dialog").getByText("More", { exact: true }).click();
    await app.getByRole("button", { name: "Delete for good" }).click();
    await app.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
    await expect(app.getByText("Deleted.")).toBeVisible();
    await expect(app.getByText("Lives in Lisbon.")).toHaveCount(0);
  });

  test("search and kind filters narrow the list", async ({ app }) => {
    await nav(app, "Context");
    await app.getByLabel("Search", { exact: true }).fill("vegeterian");     // a typo still finds it
    await expect(app.getByText("Vegetarian; doesn't eat fish either.")).toBeVisible();
    await expect(app.getByText("Prefers Go for backend services.")).toHaveCount(0);
    await app.getByLabel("Search", { exact: true }).fill("");
    await app.getByRole("button", { name: "Filter" }).click();
    await app.getByRole("dialog").getByRole("button", { name: "Decisions" }).click();
    await app.getByRole("dialog").getByRole("button", { name: /^Show/ }).click();
    await expect(app.getByText("Apollo uses PostgreSQL for invoices because they need transactions.")).toBeVisible();
    await expect(app.getByText("Prefers Go for backend services.")).toHaveCount(0);
  });

  test("an edit keeps the old version in history", async ({ app }) => {
    await nav(app, "Context");
    await app.getByText("Prefers Go for backend services.").click();
    await app.getByLabel("What your AI tools should know").fill("Prefers Rust for backend services.");
    await app.getByRole("button", { name: "Save changes" }).click();
    await app.getByText("Prefers Rust for backend services.").click();
    await app.getByRole("dialog").getByText("More", { exact: true }).click();
    await expect(app.getByRole("dialog").getByText("Prefers Go for backend services.")).toBeVisible();
  });
});

test.describe("bulk and space focus", () => {
  test("select several items and file them under a project", async ({ app, world }) => {
    await nav(app, "Context");
    await app.getByRole("button", { name: "More" }).click();
    await app.getByRole("button", { name: "Select several" }).click();
    await app.getByLabel("Select: Prefers Go for backend services.").check();
    await app.getByLabel("Select: Vegetarian; doesn't eat fish either.").check();
    const bar = app.getByRole("region", { name: "Selected memories" });
    await expect(bar.getByText("2 selected")).toBeVisible();
    await bar.getByRole("button", { name: "More" }).click();
    await bar.getByLabel("File under a person or project").selectOption({ label: "Apollo" });
    await bar.getByRole("button", { name: "File" }).click();
    await expect(app.getByText("Filed 2 memories under Apollo.")).toBeVisible();
    expect((world.cf.store.get(world.ids.veg) as { about: string[] }).about).toContain(world.ids.apollo);
  });

  test("moves an AI tool asked for wait as one question; keep what should stay", async ({ app, world }) => {
    const conn = { user: "sarah", granted: ["~", "novapay"], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "https://claude.ai/x" };
    await world.cf.callTool(conn, "remember", { bulk: [{ select: { ids: [world.ids.go, world.ids.veg] }, move_to: "novapay" }] });
    await visit(app, "review");
    await expect(app.getByText("claude.ai wants to move 2 memories from Personal to novapay.")).toBeVisible();
    await expect(app.getByText("Rob Diaz will see them.")).toBeVisible();
    await app.getByRole("checkbox", { name: "Vegetarian; doesn't eat fish either." }).uncheck();
    await app.getByRole("button", { name: "Move 1" }).click();
    await expect(app.getByText(/^1 memory is now in novapay\./)).toBeVisible();
    const spaceOf = (id: string) => world.cf.store.get(id)!.space;
    expect(spaceOf(world.ids.go)).not.toBe(spaceOf(world.ids.veg));
    expect(world.cf.store.pendingMoves()).toHaveLength(0);
  });

  test("Home shows what tools read about one space", async ({ app }) => {
    await app.getByLabel("About:").selectOption("novapay");
    await expect(app.getByRole("heading", { name: "What your AI tools read about novapay" })).toBeVisible();
    await expect(app.getByText(/Deploys go out Tuesdays and Thursdays only/)).toBeVisible();
    await expect(app).toHaveURL(/focus=space%3Anovapay/);
  });
});

test.describe("needs you", () => {
  test("accept a rule; Undo makes it wait again", async ({ app, world }) => {
    await visit(app, "review");
    const state = () => (world.cf.store.get(world.ids.rule) as { state: string }).state;
    await app.getByRole("button", { name: "Accept", exact: true }).click();
    await expect(app.getByText('Accepted: "Always answer in British English." Your AI tools follow it from their next conversation.')).toBeVisible();
    await expect(app.getByRole("main").getByText("Always answer in British English.")).toHaveCount(0);
    expect(state()).toBe("confirmed");
    await app.getByRole("button", { name: "Undo" }).click();
    await expect(app.getByText("It waits for you again.")).toBeVisible();
    await expect(app.getByRole("main").getByText("Always answer in British English.")).toBeVisible();
    expect(state()).toBe("proposed");
  });

  test("keep a proposed rule as a preference", async ({ app, world }) => {
    await visit(app, "review");
    await app.getByRole("button", { name: "Keep as a preference instead" }).click();
    await expect(app.getByText(/Kept as a preference/)).toBeVisible();
    const prefs = world.cf.store.memories(world.cf.store.spaces().map((s) => s.id)).filter((m) => m.kind === "preference" && /British/.test(m.text) && !m.valid_to);
    expect(prefs).toHaveLength(1);
  });

  test("proposals from a document: the passage under each, edit and accept, dismiss, nothing comes back", async ({ app, world }) => {
    const doc = world.cf.knowledge.documents(world.cf.store.spaces().map((s) => s.id))[0];
    const conn = { user: "sarah", granted: ["~", "novapay"], default_write_space: "novapay", elicitation: false, trusted_for_rules: false, client: "https://claude.ai/x" };
    const draft = (text: string, chunk: string) => ({ kind: "fact", text, space: "novapay", about: ["me"], source: { kind: "document", id: doc.id, chunk } });
    await world.cf.callTool(conn, "remember", { memories: [draft("Releases need a green checklist.", "c1"), draft("Rollbacks redeploy the previous image tag.", "c2")] });
    await visit(app, "review");
    const group = app.getByRole("article", { name: "Deployment runbook" });
    await expect(group.getByText("Releases need a green checklist.")).toBeVisible();
    await expect(group.getByText(/once the release checklist is green/)).toBeVisible();
    await group.getByRole("listitem").filter({ hasText: "Releases need a green checklist." }).getByRole("button", { name: "Edit" }).click();
    await group.getByLabel("What your AI tools should know").fill("Releases go out once the release checklist is green.");
    await group.getByRole("button", { name: "Save and accept" }).click();
    await expect(app.getByText('Accepted for everyone in novapay: "Releases go out once the release checklist is green."')).toBeVisible();
    await group.getByRole("listitem").filter({ hasText: "Rollbacks redeploy" }).getByRole("button", { name: "Dismiss" }).click();
    await expect(app.getByText(/This document won't suggest it again/)).toBeVisible();
    await expect(app.getByRole("article", { name: "Deployment runbook" })).toHaveCount(0);
    const mems = world.cf.store.memories(world.cf.store.spaces().map((s) => s.id));
    expect(mems.find((m) => m.text === "Releases go out once the release checklist is green.")?.state).toBe("confirmed");
    const again = await world.cf.callTool(conn, "remember", { memories: [draft("Rollbacks redeploy the previous image tag.", "c2")] });
    expect((again.structuredContent as { skipped: { details?: { reason: string } }[] }).skipped[0].details?.reason).toBe("previously_rejected");
  });

  test("source changed: a confirmed memory whose passage changed is listed with the passage now; still true clears it", async ({ app, world }) => {
    const doc = world.cf.knowledge.documents(world.cf.store.spaces().map((s) => s.id))[0];
    const conn = { user: "sarah", granted: ["~", "novapay"], default_write_space: "novapay", elicitation: false, trusted_for_rules: false, client: "https://claude.ai/x" };
    const r = await world.cf.callTool(conn, "remember", { memories: [{ kind: "fact", text: "Rollbacks redeploy the previous image tag.", space: "novapay", about: ["me"],
      source: { kind: "document", id: doc.id, chunk: "c2", quote: "redeploy the previous image tag" } }] });
    const id = (r.structuredContent as { created: { id: string }[] }).created[0].id;
    world.cf.confirm("sarah", id);
    await world.cf.knowledge.sync(doc.source.id, [{ item_id: "runbooks/deploy.md", title: "Deployment runbook", mime: "text/markdown",
      text: "# Deployment runbook\n\n## Releases\n\nDeploys go out on Tuesdays and Thursdays, once the release checklist is green.\n\n## Rollback\n\nTo roll back, run the rollback job and tell the on-call channel.\n" }], { by: "sarah" });
    await visit(app, "review");
    await app.getByText(/^Tidy up/).click();
    const section = app.getByRole("listitem").filter({ hasText: "The document behind this changed" });
    await expect(section.getByText("Rollbacks redeploy the previous image tag.")).toBeVisible();
    await expect(section.getByText(/run the rollback job/)).toBeVisible();
    await section.getByRole("link", { name: "Deployment runbook" }).click();
    await expect(app.getByRole("dialog").getByText(/run the rollback job/)).toBeVisible();
    await app.goBack();
    await app.getByText(/^Tidy up/).click();
    await section.getByRole("button", { name: "Keep it" }).click();
    await expect(app.getByText("Kept.", { exact: true })).toBeVisible();
    await expect(section).toHaveCount(0);
  });

  test("dismissing a rule asks first", async ({ app }) => {
    await visit(app, "review");
    await app.getByRole("button", { name: "Dismiss" }).click();
    await app.getByRole("alertdialog").getByRole("button", { name: "Delete it" }).click();
    await expect(app.getByText("Dismissed.")).toBeVisible();
  });

  test("merge duplicate organisations and keep one of two near-duplicate memories", async ({ app, world }) => {
    await visit(app, "review");
    await app.getByText("Tidy up (2)").click();
    await app.getByRole("button", { name: "Keep this one: AATS" }).click();
    // Said once, where it was; the next pair stays where it is, and the count follows.
    const pairs = app.locator("#tidy > ul > li");
    await expect(pairs.first()).toContainText("Asociatia Artistilor Tineri in Strainatate is part of AATS now.");
    await expect(pairs.first()).toBeFocused();
    await expect(app.getByText("Tidy up (1)")).toBeVisible();
    const gift = pairs.nth(1), ended = () => world.cf.store.memories(world.cf.store.spaces().map((s) => s.id)).filter((m) => m.text.includes("fishing reel") && m.valid_to).length;
    await gift.getByRole("button", { name: /^Keep this one: Gift idea/ }).click();
    await expect(gift).toContainText("Kept. The other one ended.");
    expect(ended()).toBe(1);
    await gift.getByRole("button", { name: "Undo" }).click();
    await expect(gift).toContainText("These say nearly the same.");
    expect(ended()).toBe(0);
    await gift.getByRole("button", { name: "Keep both" }).click();
    await expect(gift).toContainText("Kept both.");
    await app.reload();
    await expect(app.getByText("Nothing needs you.").or(app.getByRole("heading", { name: "Rules" }))).toBeVisible();
    await expect(app.getByText(/^Tidy up/)).toHaveCount(0);
  });

  test("merging a private name into a shared one shows both spaces and keeps the private name to yourself", async ({ app, world }) => {
    const conn = { user: "sarah", granted: ["~", "novapay"], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "https://claude.ai/x" };
    await world.cf.callTool(conn, "remember", { entities: [{ type: "organization", label: "Globex", space: "novapay", distinct: true }] });
    await world.cf.callTool(conn, "remember", { entities: [{ type: "organization", label: "Globex Corp", space: "~", distinct: true, aliases: ["Project Kite"] }] });
    await visit(app, "review");
    await app.getByText(/^Tidy up/).click();
    const row = app.getByRole("listitem").filter({ hasText: "Globex Corp" });
    await expect(row).toContainText("in novapay");
    await expect(row.getByRole("button", { name: /^Keep this one/ })).toHaveCount(1);
    await expect(row.getByLabel(/Also show the names and description of the second one to everyone in novapay/)).not.toBeChecked();
    await row.getByRole("button", { name: "Keep this one: Globex" }).click();
    await expect(app.getByText("Globex Corp is part of Globex now.")).toBeVisible();
    const kept = world.cf.store.entities(world.cf.store.spaces().map((s) => s.id)).filter((e) => e.label.startsWith("Globex") && !e.valid_to);
    expect(kept.map((e) => [e.label, e.aliases])).toEqual([["Globex", []]]);
  });
});

test.describe("map and history", () => {
  test("the map draws in groups and in connections", async ({ app }) => {
    await visit(app, "map");
    await app.getByRole("button", { name: "Groups", exact: true }).click();
    await expect(app.locator("canvas").first()).toBeVisible();
    await app.getByRole("button", { name: "Links", exact: true }).click();
    await expect(app.locator("canvas").first()).toBeVisible();
    await expect(app.getByLabel("Group by")).toHaveCount(0);           // grouping only applies to Groups and List
  });

  test("the list groups by type, sorts by what's attached, searches and opens details", async ({ app, world }) => {
    await world.cf.callTool({ user: "sarah", granted: ["novapay"], default_write_space: "novapay", elicitation: false, trusted_for_rules: false, client: "https://claude.ai/x" }, "remember", { entities: [{ type: "tool", label: "Pager" }] });
    await visit(app, "map");
    await app.getByRole("button", { name: "List", exact: true }).click();
    const people = app.getByRole("region", { name: "People" });
    await expect(people.getByRole("button")).toHaveText([/Mihai.*2 memories/, /Ana Popescu.*1 memory/]);   // most memories first
    await expect(app.getByRole("region", { name: "Projects" }).getByRole("button").first()).toContainText("Apollo");
    await app.getByPlaceholder("Find a person or project").fill("popescu");
    await expect(app.getByRole("region")).toHaveCount(1);
    await app.getByRole("button", { name: /Ana Popescu/ }).click();
    await expect(app.getByText("Ana works as a pediatric nurse in Gdańsk.")).toBeVisible();
    await app.getByLabel("Group by").selectOption("space");
    await app.getByPlaceholder("Find a person or project").fill("");
    await expect(app.getByRole("region", { name: "Personal" })).toBeVisible();
  });

  test("History shows changes and ended items", async ({ app }) => {
    await app.goto(app.url().replace(/\/app\/.*$/, "/app/timeline"));
    await expect(app.getByRole("heading", { name: "History" })).toBeVisible();
    await expect(app.getByText("Worked at Northwind Telecom before NovaPay.").first()).toBeVisible();
    await expect(app.getByText("Ended", { exact: true }).first()).toBeVisible();
  });
});

test.describe("chats", () => {
  test("open a session, see the resume command, write a handoff, delete, find the computers", async ({ app }) => {
    await visit(app, "chats");
    await app.getByRole("button", { name: /Fix the login bug in auth.ts/ }).click();
    const sheet = app.getByRole("dialog");
    await expect(sheet.getByLabel("Command").first()).toHaveValue("claude --resume 11111111-2222-3333-4444-555555555555");
    await expect(sheet.getByText("Done: login works. Next, run the e2e suite.")).toBeVisible();
    await sheet.getByRole("button", { name: "Write a handoff" }).click();
    await expect(sheet.getByLabel("Handoff")).toHaveValue(/## Goal/);
    await expect(sheet.getByText(/Secrets/)).toBeVisible();
    await sheet.getByRole("button", { name: "Delete chat" }).click();
    await app.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
    await expect(app.getByText(/Deleted, with its transcript/)).toBeVisible();
    // Computers are set up in one place, with the AI tools.
    await app.getByRole("link", { name: "Your computers" }).click();
    await expect(app.getByRole("listitem", { name: "Work laptop" })).toContainText("Keeps your chats in Personal.");
  });
});

test.describe("knowledge", () => {
  test("add a file to a space, read it in passages, search it, delete it", async ({ app, world }) => {
    await app.goto(`${world.base}/app/knowledge`);
    await app.getByLabel("Space").selectOption("novapay");
    await expect(app.getByText("Deployment runbook")).toBeVisible();
    await app.getByRole("button", { name: "Add documents" }).click();
    await expect(app.getByRole("dialog")).toContainText("To novapay. Everyone in it can open them");
    await app.getByLabel("Files").setInputFiles({ name: "on-call.md", mimeType: "text/markdown",
      buffer: Buffer.from("# On-call\n\n## Paging\n\nThe pager rotates every Monday at 10:00.\n\n## Keys\n\nThe old key was AKIAIOSFODNN7EXAMPLE.\n") });
    await app.getByRole("button", { name: "Add files" }).click();
    await expect(app.getByRole("status")).toContainText("on-call.md: Added.");
    await expect(app.getByRole("status")).toContainText("We took out 1 password or key");
    await app.getByRole("button", { name: /^on call/i }).click();
    const sheet = app.getByRole("dialog");
    await expect(sheet.getByText("The pager rotates every Monday at 10:00.")).toBeVisible();
    await expect(sheet.getByText(/\[REDACTED:aws_access_key:/)).toBeVisible();
    await expect(sheet.getByText("AKIAIOSFODNN7EXAMPLE")).toHaveCount(0);
    await app.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await app.getByLabel("Search").fill("pager rotates");
    // Opening a result and closing it keeps the search.
    await app.getByRole("button", { name: /The pager rotates every Monday/ }).click();
    await expect(sheet.getByText("The pager rotates every Monday at 10:00.")).toBeVisible();
    await app.keyboard.press("Escape");
    await expect(app.getByLabel("Search")).toHaveValue("pager rotates");
    await app.getByLabel("Search").fill("");
    await app.getByRole("button", { name: /^on call/i }).click();
    await app.getByRole("dialog").getByRole("button", { name: "Delete for good" }).click();
    await app.getByRole("button", { name: "Delete document" }).click();
    await expect(app.getByRole("status")).toContainText("Deleted");
    await expect(app.getByRole("button", { name: /^on call/i })).toHaveCount(0);
  });

  test("a PDF is read page by page, each passage shows its page; a scan is refused with the reason", async ({ app, world }) => {
    await app.goto(`${world.base}/app/knowledge?space=novapay`);
    await app.getByRole("button", { name: "Add documents" }).click();
    await app.getByLabel("Files").setInputFiles({ name: "expense-policy.pdf", mimeType: "application/pdf",
      buffer: makePdf([["# Expense policy", "This policy covers travel and equipment."], null, ["## Refunds", "Approved expenses are refunded within 14 days."]]) });
    await app.getByRole("button", { name: "Add files" }).click();
    await expect(app.getByRole("status")).toContainText("Added: expense-policy.pdf.");
    await app.getByRole("button", { name: /^expense policy/i }).click();
    const sheet = app.getByRole("dialog");
    await expect(sheet.getByText("Approved expenses are refunded within 14 days.")).toBeVisible();
    await expect(sheet.getByText(/c2 · page 3 · Expense policy \/ Refunds/)).toBeVisible();
    await app.keyboard.press("Escape");
    await app.getByRole("button", { name: "Add documents" }).click();
    await app.getByLabel("Files").setInputFiles({ name: "scan.pdf", mimeType: "application/pdf", buffer: makePdf([null]) });
    await app.getByRole("button", { name: "Add files" }).click();
    // Said in the panel, beside the files to choose again.
    await expect(app.getByRole("dialog").getByRole("alert")).toContainText(/scan\.pdf: .*no text layer.*OCR/);
  });

  test("a reader of a space can read its documents but not add any", async ({ page, world }) => {
    world.cf.store.setMember(world.cf.store.spaces().find((s) => s.slug === "novapay")!.id, "rob", "reader");
    await signIn(page, world.base, "rob");
    await page.goto(`${world.base}/app/knowledge?space=novapay`);
    await expect(page.getByText("Deployment runbook")).toBeVisible();
    await expect(page.getByRole("button", { name: "Add documents" })).toHaveCount(0);
    await expect(page.getByText("You can read these, not add any.")).toBeVisible();
  });
});

test.describe("knowledge sources", () => {
  test("an owner connects a GitHub repository, syncs it and removes it", async ({ app, world }) => {
    sourcesFromEnv(world.cf, { fetch: fakeUpstreams().fetch }, { CF_SOURCES_KEY: SOURCES_KEY });
    await app.goto(`${world.base}/app/knowledge?space=novapay`);
    const sources = app.getByRole("main");
    await sources.getByRole("link", { name: /^Sources Keep documents up to date from GitHub/ }).click();
    await expect(sources.getByText(/None yet\./)).toBeVisible();
    await sources.getByRole("button", { name: "Connect a source" }).click();
    await expect(sources.getByText(/Everyone in novapay \(2 people\) can open/)).toBeVisible();
    await sources.getByRole("button", { name: "Connect source" }).click();
    await expect(sources.getByRole("alert")).toContainText("Enter the repository");
    await sources.getByRole("textbox", { name: "Repository", exact: true }).fill("novapay/expense-api");
    await sources.getByRole("button", { name: "Connect source" }).click();
    await expect(app.getByRole("status")).toContainText("Connected.");
    await expect(sources.getByText(/^6 documents, last synced/)).toBeVisible();
    await sources.getByRole("link", { name: "Documents" }).click();
    await expect(sources.getByRole("link", { name: "Sources Kept up to date from GitHub" })).toBeVisible();
    await expect(app.getByRole("button", { name: /^RFC 0001: Ledger/ })).toBeVisible();
    await app.getByRole("button", { name: /^RFC 0001: Ledger/ }).click();
    await expect(app.getByRole("dialog").getByRole("link", { name: "Open in GitHub" })).toHaveAttribute("href", "https://github.com/novapay/expense-api/blob/main/rfc/0001-ledger.md");
    await app.keyboard.press("Escape");
    await sources.getByRole("link", { name: /^Sources/ }).click();
    await sources.getByRole("button", { name: "Sync now" }).click();
    await expect(app.getByRole("status")).toContainText("Syncing now");
    await sources.getByRole("button", { name: "More" }).click();
    await sources.getByRole("button", { name: "Pause" }).click();
    await expect(sources.getByText("Paused", { exact: true })).toBeVisible();
    await sources.getByRole("button", { name: "More" }).click();
    await sources.getByRole("button", { name: "Remove" }).click();
    await app.getByRole("button", { name: "Remove source" }).click();
    await expect(app.getByRole("status")).toContainText("Removed, with its 6 documents");
    await sources.getByRole("link", { name: "Documents" }).click();
    await expect(app.getByText("Deployment runbook")).toBeVisible();
    await expect(app.getByRole("button", { name: /^RFC 0001: Ledger/ })).toHaveCount(0);
  });

  test("when the person who connected a source leaves, another owner carries on with their own key", async ({ app, world }) => {
    const up = fakeUpstreams();
    sourcesFromEnv(world.cf, { fetch: up.fetch }, { CF_SOURCES_KEY: SOURCES_KEY });
    addMember(world.cf, "novapay", "rob", "owner");
    await world.cf.sources!.add("rob", { space: "novapay", kind: "linear", config: { teams: ["ENG"] }, secret: up.state.linearKey });
    await world.cf.sources!.idle();
    deleteUser(world.cf, "rob");
    await app.goto(`${world.base}/app/knowledge/sources?space=novapay`);
    const sources = app.getByRole("main");
    await expect(sources.getByText(/Another owner can take it over/)).toBeVisible();
    await expect(sources.getByRole("button", { name: "Resume" })).toHaveCount(0);
    await expect(sources.getByRole("button", { name: "Sync now" })).toHaveCount(0);
    await sources.getByRole("button", { name: "Enter your API key" }).click();
    await expect(sources.getByLabel(/^New API key/)).toBeFocused();
    await sources.getByRole("button", { name: "Save API key" }).click();
    await expect(sources.getByRole("alert")).toContainText("Enter the new API key");
    await sources.getByLabel(/^New API key/).fill("lin_wrong");
    await sources.getByRole("button", { name: "Save API key" }).click();
    await expect(sources.getByRole("alert")).toContainText(/Linear refused/);
    await sources.getByLabel(/^New API key/).fill(up.state.linearKey);
    await sources.getByRole("button", { name: "Save API key" }).click();
    await expect(app.getByRole("status")).toContainText("Saved. It works");
    await expect(sources.getByText("Stopped", { exact: true })).toHaveCount(0);
    await expect(sources.getByRole("button", { name: "Sync now" })).toBeVisible();
    await expect(sources.getByText(/connected by Sarah Chen/)).toBeVisible();
    await sources.getByRole("button", { name: "More" }).click();
    await sources.getByRole("button", { name: "Replace API key" }).click();
    await sources.getByRole("button", { name: "Cancel" }).click();
    await expect(sources.getByRole("button", { name: "More" })).toBeFocused();
  });

  test("an owner connects Twenty CRM: one document per company, people by name and job title only", async ({ app, world }) => {
    const up = fakeUpstreams();
    sourcesFromEnv(world.cf, { fetch: up.fetch }, { CF_SOURCES_KEY: SOURCES_KEY });
    await app.goto(`${world.base}/app/knowledge/sources?space=novapay`);
    const sources = app.getByRole("main");
    await sources.getByRole("button", { name: "Connect a source" }).click();
    await sources.getByLabel("From").selectOption("twenty");
    await sources.getByRole("button", { name: "Connect source" }).click();
    await expect(sources.getByRole("alert")).toContainText("Enter the workspace's address and an API key");
    await sources.getByLabel("Workspace address").fill("https://crm.novapay.example");
    await sources.getByText("More choices").click();
    await sources.getByLabel("Tasks").uncheck();
    await sources.getByLabel("API key").fill(up.state.twentyKey);
    await sources.getByRole("button", { name: "Connect source" }).click();
    await expect(app.getByRole("status")).toContainText("Connected.");
    await expect(sources.getByText(/^4 documents/)).toBeVisible();
    await expect(sources.getByText(/Twenty, crm.novapay.example; company, person, opportunity, note/)).toBeVisible();
    await sources.getByRole("link", { name: "Documents" }).click();
    await app.getByRole("button", { name: /^Acme Legal/ }).click();
    const sheet = app.getByRole("dialog");
    await expect(sheet.getByText(/Jane Doe, Managing Partner/)).toBeVisible();
    await expect(sheet.getByText(/Send the DPA/)).toHaveCount(0);
    await expect(sheet.getByText(/jane\.doe@/)).toHaveCount(0);
    await expect(sheet.getByRole("link", { name: "Open in Twenty" })).toHaveAttribute("href", "https://crm.novapay.example/object/company/c0000000-0000-4000-8000-000000000001");
  });

  test("an editor runs sources but can't connect one, and sees one that failed; a reader sees none of it", async ({ page, world }) => {
    const up = fakeUpstreams();
    sourcesFromEnv(world.cf, { fetch: up.fetch }, { CF_SOURCES_KEY: SOURCES_KEY });
    const src = await world.cf.sources!.add("sarah", { space: "novapay", kind: "linear", config: { teams: ["ENG"] }, secret: up.state.linearKey });
    await world.cf.sources!.idle();
    up.state.linearKey = "another";
    await world.cf.sources!.syncNow("sarah", src.id);
    await signIn(page, world.base, "rob");
    await page.goto(`${world.base}/app/knowledge?space=novapay`);
    const main = page.getByRole("main");
    await main.getByRole("link", { name: /^Sources.*Linear refused/ }).click();
    await expect(main.getByText("Stopped", { exact: true })).toBeVisible();
    await expect(main.getByRole("button", { name: "Sync now" })).toBeVisible();
    await expect(main.getByRole("button", { name: "Connect a source" })).toHaveCount(0);
    await expect(main.getByRole("button", { name: "Replace API key" })).toHaveCount(0);
    await main.getByRole("button", { name: "More" }).click();
    await expect(main.getByRole("button", { name: "Resume" })).toBeVisible();
    await expect(main.getByRole("button", { name: "Remove" })).toHaveCount(0);
    world.cf.store.setMember(world.cf.store.spaces().find((s) => s.slug === "novapay")!.id, "rob", "reader");
    await page.goto(`${world.base}/app/knowledge?space=novapay`);
    await expect(page.getByText("Deployment runbook").first()).toBeVisible();
    await expect(page.getByRole("link", { name: /^Sources/ })).toHaveCount(0);
  });

  test("a server without a key for them: only its admin reads how to set them up", async ({ page, world }) => {
    await signIn(page, world.base, "rob");
    for (const at of ["novapay", "~"]) {
      await page.goto(`${world.base}/app/knowledge?space=${at}`);
      await expect(page.getByRole("button", { name: "Add documents" })).toBeVisible();
      await expect(page.getByRole("link", { name: /^Sources/ })).toHaveCount(0);
    }
    await page.goto(`${world.base}/app/knowledge/sources?space=novapay`);
    await expect(page.getByText("This server can't keep documents up to date from other places.")).toBeVisible();
    await expect(page.getByText(/CF_SOURCES_KEY/)).toHaveCount(0);
    await page.context().clearCookies();
    await signIn(page, world.base);
    await page.goto(`${world.base}/app/knowledge?space=novapay`);
    await page.getByRole("link", { name: "Sources Off on this server" }).click();
    await expect(page.getByText(/CF_SOURCES_KEY/)).toBeVisible();
  });
});

test.describe("settings pages", () => {
  test("spaces list the shared space and its members", async ({ app }) => {
    await nav(app, "Spaces");
    await expect(app.getByText("novapay").first()).toBeVisible();
  });

  test("removing a member names the spaces inside where they'd stay, and removes them there too unless unticked", async ({ app, world }) => {
    const { addMember, createSharedSpace } = await import("../dist/hosted/accounts.js");
    createSharedSpace(world.cf, { path: "novapay/engineering", owner: "sarah" });
    addMember(world.cf, "novapay/engineering", "rob", "editor");
    // From the inner space alone he'd keep seeing it through the outer one, so the dialog says that instead.
    await app.goto(`${world.base}/app/spaces/novapay/engineering#people`);
    await app.getByRole("button", { name: "Remove Rob Diaz…" }).click();
    await expect(app.getByRole("alertdialog", { name: "Remove Rob Diaz from engineering?" })).toContainText("They still see engineering because they're also in novapay.");
    await app.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
    await app.goto(`${world.base}/app/spaces/novapay#people`);
    await app.getByRole("button", { name: "Remove Rob Diaz…" }).click();
    const dialog = app.getByRole("alertdialog", { name: "Remove Rob Diaz from novapay?" });
    await expect(dialog.getByRole("listitem")).toHaveText(["novapay/engineering"]);
    await expect(dialog.getByLabel("Remove from this too")).toBeChecked();
    await dialog.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(app.getByText("Removed Rob Diaz from novapay, novapay/engineering.")).toBeVisible();
    expect(world.cf.store.members().filter((m) => m.user === "rob")).toEqual([]);
  });

  test("unknown pages show the styled not-found page", async ({ app, world }) => {
    const r = await app.goto(`${world.base}/nope`);
    expect(r?.status()).toBe(404);
    await expect(app.getByRole("heading")).toContainText(/not found|isn.t here|no page/i);
  });
});
