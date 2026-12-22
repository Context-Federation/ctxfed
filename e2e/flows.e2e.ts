// Functional flows, one per test, each on a fresh seeded server. Runs on every project (desktop, phone, tablet).
import { expect, signIn, test } from "./fixtures";
import { addMember, deleteUser } from "../dist/hosted/accounts.js";
import { sourcesFromEnv } from "../dist/knowledge/sources.js";
import { fakeUpstreams } from "../test/fixtures/sources/fake";
import { makePdf } from "../test/fixtures/pdf";

const SOURCES_KEY = Buffer.alloc(32, 7).toString("base64");

const nav = async (page: import("@playwright/test").Page, name: string) => {
  // Desktop and tablet: sidebar. Phone: bottom bar for the main pages, the Menu for the rest.
  const re = new RegExp(`^${name}(\\s*\\d+.*)?$`);   // a count badge may follow the name
  const link = page.getByRole("link", { name: re }).filter({ visible: true }).first();
  if (await link.count()) { await link.click(); return; }
  await page.getByText("Menu", { exact: true }).click();
  await page.getByRole("link", { name: re }).filter({ visible: true }).first().click();
};

test.describe("signing in", () => {
  test("wrong password is refused, right one lands on Home, sign out works", async ({ page, world }) => {
    await page.goto(`${world.base}/`);
    await page.fill("input[name=user]", "sarah");
    await page.fill("input[name=password]", "wrong password here");
    await page.click("button[type=submit]");
    await expect(page.getByText(/didn.t match|wrong|incorrect/i)).toBeVisible();
    await signIn(page, world.base);
    await expect(page.getByRole("heading", { name: "Hello, Sarah" })).toBeVisible();
    const signOut = page.getByRole("button", { name: "Sign out" }).filter({ visible: true });
    if (!(await signOut.count())) await page.getByText("Menu", { exact: true }).click();
    await signOut.first().click();
    await page.waitForURL((u) => !u.pathname.startsWith("/app"));
    await page.goto(`${world.base}/app/`);
    await expect(page.locator("input[name=password]")).toBeVisible();
  });
});

test.describe("home", () => {
  test("shows the brief and what's waiting", async ({ app }) => {
    await expect(app.getByText("Prefers Go for backend services.").first()).toBeVisible();
    await expect(app.getByText("1 rule is waiting for you.")).toBeVisible();
    await expect(app.getByText(/look like the same thing/)).toBeVisible();
  });
});

test.describe("context", () => {
  test("add, edit, end and delete a memory", async ({ app }) => {
    await nav(app, "Context");
    await app.getByRole("button", { name: "Add" }).click();
    await app.getByLabel("What kind of thing is it?").selectOption("fact");
    await app.getByLabel("What should your AI tools know?").fill("Lives in Lisbon.");
    await app.getByRole("dialog").getByRole("button", { name: "Add" }).click();
    await expect(app.getByText("Added.")).toBeVisible();
    await expect(app.getByText("Lives in Lisbon.")).toBeVisible();

    await app.getByText("Prefers Go for backend services.").click();
    await app.getByLabel("What should your AI tools know?").fill("Prefers Rust for backend services.");
    await app.getByRole("button", { name: "Save changes" }).click();
    await expect(app.getByText("Saved.")).toBeVisible();
    await expect(app.getByText("Prefers Go for backend services.")).toHaveCount(0);

    await app.getByText("Apollo launches in March.").click();
    await app.getByRole("button", { name: "End it" }).click();
    await expect(app.getByText("Ended.")).toBeVisible();
    await expect(app.getByText("Apollo launches in March.")).toHaveCount(0);

    await app.getByText("Lives in Lisbon.").click();
    await app.getByRole("button", { name: "Delete for good…" }).click();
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
    await app.getByRole("group", { name: "Filter by kind" }).getByRole("button", { name: "Decisions" }).click();
    await expect(app.getByText("Apollo uses PostgreSQL for invoices because they need transactions.")).toBeVisible();
    await expect(app.getByText("Prefers Go for backend services.")).toHaveCount(0);
  });

  test("an edit keeps the old version in history", async ({ app }) => {
    await nav(app, "Context");
    await app.getByText("Prefers Go for backend services.").click();
    await app.getByLabel("What should your AI tools know?").fill("Prefers Rust for backend services.");
    await app.getByRole("button", { name: "Save changes" }).click();
    await app.getByText("Prefers Rust for backend services.").click();
    await app.getByText("History", { exact: true }).click();
    await expect(app.getByText("Prefers Go for backend services.")).toBeVisible();
  });
});

test.describe("bulk and space focus", () => {
  test("select several items and file them under a project", async ({ app, world }) => {
    await nav(app, "Context");
    await app.getByRole("button", { name: "Select" }).click();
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

  test("moves an AI tool asked for wait in Review as one group; keep what should stay", async ({ app, world }) => {
    const conn = { user: "sarah", granted: ["~", "novapay"], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "https://claude.ai/x" };
    await world.cf.callTool(conn, "remember", { bulk: [{ select: { ids: [world.ids.go, world.ids.veg] }, move_to: "novapay" }] });
    await app.reload();
    await expect(app.getByText("1 rule and 2 moves are waiting for you.")).toBeVisible();
    await nav(app, "Review");
    await expect(app.getByText("Move 2 items from your own space to novapay")).toBeVisible();
    await app.getByRole("checkbox", { name: "Vegetarian; doesn't eat fish either." }).uncheck();
    await app.getByRole("button", { name: "Move 1" }).click();
    await expect(app.getByText("Moved 1. Kept 1 where it was.")).toBeVisible();
    const spaceOf = (id: string) => world.cf.store.get(id)!.space;
    expect(spaceOf(world.ids.go)).not.toBe(spaceOf(world.ids.veg));
    expect(world.cf.store.pendingMoves()).toHaveLength(0);
  });

  test("Home shows the brief for one space", async ({ app }) => {
    await app.getByLabel("Brief for").selectOption("novapay");
    await expect(app.getByRole("heading", { name: "What your AI tools read about novapay" })).toBeVisible();
    await expect(app.getByText(/Focus: novapay/)).toBeVisible();
    await expect(app.getByText(/Deploys go out Tuesdays and Thursdays only/)).toBeVisible();
    await expect(app).toHaveURL(/focus=space%3Anovapay/);
  });
});

test.describe("review", () => {
  test("confirm a rule; it reaches the brief", async ({ app }) => {
    await nav(app, "Review");
    await app.getByRole("button", { name: "Confirm rule" }).click();
    await expect(app.getByText("Confirmed.")).toBeVisible();
    await expect(app.getByText("Always answer in British English.")).toHaveCount(0);
  });

  test("keep a proposed rule as a preference", async ({ app, world }) => {
    await nav(app, "Review");
    await app.getByRole("button", { name: "Keep as a preference" }).click();
    await expect(app.getByText(/Kept as a preference/)).toBeVisible();
    const prefs = world.cf.store.memories(world.cf.store.spaces().map((s) => s.id)).filter((m) => m.kind === "preference" && /British/.test(m.text) && !m.valid_to);
    expect(prefs).toHaveLength(1);
  });

  test("proposals from a document: the passage beside each, edit and confirm, reject, nothing comes back", async ({ app, world }) => {
    const doc = world.cf.knowledge.documents(world.cf.store.spaces().map((s) => s.id))[0];
    const conn = { user: "sarah", granted: ["~", "novapay"], default_write_space: "novapay", elicitation: false, trusted_for_rules: false, client: "https://claude.ai/x" };
    const draft = (text: string, chunk: string) => ({ kind: "fact", text, space: "novapay", about: ["me"], source: { kind: "document", id: doc.id, chunk } });
    await world.cf.callTool(conn, "remember", { memories: [draft("Releases need a green checklist.", "c1"), draft("Rollbacks redeploy the previous image tag.", "c2")] });
    await nav(app, "Review");
    const group = app.getByRole("article", { name: "From Deployment runbook" });
    await expect(group.getByText("Releases need a green checklist.")).toBeVisible();
    await expect(group.getByText(/once the release checklist is green/)).toBeVisible();
    await group.getByRole("listitem").filter({ hasText: "Releases need a green checklist." }).getByRole("button", { name: "Edit" }).click();
    await group.getByLabel("What to remember").fill("Releases go out once the release checklist is green.");
    await group.getByRole("button", { name: "Save and confirm" }).click();
    await expect(app.getByText(/^Confirmed\./)).toBeVisible();
    await group.getByRole("listitem").filter({ hasText: "Rollbacks redeploy" }).getByRole("button", { name: "Reject" }).click();
    await expect(app.getByText(/won't be drafted from this document again/)).toBeVisible();
    await expect(app.getByRole("article", { name: "From Deployment runbook" })).toHaveCount(0);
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
    await nav(app, "Review");
    const section = app.getByRole("region", { name: "Source changed" });
    await expect(section.getByText("Rollbacks redeploy the previous image tag.")).toBeVisible();
    await expect(section.getByText(/run the rollback job/)).toBeVisible();
    await section.getByRole("link", { name: /Open the passage/ }).click();
    await expect(app.getByRole("dialog").getByText(/run the rollback job/)).toBeVisible();
    await app.goBack();
    await app.getByRole("region", { name: "Source changed" }).getByRole("button", { name: "Still true" }).click();
    await expect(app.getByText(/now cites the passage as it is/)).toBeVisible();
    await expect(app.getByRole("region", { name: "Source changed" })).toHaveCount(0);
  });

  test("reject a rule asks first", async ({ app }) => {
    await nav(app, "Review");
    await app.getByRole("button", { name: "Reject…" }).click();
    await app.getByRole("alertdialog").getByRole("button", { name: "Reject rule" }).click();
    await expect(app.getByText("Rejected and deleted.")).toBeVisible();
  });

  test("merge duplicate organisations and keep one of two near-duplicate memories", async ({ app }) => {
    await nav(app, "Review");
    await app.getByRole("button", { name: /^Merge into/ }).click();
    await expect(app.getByText(/^Merged/).first()).toBeVisible();
    await app.getByRole("button", { name: "Keep the newer one" }).click();
    await expect(app.getByText(/Kept the newer one/)).toBeVisible();
  });

  test("merging a private name into a shared one shows both spaces and keeps the private name to yourself", async ({ app, world }) => {
    const conn = { user: "sarah", granted: ["~", "novapay"], default_write_space: "~", elicitation: false, trusted_for_rules: false, client: "https://claude.ai/x" };
    await world.cf.callTool(conn, "remember", { entities: [{ type: "organization", label: "Globex", space: "novapay", distinct: true }] });
    await world.cf.callTool(conn, "remember", { entities: [{ type: "organization", label: "Globex Corp", space: "~", distinct: true, aliases: ["Project Kite"] }] });
    await nav(app, "Review");
    const row = app.getByRole("listitem").filter({ hasText: "Globex Corp" });
    await expect(row).toContainText("In novapay");
    await expect(row).toContainText("Only you");
    await expect(row.getByRole("button", { name: /instead$/ })).toHaveCount(0);
    await expect(row.getByLabel(/Also show its names and description to everyone in novapay/)).not.toBeChecked();
    await row.getByRole("button", { name: "Merge into Globex" }).click();
    await expect(app.getByText(/^Merged "/).first()).toBeVisible();
    const kept = world.cf.store.entities(world.cf.store.spaces().map((s) => s.id)).filter((e) => e.label.startsWith("Globex") && !e.valid_to);
    expect(kept.map((e) => [e.label, e.aliases])).toEqual([["Globex", []]]);
  });
});

test.describe("map and timeline", () => {
  test("the map draws in groups and in connections", async ({ app }) => {
    await nav(app, "Map");
    await app.getByRole("button", { name: "Groups", exact: true }).click();
    await expect(app.locator("canvas").first()).toBeVisible();
    await app.getByRole("button", { name: "Connections", exact: true }).click();
    await expect(app.locator("canvas").first()).toBeVisible();
    await expect(app.getByLabel("Group by")).toHaveCount(0);           // grouping only applies to Groups and List
  });

  test("the list groups by type, sorts by what's attached, searches and opens details", async ({ app }) => {
    await nav(app, "Map");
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
    await expect(app.getByRole("region", { name: "Only you" })).toBeVisible();
  });

  test("the timeline shows changes and ended items", async ({ app }) => {
    await app.goto(app.url().replace(/\/app\/.*$/, "/app/timeline"));
    await expect(app.getByRole("heading", { name: "Timeline" })).toBeVisible();
    await expect(app.getByText("Worked at Northwind Telecom before NovaPay.").first()).toBeVisible();
    await expect(app.getByText("Ended", { exact: true }).first()).toBeVisible();
  });
});

test.describe("chats", () => {
  test("open a session, see the resume command, write a handoff, add a computer, delete", async ({ app }) => {
    await nav(app, "Chats");
    await app.getByRole("button", { name: /Fix the login bug in auth.ts/ }).click();
    const sheet = app.getByRole("dialog");
    await expect(sheet.getByLabel("Command").first()).toHaveValue("claude --resume 11111111-2222-3333-4444-555555555555");
    await expect(sheet.getByText("Done: login works. Next, run the e2e suite.")).toBeVisible();
    await sheet.getByRole("button", { name: "Write a handoff" }).click();
    await expect(sheet.getByLabel("Handoff")).toHaveValue(/## Goal/);
    await expect(sheet.getByText(/Secrets/)).toBeVisible();
    await sheet.getByRole("button", { name: "Delete from the library…" }).click();
    await app.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
    await expect(app.getByText(/Deleted, with its transcript/)).toBeVisible();
    await app.getByLabel("Name it").fill("Home desktop");
    await app.getByRole("button", { name: "Create a key" }).click();
    await expect(app.getByLabel("Command").first()).toHaveValue(/sessions login --url /);
    await expect(app.getByLabel("Key").first()).toHaveValue(/^cfd_/);
  });
});

test.describe("knowledge", () => {
  test("add a file to a space, read it in passages, search it, delete it", async ({ app, world }) => {
    await app.goto(`${world.base}/app/knowledge`);
    await app.getByLabel("Space").selectOption("novapay");
    await expect(app.getByText("Deployment runbook")).toBeVisible();
    await app.getByLabel("Files").setInputFiles({ name: "on-call.md", mimeType: "text/markdown",
      buffer: Buffer.from("# On-call\n\n## Paging\n\nThe pager rotates every Monday at 10:00.\n\n## Keys\n\nThe old key was AKIAIOSFODNN7EXAMPLE.\n") });
    await app.getByRole("button", { name: "Add files" }).click();
    await expect(app.getByRole("status")).toContainText("on-call.md: Added.");
    await expect(app.getByRole("status")).toContainText("1 secret was replaced");
    await app.getByRole("button", { name: /^on call/i }).click();
    const sheet = app.getByRole("dialog");
    await expect(sheet.getByText("The pager rotates every Monday at 10:00.")).toBeVisible();
    await expect(sheet.getByText(/\[REDACTED:aws_access_key:/)).toBeVisible();
    await expect(sheet.getByText("AKIAIOSFODNN7EXAMPLE")).toHaveCount(0);
    await app.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await app.getByLabel("Search").fill("pager rotates");
    await expect(app.getByText(/#c1$/)).toBeVisible();
    // Opening a result and closing it keeps the search.
    await app.getByText(/#c1$/).click();
    await expect(sheet.getByText("The pager rotates every Monday at 10:00.")).toBeVisible();
    await app.keyboard.press("Escape");
    await expect(app.getByLabel("Search")).toHaveValue("pager rotates");
    await app.getByLabel("Search").fill("");
    await app.getByRole("button", { name: /^on call/i }).click();
    await app.getByRole("dialog").getByRole("button", { name: "Delete…" }).click();
    await app.getByRole("button", { name: "Delete document" }).click();
    await expect(app.getByRole("status")).toContainText("Deleted");
    await expect(app.getByRole("button", { name: /^on call/i })).toHaveCount(0);
  });

  test("a PDF is read page by page, each passage shows its page; a scan is refused with the reason", async ({ app, world }) => {
    await app.goto(`${world.base}/app/knowledge?space=novapay`);
    await app.getByLabel("Files").setInputFiles({ name: "expense-policy.pdf", mimeType: "application/pdf",
      buffer: makePdf([["# Expense policy", "This policy covers travel and equipment."], null, ["## Refunds", "Approved expenses are refunded within 14 days."]]) });
    await app.getByRole("button", { name: "Add files" }).click();
    await expect(app.getByRole("status")).toContainText("expense-policy.pdf: Added.");
    await app.getByRole("button", { name: /^expense policy/i }).click();
    const sheet = app.getByRole("dialog");
    await expect(sheet.getByText("Approved expenses are refunded within 14 days.")).toBeVisible();
    await expect(sheet.getByText(/c2 · page 3 · Expense policy \/ Refunds/)).toBeVisible();
    await app.keyboard.press("Escape");
    await app.getByLabel("Files").setInputFiles({ name: "scan.pdf", mimeType: "application/pdf", buffer: makePdf([null]) });
    await app.getByRole("button", { name: "Add files" }).click();
    await expect(app.getByText(/no text layer.*OCR/).first()).toBeVisible();
  });

  test("a reader of a space can read its documents but not add any", async ({ page, world }) => {
    world.cf.store.setMember(world.cf.store.spaces().find((s) => s.slug === "novapay")!.id, "rob", "reader");
    await signIn(page, world.base, "rob");
    await page.goto(`${world.base}/app/knowledge?space=novapay`);
    await expect(page.getByText("Deployment runbook")).toBeVisible();
    await expect(page.getByRole("button", { name: "Add files" })).toHaveCount(0);
    await expect(page.getByText("you can read this space but not add to it")).toBeVisible();
  });
});

test.describe("knowledge sources", () => {
  test("an owner connects a GitHub repository, syncs it and removes it", async ({ app, world }) => {
    sourcesFromEnv(world.cf, { fetch: fakeUpstreams().fetch }, { CF_SOURCES_KEY: SOURCES_KEY });
    await app.goto(`${world.base}/app/knowledge?space=novapay`);
    const sources = app.getByRole("region", { name: "Sources" });
    await expect(sources.getByText("None yet.")).toBeVisible();
    await sources.getByRole("button", { name: "Connect a source" }).click();
    await expect(sources.getByText(/Everyone who can read novapay \(2 people\)/)).toBeVisible();
    await sources.getByRole("button", { name: "Connect source" }).click();
    await expect(sources.getByRole("alert")).toContainText("Enter the repository");
    await sources.getByRole("textbox", { name: "Repository", exact: true }).fill("novapay/expense-api");
    await sources.getByRole("button", { name: "Connect source" }).click();
    await expect(app.getByRole("status")).toContainText("Connected.");
    await expect(sources.getByText("6 documents")).toBeVisible();
    await expect(sources.getByText(/Last synced/)).toBeVisible();
    await expect(app.getByRole("button", { name: /^RFC 0001: Ledger/ })).toBeVisible();
    await app.getByRole("button", { name: /^RFC 0001: Ledger/ }).click();
    await expect(app.getByRole("dialog").getByRole("link", { name: "Open in GitHub" })).toHaveAttribute("href", "https://github.com/novapay/expense-api/blob/main/rfc/0001-ledger.md");
    await app.keyboard.press("Escape");
    await sources.getByRole("button", { name: "Sync now" }).click();
    await expect(app.getByRole("status")).toContainText("Syncing now");
    await sources.getByRole("button", { name: "Pause" }).click();
    await expect(sources.getByText("Paused", { exact: true })).toBeVisible();
    await sources.getByRole("button", { name: "Remove…" }).click();
    await app.getByRole("button", { name: "Remove source" }).click();
    await expect(app.getByRole("status")).toContainText("Removed, with its 6 documents");
    await expect(app.getByRole("button", { name: /^RFC 0001: Ledger/ })).toHaveCount(0);
  });

  test("when the person who connected a source leaves, another owner carries on with their own key", async ({ app, world }) => {
    const up = fakeUpstreams();
    sourcesFromEnv(world.cf, { fetch: up.fetch }, { CF_SOURCES_KEY: SOURCES_KEY });
    addMember(world.cf, "novapay", "rob", "owner");
    await world.cf.sources!.add("rob", { space: "novapay", kind: "linear", config: { teams: ["ENG"] }, secret: up.state.linearKey });
    await world.cf.sources!.idle();
    deleteUser(world.cf, "rob");
    await app.goto(`${world.base}/app/knowledge?space=novapay`);
    const sources = app.getByRole("region", { name: "Sources" });
    await expect(sources.getByText(/Another owner can take it over/)).toBeVisible();
    await expect(sources.getByRole("button", { name: "Resume" })).toHaveCount(0);
    await expect(sources.getByRole("button", { name: "Sync now" })).toBeDisabled();
    await sources.getByRole("button", { name: "Enter your API key" }).click();
    await expect(sources.getByLabel(/^New API key/)).toBeFocused();
    await sources.getByRole("button", { name: "Save API key" }).click();
    await expect(sources.getByRole("alert")).toContainText("Enter the new API key");
    await sources.getByLabel(/^New API key/).fill("lin_wrong");
    await sources.getByRole("button", { name: "Save API key" }).click();
    await expect(sources.getByRole("alert")).toContainText(/Linear refused/);
    await sources.getByLabel(/^New API key/).fill(up.state.linearKey);
    await sources.getByRole("button", { name: "Save API key" }).click();
    await expect(app.getByRole("status")).toContainText("Saved. The new credential works");
    await expect(sources.getByText("Active", { exact: true })).toBeVisible();
    await expect(sources.getByText(/connected by Sarah Chen/)).toBeVisible();
    await sources.getByRole("button", { name: "Replace API key" }).click();
    await sources.getByRole("button", { name: "Cancel" }).click();
    await expect(sources.getByRole("button", { name: "Replace API key" })).toBeFocused();
  });

  test("an owner connects Twenty CRM: one document per company, people by name and job title only", async ({ app, world }) => {
    const up = fakeUpstreams();
    sourcesFromEnv(world.cf, { fetch: up.fetch }, { CF_SOURCES_KEY: SOURCES_KEY });
    await app.goto(`${world.base}/app/knowledge?space=novapay`);
    const sources = app.getByRole("region", { name: "Sources" });
    await sources.getByRole("button", { name: "Connect a source" }).click();
    await sources.getByLabel("Kind").selectOption("twenty");
    await sources.getByRole("button", { name: "Connect source" }).click();
    await expect(sources.getByRole("alert")).toContainText("Enter the workspace's address and an API key");
    await sources.getByLabel("Workspace address").fill("https://crm.novapay.example");
    await sources.getByLabel("Tasks").uncheck();
    await sources.getByLabel("API key").fill(up.state.twentyKey);
    await sources.getByRole("button", { name: "Connect source" }).click();
    await expect(app.getByRole("status")).toContainText("Connected.");
    await expect(sources.getByText("4 documents")).toBeVisible();
    await expect(sources.getByText(/Twenty: crm.novapay.example; company, person, opportunity, note/)).toBeVisible();
    await app.getByRole("button", { name: /^Acme Legal/ }).click();
    const sheet = app.getByRole("dialog");
    await expect(sheet.getByText(/Jane Doe, Managing Partner/)).toBeVisible();
    await expect(sheet.getByText(/Send the DPA/)).toHaveCount(0);
    await expect(sheet.getByText(/jane\.doe@/)).toHaveCount(0);
    await expect(sheet.getByRole("link", { name: "Open in Twenty" })).toHaveAttribute("href", "https://crm.novapay.example/object/company/c0000000-0000-4000-8000-000000000001");
  });

  test("an editor runs sources but can't connect one; a reader doesn't see them; without a key they're off", async ({ page, world }) => {
    await signIn(page, world.base, "rob");
    await page.goto(`${world.base}/app/knowledge?space=novapay`);
    await expect(page.getByRole("region", { name: "Sources" })).toContainText("Sources are off on this server");
    sourcesFromEnv(world.cf, { fetch: fakeUpstreams().fetch }, { CF_SOURCES_KEY: SOURCES_KEY });
    await world.cf.sources!.add("sarah", { space: "novapay", kind: "github", config: { repo: "novapay/expense-api" } });
    await world.cf.sources!.idle();
    await page.reload();
    const sources = page.getByRole("region", { name: "Sources" });
    await expect(sources.getByText("novapay/expense-api", { exact: true })).toBeVisible();
    await expect(sources.getByRole("button", { name: "Sync now" })).toBeVisible();
    await expect(sources.getByRole("button", { name: "Connect a source" })).toHaveCount(0);
    await expect(sources.getByRole("button", { name: "Remove…" })).toHaveCount(0);
    world.cf.store.setMember(world.cf.store.spaces().find((s) => s.slug === "novapay")!.id, "rob", "reader");
    await page.reload();
    await expect(page.getByText("Deployment runbook").first()).toBeVisible();
    await expect(page.getByRole("region", { name: "Sources" })).toHaveCount(0);
  });
});

test.describe("settings pages", () => {
  test("connections show how to add a tool", async ({ app }) => {
    await nav(app, "Connections");
    await expect(app.getByText("None yet.")).toBeVisible();
    await app.locator("summary", { hasText: "claude.ai" }).click();
    await expect(app.getByLabel("Connector address").first()).toBeVisible();
  });

  test("spaces list the shared space and its members", async ({ app }) => {
    await nav(app, "Spaces");
    await expect(app.getByText("novapay").first()).toBeVisible();
  });

  test("removing a member names the spaces inside where they'd stay, and removes them there too unless unticked", async ({ app, world }) => {
    const { addMember, createSharedSpace } = await import("../dist/hosted/accounts.js");
    createSharedSpace(world.cf, { path: "novapay/engineering", owner: "sarah" });
    addMember(world.cf, "novapay/engineering", "rob", "editor");
    await nav(app, "Spaces");
    await app.getByRole("button", { name: "Remove…" }).first().click();
    const dialog = app.getByRole("alertdialog", { name: "Remove Rob Diaz from novapay?" });
    await expect(dialog.getByRole("listitem")).toHaveText(["novapay/engineering"]);
    await expect(dialog.getByLabel("Remove from this too")).toBeChecked();
    // From the inner space alone he'd keep seeing it through the outer one, so the dialog says that instead.
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await app.getByRole("button", { name: "Remove…" }).last().click();
    await expect(app.getByRole("alertdialog", { name: "Remove Rob Diaz from novapay/engineering?" })).toContainText("They still see novapay/engineering because they're also in novapay.");
    await app.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
    await app.getByRole("button", { name: "Remove…" }).first().click();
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
