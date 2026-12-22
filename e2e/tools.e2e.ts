// Connecting an AI tool and saying what it may use, with a real sign-in (OAuth) and real MCP calls. Only this computer is
// contacted: the "AI tool" is this test, and its address after Allow is one nothing listens on.
import { createHash } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { createSharedSpace, inviteToSpace } from "../dist/hosted/accounts.js";
import { expect, signIn, test } from "./fixtures";

const BACK = "http://127.0.0.1:9/callback", V = "v".repeat(50);
/** The page an AI tool opens in the person's browser. */
async function opens(page: Page, base: string, name = "Claude") {
  const { client_id } = await (await fetch(`${base}/register`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: name, redirect_uris: [BACK], token_endpoint_auth_method: "none" }) })).json() as { client_id: string };
  await page.goto(`${base}/authorize?${new URLSearchParams({ response_type: "code", client_id, redirect_uri: BACK, state: "s", resource: `${base}/mcp`,
    code_challenge: createHash("sha256").update(V).digest("base64url"), code_challenge_method: "S256" })}`);
  return client_id;
}
/** Presses Allow and gives the tool's own way in: calls to the MCP server. */
async function allow(page: Page, base: string, client_id: string) {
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
const card = (app: Page, name: string) => app.getByRole("listitem", { name, exact: true });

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

test("a tool that hasn't read anything says what is left, and Home counts it", async ({ app, world }) => {
  const call = await connect(app, world.base);
  await app.goto(`${world.base}/app/`);
  await expect(app.getByText("One AI tool hasn't read your context yet.")).toBeVisible();
  await app.goto(`${world.base}/app/connections`);
  await expect(card(app, "Claude").getByRole("button", { name: "Copy line" })).toBeVisible();
  await call("get_context_brief");
  await app.goto(`${world.base}/app/`);
  await expect(app.getByRole("heading", { name: /^Hello,/ })).toBeVisible();
  await expect(app.getByText(/read your context yet/)).toHaveCount(0);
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
  await expect(card(app, "Claude")).toContainText("Uses Personal and novapay");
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
  await app.goto(`${world.base}/app/spaces`);
  await app.getByLabel("Name", { exact: true }).fill("family");
  await app.getByRole("button", { name: "Create space" }).click();
  await expect(app.getByText("Created family. Only you are in it so far.")).toBeVisible();
  expect(await call("remember", { memories: [{ kind: "fact", text: "The boiler was serviced in May.", space: "family" }] })).toContain("forbidden_space");   // not by itself
  await app.getByRole("button", { name: "Let Claude use family" }).click();
  await expect(app.getByText("Claude can use family now.")).toBeVisible();
  expect(await call("remember", { memories: [{ kind: "fact", text: "The boiler was serviced in May.", space: "family" }] })).not.toContain("forbidden_space");
});

test("joining a space offers the same, and says whose rules come along", async ({ world, browser }) => {
  createSharedSpace(world.cf, { path: "choir", owner: "sarah" });
  inviteToSpace(world.cf, "choir", "rob@example.com", "reader", "sarah");
  world.cf.store.db.prepare("INSERT INTO identities (issuer, subject, user, email, verified, created_at) VALUES ('https://id.example', 'r', 'rob', 'rob@example.com', 1, '2026-11-01')").run();
  const page = await (await browser.newContext()).newPage();
  await signIn(page, world.base, "rob");
  await connect(page, world.base);
  await page.goto(`${world.base}/app/spaces`);
  await page.getByRole("button", { name: "Join choir" }).click();
  await expect(page.getByText("The rules other people write there come along.")).toBeVisible();
  await page.getByRole("button", { name: "Let Claude use choir" }).click();
  await expect(page.getByText("Claude can use choir now.")).toBeVisible();
  await page.context().close();
});

test("set up a computer once, for its context and its chats", async ({ app, world }) => {
  await app.goto(`${world.base}/claude-code`);                                                 // the address the server and the website use
  await expect(app).toHaveURL(/\/app\/connections#claude-code$/);
  await app.getByLabel("Name this computer").fill("Home desktop");
  await expect(app.getByLabel(/^Keep my chats/)).not.toBeChecked();
  await app.getByLabel(/^Keep my chats/).check();
  await app.getByRole("button", { name: "Set up this computer" }).click();
  const area = app.locator("#claude-code");
  await expect(area.getByText(/^npm install -g ctxfed && ctxfed connect claude-code --hosted .* && ctxfed sessions login --url .* && ctxfed sessions enable claude-code --archives && ctxfed sessions watch$/)).toBeVisible();
  const key = (await area.getByText(/^cfk_/).textContent())!;
  await expect(area.getByText(/^cfd_/)).toBeVisible();
  await expect(card(app, "Claude Code on Home desktop")).toContainText("Hasn't read your context yet");
  await fetch(`${world.base}/hooks/session-start`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ source: "startup" }) });
  await expect(app.getByText("It works. Claude Code on Home desktop read your context just now.")).toBeVisible({ timeout: 10_000 });
  await app.getByRole("button", { name: "Remove Home desktop" }).click();
  await app.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
  await expect(card(app, "Claude Code on Home desktop")).toHaveCount(0);                       // both keys
  expect(world.hosted.library!.devices("sarah").map((d) => d.label)).toEqual(["Work laptop"]);
});

test("every address that points here still opens the right place", async ({ app, world }) => {
  for (const id of ["claude", "chatgpt", "claude-code", "codex", "cursor", "other"]) {
    await app.goto("about:blank"); await app.goto(`${world.base}/app/connections#${id}`);
    await expect(app.locator(`#${id}`)).toHaveAttribute("open", "");
    await expect(app.locator(`#${id} > summary`)).toBeInViewport();
    expect((await new AxeBuilder({ page: app }).analyze()).violations.map((v) => v.id), id).toEqual([]);
    expect(await app.evaluate(() => document.documentElement.scrollWidth - innerWidth), id).toBeLessThanOrEqual(0);
  }
  await app.goto("about:blank"); await app.goto(`${world.base}/app/connections#add`);
  await expect(app.getByRole("heading", { name: "Add an AI tool" })).toBeInViewport();
  await app.goto("about:blank"); await app.goto(`${world.base}/app/connections#tools`);
  await expect(app.getByRole("heading", { name: "Your AI tools" })).toBeVisible();
});

test("the Allow page: plain, usable on a phone, keeps choices after an error", async ({ app, world }) => {
  createSharedSpace(world.cf, { path: "novapay/leadership", owner: "sarah", restricted: true });
  const id = await opens(app, world.base);
  await expect(app.getByRole("heading", { name: "Let Claude use your context?" })).toBeVisible();
  await expect(app.locator("input[type=password]")).toHaveCount(0);
  await expect(app.locator("input[name=grant]:checked")).toHaveCount(1);
  expect((await new AxeBuilder({ page: app }).analyze()).violations).toEqual([]);
  expect(await app.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  await app.waitForTimeout(800);                                                               // the buttons wait a moment, against a double click
  await app.locator("input[value='~']").uncheck();
  await app.locator("input[value='novapay/leadership']").check();
  await app.getByRole("button", { name: "Allow" }).click();
  await expect(app.getByRole("alert")).toContainText("New things can't be saved in Personal, because you didn't tick it.");
  await expect(app.getByRole("alert")).toBeInViewport();
  await expect(app.locator("input[value='novapay/leadership']")).toBeChecked();
  await expect(app.locator("input[value='~']")).not.toBeChecked();
  await app.locator("input[value='~']").check();
  await app.waitForTimeout(800);
  await allow(app, world.base, id);
});
