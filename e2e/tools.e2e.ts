// Connecting an AI tool and saying what it may use, with a real sign-in (OAuth) and real MCP calls. Only this computer is
// contacted: the "AI tool" is this test, and its address after Allow is a page of its own.
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { addMember, addUser, createSharedSpace, inviteToSpace, setPassword } from "../dist/hosted/accounts.js";
import { createHookKey } from "../dist/hosted/hookkeys.js";
import { expect, PASSWORD, signIn, test } from "./fixtures";

/** Where the "AI tool" gets its answer: a small page of this test's own, as browsers refuse some closed ports by themselves. */
const tool = createServer((_req, res) => res.end("Connected."));
let BACK = "";
test.beforeAll(async () => { await new Promise<void>((r) => tool.listen(0, "127.0.0.1", r)); BACK = `http://127.0.0.1:${(tool.address() as AddressInfo).port}/callback`; });
test.afterAll(() => { tool.closeAllConnections(); tool.close(); });
const V = "v".repeat(50);
/** The page an AI tool opens in the person's browser. */
async function opens(page: Page, base: string, name = "Claude") {
  const { client_id } = await (await fetch(`${base}/register`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: name, redirect_uris: [BACK], token_endpoint_auth_method: "none" }) })).json() as { client_id: string };
  await page.goto(`${base}/authorize?${new URLSearchParams({ response_type: "code", client_id, redirect_uri: BACK, state: "s", resource: `${base}/mcp`,
    code_challenge: createHash("sha256").update(V).digest("base64url"), code_challenge_method: "S256" })}`);
  return client_id;
}
/** Allow works once the page has been in front of the person for a moment. */
const ready = (page: Page) => expect(page.getByRole("button", { name: "Allow" })).not.toHaveClass(/wait/);
/** Presses Allow and gives the tool's own way in: calls to the MCP server. */
async function allow(page: Page, base: string, client_id: string) {
  await ready(page);
  const back = page.waitForRequest((r) => r.url().startsWith(BACK));
  await page.getByRole("button", { name: "Allow" }).click();
  const code = new URL((await back).url()).searchParams.get("code")!;
  const { access_token } = await (await fetch(`${base}/token`, { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", client_id, code, redirect_uri: BACK, code_verifier: V, resource: `${base}/mcp` }) })).json() as { access_token: string };
  expect(access_token).toBeTruthy();
  return async (tool: string, args = {}) => {
    const r = await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }) });
    expect(r.status).toBe(200);
    return r.text();
  };
}
/** Connects in another tab, as really happens, with only Personal. */
async function connect(app: Page, base: string, name?: string) {
  const tab = await app.context().newPage();
  const call = await allow(tab, base, await opens(tab, base, name));
  await tab.close();
  return call;
}
const card = (app: Page, name: string | RegExp) => app.getByRole("listitem", { name, exact: true });
/** The row of a tool that runs on a computer; on a phone its steps come after "Show the steps here anyway". */
async function openRow(app: Page, id: string) {
  await app.locator(`#${id}`).waitFor();
  if (await app.locator(`#${id}`).getAttribute("open") === null) await app.locator(`#${id} > summary`).click();
  const inside = app.locator(`#${id}`), anyway = inside.getByRole("button", { name: "Show the steps here anyway" });
  await expect(inside.locator("ol, form").or(anyway).first()).toBeVisible();
  if (await anyway.isVisible()) await anyway.click();
  return inside;
}
/** What a computer does once its command has run. */
const starts = (base: string, key: string) => fetch(`${base}/hooks/session-start`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ source: "startup" }) }).then((r) => r.status);

test("add Claude: one list of steps, no second sign-in, and the page itself says when it works", async ({ app, world }) => {
  await app.goto(`${world.base}/app/connections`);
  await app.getByRole("button", { name: "Add an AI tool" }).click();
  await app.locator("#claude > summary").click();
  await expect(app.getByRole("link", { name: /^Open Claude/ }).first()).toHaveAttribute("href",
    `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Context%20Federation&connectorUrl=${encodeURIComponent(`${world.base}/mcp`)}`);
  await expect(app.getByRole("button", { name: "Copy line" })).toBeVisible();
  const call = await connect(app, world.base);
  await expect(app.getByText("Claude is connected.", { exact: true })).toBeVisible({ timeout: 10_000 });
  await expect(app.getByText("Waiting for Claude to read your context…")).toBeVisible();
  await expect(card(app, "Claude")).toContainText("Connected, but hasn't read your context yet");
  await call("get_context_brief");
  await expect(app.getByText("It works. Claude read your context just now.")).toBeVisible({ timeout: 10_000 });
  await expect(card(app, "Claude")).toContainText("Read your context just now");
});

test("closing the row or reloading goes on where they left, not from the start", async ({ app, world }) => {
  await app.goto(`${world.base}/app/connections#claude`);
  const row = app.locator("#claude");
  await expect(row.getByText("Press Connect next to Context Federation", { exact: false })).toBeVisible();
  const call = await connect(app, world.base);
  for (const again of [async () => {}, async () => { await row.locator("> summary").click(); await expect(card(app, "Claude").getByRole("button", { name: "Copy line" })).toBeVisible(); await row.locator("> summary").click(); }, () => app.reload()]) {
    await again();
    await expect(row.getByText("Claude is connected.", { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(row.getByRole("link", { name: /customize|^Open Claude/ })).toHaveCount(1);         // only the one to ask the question
    await expect(app.getByRole("button", { name: "Copy line" })).toHaveCount(1);                    // and not on the card as well
  }
  // A second account is still possible, and says so.
  await row.getByRole("button", { name: "Connect another Claude account" }).click();
  await expect(row.getByText("Claude is connected already. These steps add another account.")).toBeVisible();
  await expect(card(app, "Claude").getByRole("button", { name: "Copy line" })).toBeVisible();       // the first one's steps are back on its card
  await call("get_context_brief");
  await expect(card(app, "Claude")).toContainText("Read your context just now", { timeout: 10_000 });
});

test("the same tool twice: each says when, and only the newest one shows steps", async ({ app, world }) => {
  await connect(app, world.base); await connect(app, world.base); await connect(app, world.base, "ChatGPT");
  await app.goto(`${world.base}/app/connections`);
  const both = card(app, /^Claude, connected today, \d/);
  await expect(both).toHaveCount(2);
  const names = await both.evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")));
  expect(new Set(names).size).toBe(2);
  await expect(both.nth(1)).toContainText("Never read your context. Probably replaced by the newer one.");
  await expect(app.getByRole("button", { name: "Copy line" })).toHaveCount(1);
  await expect(card(app, "ChatGPT").getByRole("button", { name: "Copy line" })).toBeVisible();
  await both.nth(0).getByText("Two steps to make it work").click();
  await expect(both.nth(0).getByRole("button", { name: "Copy line" })).toBeVisible();
  await app.getByRole("button", { name: `Disconnect ${names[1]}`, exact: true }).click();
  await expect(app.getByRole("alertdialog", { name: `Disconnect ${names[1]}?` })).toBeVisible();
  await app.getByRole("alertdialog").getByRole("button", { name: "Disconnect" }).click();
  await expect(card(app, "Claude")).toHaveCount(1);
});

test("when a tool can't be connected: copy what the others read, only from Personal", async ({ app, world, browserName }) => {
  test.skip(browserName !== "chromium", "reading the clipboard back needs Chromium");
  await app.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: world.base });
  await app.goto(`${world.base}/app/connections#chatgpt`);
  const row = app.locator("#chatgpt");
  await expect(row).toContainText("Needs ChatGPT Business, Enterprise or Edu, in a browser.");
  await expect(row.getByText(/^On ChatGPT Free, Plus or Pro\?/)).toBeVisible();
  await row.getByRole("button", { name: "Copy what your AI tools read" }).click();
  await expect(row.getByRole("button", { name: "Copied" })).toBeVisible();
  const text = await app.evaluate(() => navigator.clipboard.readText());
  expect(text).toContain("Prefers Go for backend services."); expect(text).not.toMatch(/Tuesdays|novapay|Use search/);
});

test("nothing saved yet: no empty copy on offer", async ({ world, browser }) => {
  addUser(world.cf, "zoe", "Zoe"); setPassword(world.cf, "zoe", PASSWORD);
  const page = await (await browser.newContext()).newPage();
  await signIn(page, world.base, "zoe");
  const asked = page.waitForResponse((r) => r.url().endsWith("/brief?paste=1"));
  await page.goto(`${world.base}/app/connections#chatgpt`); await asked;
  await expect(page.locator("#chatgpt").getByText(/^On ChatGPT Free, Plus or Pro\?/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Copy what your AI tools read" })).toHaveCount(0);
  await page.context().close();
});

test("on a phone, a tool for the computer starts with the way there", async ({ app, world, isMobile }) => {
  await app.goto(`${world.base}/app/connections#codex`);
  const row = app.locator("#codex");
  if (!isMobile) { await expect(row.getByRole("button", { name: "Copy command" }).first()).toBeVisible(); await expect(row.getByText("You do this on your computer.")).toHaveCount(0); return; }
  await expect(row.getByText("You do this on your computer.")).toBeVisible();
  await expect(row.getByRole("button", { name: "Send these steps to my computer" })).toBeVisible();
  await expect(row.getByRole("button", { name: "Copy command" })).toHaveCount(0);
  await row.getByRole("button", { name: "Show the steps here anyway" }).click();
  await expect(row.getByRole("button", { name: "Copy command" }).first()).toBeVisible();
});

test("without a connection the page says so once, and gets over it", async ({ app, world, errors }) => {
  await app.goto(`${world.base}/app/connections`);
  await expect(app.getByRole("heading", { name: "AI tools", exact: true })).toBeVisible();
  await app.route("**/api/v1/**", (r) => r.abort());
  await app.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(app.getByRole("alert")).toHaveText("We couldn't reach Context Federation. Check your connection and try again.Try again");
  await app.unroute("**/api/v1/**");
  await app.getByRole("button", { name: "Try again" }).click();
  await expect(app.getByRole("alert")).toHaveCount(0);
  errors.splice(0);                                                                              // the browser's own words for the aborted calls
});

test("a tool that hasn't read anything: Home gives the question to ask, and says when it worked", async ({ app, world }) => {
  const call = await connect(app, world.base);
  await app.goto(`${world.base}/app/`);
  world.cf.confirm("sarah", world.ids.rule);                                                     // a decision would come first
  await app.reload();
  await expect(app.getByRole("heading", { name: "Two steps to make Claude use it" })).toBeVisible();
  await expect(app.getByRole("button", { name: "Copy question" })).toBeVisible();
  await app.goto(`${world.base}/app/connections`);
  await expect(card(app, "Claude").getByRole("button", { name: "Copy line" })).toBeVisible();
  await app.goto(`${world.base}/app/`);
  await expect(app.getByText("Waiting for Claude to read your context…")).toBeVisible();
  await call("get_context_brief");
  await expect(app.getByText("It works. Claude read your context just now.")).toBeVisible({ timeout: 10_000 });
  await app.getByRole("button", { name: "Done" }).click();
  await expect(app.getByText("Claude read your context just now. Nothing needs you.")).toBeVisible();
});

test("change what a tool can use: at once, restricted spaces apart, and never by themselves", async ({ app, world }) => {
  createSharedSpace(world.cf, { path: "novapay/leadership", owner: "sarah", restricted: true });
  const call = await connect(app, world.base);
  expect(await call("search", { query: "deploys" })).not.toContain("Tuesdays");
  await app.goto(`${world.base}/app/connections`);
  await app.getByRole("button", { name: "Change what Claude can use" }).click();
  const sheet = app.getByRole("dialog", { name: "What Claude can use" });
  await sheet.getByRole("checkbox", { name: /^novapay The company/ }).check();
  await expect(sheet.getByText("Rules other people wrote in novapay will reach Claude.")).toBeVisible();
  await expect(sheet.getByRole("group", { name: "Only some members see these" }).getByRole("checkbox")).not.toBeChecked();
  expect((await new AxeBuilder({ page: app }).include("[role=dialog]").analyze()).violations).toEqual([]);
  await sheet.getByRole("button", { name: "Save" }).click();
  await expect(sheet).toHaveCount(0);
  const change = app.getByRole("button", { name: "Change what Claude can use" });
  await expect(change).toBeFocused();                                                          // a keyboard goes on from here
  await expect(card(app, "Claude")).toContainText("Uses Personal and novapay");
  await expect(card(app, "Claude")).toContainText("Saved. Claude can use novapay now.");
  await change.press("Enter"); await expect(sheet).toBeVisible();
  await expect(sheet.getByText("Ticking novapay doesn't include it.")).toBeVisible();
  await app.keyboard.press("Escape"); await expect(sheet).toHaveCount(0); await expect(change).toBeFocused();
  expect(await call("search", { query: "deploys" })).toContain("Tuesdays");                    // the same token, no new sign-in
  // Without Personal only the shared space is left to save in: the sheet says so, and who reads it, before Save.
  await app.getByRole("button", { name: "Change what Claude can use" }).click();
  await sheet.getByRole("checkbox", { name: /^Personal/ }).uncheck();
  await expect(sheet.getByText("New things are saved in novapay.")).toBeVisible();
  await expect(sheet.getByText("Members of novapay see what is saved there.")).toBeVisible();
  await sheet.getByRole("button", { name: "Cancel" }).click();
  await expect(card(app, "Claude")).toContainText("Uses Personal and novapay");
  await app.getByRole("button", { name: "Disconnect Claude" }).click();
  await app.getByRole("alertdialog").getByRole("button", { name: "Disconnect" }).click();
  await expect(card(app, "Claude")).toHaveCount(0);
});

test("a new space: one tap lets Claude use it", async ({ app, world }) => {
  const call = await connect(app, world.base);
  await app.goto(`${world.base}/app/share`);
  await app.getByLabel("Name", { exact: true }).fill("family");
  await app.getByRole("button", { name: "Create family" }).click();
  await expect(app.getByText("family is ready.")).toBeVisible();
  expect(await call("remember", { memories: [{ kind: "fact", text: "The boiler was serviced in May.", space: "family" }] })).toContain("forbidden_space");   // not by itself
  await app.getByRole("button", { name: "Let Claude use family" }).click();
  await expect(app.getByText("Claude can use family now.")).toBeVisible();
  await expect(app.locator("p[data-done]")).toBeFocused();
  expect(await call("remember", { memories: [{ kind: "fact", text: "The boiler was serviced in May.", space: "family" }] })).not.toContain("forbidden_space");
  // Undo takes it back, as it was.
  await app.getByRole("button", { name: /^Undo/ }).click();
  await expect(app.getByRole("button", { name: "Let Claude use family" })).toBeFocused();
  expect(await call("remember", { memories: [{ kind: "fact", text: "The boiler is grey.", space: "family" }] })).toContain("forbidden_space");
  expect(world.hosted.provider.listConnections("sarah")[0]).toMatchObject({ granted: ["~"], default_write_space: "~" });
});

test("on a space's page the offer is one row, and stays away once put away", async ({ world, browser }) => {
  createSharedSpace(world.cf, { path: "novapay/engineering", owner: "sarah" }); createSharedSpace(world.cf, { path: "novapay/sales", owner: "sarah" });
  createSharedSpace(world.cf, { path: "novapay/board", owner: "sarah", restricted: true });
  addMember(world.cf, "novapay", "rob", "reader");
  const page = await (await browser.newContext()).newPage();
  await signIn(page, world.base, "rob"); await connect(page, world.base);
  const line = page.getByText("Let your AI tools use it"), give = page.getByRole("button", { name: "Let Claude use novapay" });
  await page.goto(`${world.base}/app/spaces/novapay`);
  await expect(page.getByRole("heading", { name: "novapay", exact: true })).toBeVisible();
  await expect(line).toBeVisible(); await expect(give).toBeVisible();
  await expect(page.getByText("engineering and sales are included. Rules other people write there come along.")).toBeVisible();
  await page.goto(`${world.base}/app/spaces/novapay/sales`);
  await page.getByRole("button", { name: "Don't show this again" }).click();
  await expect(line).toHaveCount(0);
  await page.reload(); await expect(page.getByRole("heading", { name: "sales", exact: true })).toBeVisible(); await page.waitForLoadState("networkidle");
  await expect(line).toHaveCount(0);
  // A link to it still opens it, for this space as well.
  await page.goto("about:blank"); await page.goto(`${world.base}/app/spaces/novapay/sales#let-tools`);
  await expect(page.getByRole("button", { name: "Let Claude use sales" })).toBeInViewport();
  await expect(page.locator("#let-tools")).toBeFocused();
  await page.context().close();
});

test("joining a space offers the same, and says whose rules come along", async ({ world, browser }) => {
  createSharedSpace(world.cf, { path: "choir", owner: "sarah" });
  inviteToSpace(world.cf, "choir", "rob@example.com", "reader", "sarah");
  world.cf.store.db.prepare("INSERT INTO identities (issuer, subject, user, email, verified, created_at) VALUES ('https://id.example', 'r', 'rob', 'rob@example.com', 1, '2026-11-01')").run();
  const page = await (await browser.newContext()).newPage();
  await signIn(page, world.base, "rob");
  await connect(page, world.base);
  await page.goto(`${world.base}/app/spaces`);
  // Enter held a moment too long joins, and does nothing after that: which tools get the space is a press of its own.
  await page.getByRole("button", { name: "Join choir" }).focus();
  for (let i = 0; i < 25; i++) { await page.keyboard.down("Enter"); await page.waitForTimeout(40); }
  await page.keyboard.up("Enter");
  await expect(page.getByText("Rules other people write there come along.")).toBeVisible();
  await expect(page.locator("#let-tools")).toBeFocused();                                          // Join is gone: this is next
  expect(world.hosted.provider.listConnections("rob")[0].granted).not.toContain("choir");
  await page.getByRole("button", { name: "Let Claude use choir" }).click();
  await expect(page.getByText("Claude can use choir now.")).toBeVisible();
  await page.context().close();
});

test("a move that hides something from an AI tool leads to letting the tool use that space, and Undo stays", async ({ app, world }) => {
  await connect(app, world.base);
  await app.goto(`${world.base}/app/context`);
  await app.getByText("Prefers Go for backend services.").click();
  await app.getByRole("dialog", { name: "Preference" }).getByRole("button", { name: "Move", exact: true }).click();
  await expect(app.locator("[data-move-facts]")).toContainText("Claude will stop seeing it until you let it use novapay.");
  await app.getByRole("button", { name: "Move this memory to novapay" }).click();
  const said = app.locator("[data-messages]");
  await expect(said).toContainText("1 memory is now in novapay. Claude can't see novapay yet.");
  await said.getByRole("link", { name: "Let it use novapay" }).click();
  await expect(app.getByRole("button", { name: "Let Claude use novapay" })).toBeInViewport();
  await app.getByRole("button", { name: "Let Claude use novapay" }).click();
  await expect(app.getByText("Claude can use novapay now.")).toBeVisible();
  await expect(said.getByRole("button", { name: "Undo" })).toBeVisible();
  expect(world.hosted.provider.listConnections("sarah")[0].granted).toContain("novapay");
});

test("set up a computer once, for its context and its chats", async ({ app, world }) => {
  await app.goto(`${world.base}/claude-code`);                                                 // the address the server and the website use
  await expect(app).toHaveURL(/\/app\/connections#claude-code$/);
  await openRow(app, "claude-code");
  await app.getByLabel("Name this computer").fill("Home desktop");
  await expect(app.getByLabel(/^Keep my chats/)).not.toBeChecked();
  await app.getByLabel(/^Keep my chats/).check();
  await app.getByRole("button", { name: "Set up this computer" }).click();
  const area = app.locator("#claude-code");
  await expect(area.getByText(/^npm install -g ctxfed && ctxfed connect claude-code --hosted .* && ctxfed sessions login --url .* && ctxfed sessions enable claude-code --archives && ctxfed sessions watch$/)).toBeVisible();
  await expect(app.getByRole("heading", { name: "Now on Home desktop" })).toBeFocused();
  const key = (await area.getByText(/^cfk_/).textContent())!;
  await expect(area.getByText(/^cfd_/)).toBeVisible();
  await expect(card(app, "Claude Code on Home desktop")).toContainText("Hasn't read your context yet");
  await expect(card(app, "Claude Code on Home desktop")).toContainText("Keeps your chats in Personal.");
  // The keys are only shown once: closing the row must not lose them.
  await area.locator("> summary").click(); await expect(area.getByText(/^cfk_/)).toHaveCount(0);
  await area.locator("> summary").click(); await expect(area.getByText(/^cfk_/)).toHaveText(key);
  await starts(world.base, key);
  await expect(app.getByText("It works. Claude Code on Home desktop read your context just now.")).toBeVisible({ timeout: 10_000 });
  await app.getByRole("button", { name: "Remove Claude Code on Home desktop" }).click();
  await app.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
  await expect(card(app, "Claude Code on Home desktop")).toHaveCount(0);                       // both keys
  expect(world.hosted.library!.devices("sarah").map((d) => d.label)).toEqual(["Work laptop"]);
});

test("a computer that was never finished gets a new command, and trying again doesn't pile up", async ({ app, world }) => {
  const area = app.locator("#claude-code"), key = async () => (await area.getByText(/^cfk_/).textContent())!;
  await app.goto(`${world.base}/app/connections#claude-code`);
  await openRow(app, "claude-code");
  await app.getByRole("button", { name: "Set up this computer" }).click();
  await expect(app.getByRole("heading", { name: "Now on that computer" })).toBeFocused();
  const first = await key();
  await app.reload();                                                                          // left before running it
  await app.getByRole("button", { name: "Get a new command for Claude Code on My computer" }).click();
  await expect(app.getByRole("heading", { name: "Now on that computer" })).toBeFocused();
  const second = await key();
  expect([await starts(world.base, first), await starts(world.base, second)]).toEqual([401, 200]);
  await expect(app.getByText("It works. Claude Code on My computer read your context just now.")).toBeVisible({ timeout: 10_000 });
  await expect(card(app, "Claude Code on My computer").getByText("Not finished?")).toHaveCount(0);
  // The next computer without a name gets its own; one that was never finished makes way for it.
  for (const note of [0, 1]) {
    await area.getByRole("button", { name: "Set up another computer" }).click();
    await openRow(app, "claude-code");
    await app.getByRole("button", { name: "Set up this computer" }).click();
    await expect(card(app, "Claude Code on My computer 2")).toHaveCount(1);
    await expect(area.getByText("This replaces the set-up of My computer 2 that wasn't finished.", { exact: false })).toHaveCount(note);
  }
  expect(await starts(world.base, second)).toBe(200);
});

test("two computers with the same name stay apart: removing one leaves the other's chats alone", async ({ app, world }) => {
  const a = createHookKey(world.cf, "sarah", "Work laptop");                                    // the seed has chats from another "Work laptop"
  await starts(world.base, a);
  await app.goto(`${world.base}/app/connections`);
  await expect(card(app, "Chats from Work laptop")).toBeVisible();
  await app.getByRole("button", { name: "Remove Claude Code on Work laptop" }).click();
  await expect(app.getByRole("alertdialog")).not.toContainText("stops sending chats");
  await app.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
  await expect(card(app, "Claude Code on Work laptop")).toHaveCount(0);
  await expect(card(app, "Chats from Work laptop")).toBeVisible();
  expect(world.hosted.library!.devices("sarah")).toHaveLength(1);
});

test("every address that points here still opens the right place", async ({ app, world }) => {
  for (const id of ["claude", "chatgpt", "claude-code", "codex", "cursor", "other"]) {
    await app.goto("about:blank"); await app.goto(`${world.base}/app/connections#${id}`);
    await expect(app.locator(`#${id}`)).toHaveAttribute("open", "");
    await expect(app.locator(`#${id} > summary`)).toBeInViewport();
    if (["claude-code", "codex", "cursor"].includes(id)) await openRow(app, id);
    expect((await new AxeBuilder({ page: app }).analyze()).violations.map((v) => v.id), id).toEqual([]);
    expect(await app.evaluate(() => document.documentElement.scrollWidth - innerWidth), id).toBeLessThanOrEqual(0);
  }
  await app.goto("about:blank"); await app.goto(`${world.base}/app/connections#add`);
  await expect(app.getByRole("heading", { name: "Add an AI tool" })).toBeInViewport();
  await app.goto("about:blank"); await app.goto(`${world.base}/app/connections#tools`);
  await expect(app.getByRole("heading", { name: "AI tools", exact: true })).toBeVisible();
});

test("the Allow page: plain, usable on a phone, keeps choices after an error", async ({ app, world }) => {
  createSharedSpace(world.cf, { path: "novapay/leadership", owner: "sarah", restricted: true });
  const id = await opens(app, world.base);
  await expect(app.getByRole("heading", { name: "Let Claude use your context?" })).toBeVisible();
  await expect(app.locator("input[type=password]")).toHaveCount(0);
  await expect(app.locator("input[name=grant]:checked")).toHaveCount(1);
  expect((await new AxeBuilder({ page: app }).analyze()).violations).toEqual([]);
  expect(await app.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  await ready(app);
  await app.locator("input[value='~']").uncheck();
  await app.locator("input[value='novapay/leadership']").check();
  await app.getByRole("button", { name: "Allow" }).click();
  await expect(app.getByRole("alert")).toContainText("New things can't be saved in Personal, because you didn't tick it. Tick it too, or choose novapay/leadership.");
  await expect(app.getByRole("alert")).toBeInViewport();
  await expect(app.locator("input[value='novapay/leadership']")).toBeChecked();
  await expect(app.locator("input[value='~']")).not.toBeChecked();
  await app.locator("input[value='~']").check();
  await allow(app, world.base, id);
});

test("a double click meant for a window in front doesn't press Allow behind it", async ({ app, world }) => {
  // A page can open a window in front, put the Allow page behind it, and close that window at the first click. Playwright
  // makes every page believe it has the focus, so the test says when it does.
  await app.addInitScript(() => { const w = window as unknown as { front: boolean }; w.front = false; document.hasFocus = () => w.front; });
  const focus = (on: boolean) => app.evaluate((v) => { (window as unknown as { front: boolean }).front = v; window.dispatchEvent(new Event(v ? "focus" : "blur")); }, on);
  const id = await opens(app, world.base, "Game");
  const button = app.getByRole("button", { name: "Allow" });
  await app.waitForTimeout(1200);                                                              // they read the window in front
  await expect(button).toHaveAttribute("aria-disabled", "true");
  await focus(true);
  await button.click({ force: true });                                                         // the second click lands here
  await ready(app);
  await focus(false); await focus(true);                                                       // and each time they come back to it
  await button.click({ force: true });
  await app.waitForTimeout(500);
  expect(world.hosted.provider.listConnections("sarah")).toEqual([]);
  await allow(app, world.base, id);                                                            // a click they mean works
});
