// Shared setup for the browser tests: every test gets its own server with its own in-memory database, seeded with
// the same realistic context, and a page that's already signed in. Nothing is shared between tests.
import AxeBuilder from "@axe-core/playwright";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test as base, expect, type Page } from "@playwright/test";
import { CF } from "../dist/cf.js";
import { addMember, addUser, createSharedSpace, setPassword } from "../dist/hosted/accounts.js";
import { createHostedApp } from "../dist/hosted/server.js";
import { readClaudeCode } from "../dist/library/readers/claude-code.js";
import { fileURLToPath } from "node:url";

export const PASSWORD = "correct horse battery staple";
// A fixed "now" for data, so screenshots don't change from day to day.
export const T0 = "2026-11-20T09:00:00.000Z";

const agent = (user: string, granted = ["~"]) => ({ user, granted, default_write_space: granted[0], elicitation: false, trusted_for_rules: false, client: "https://claude.ai/x" });

export interface World { base: string; cf: CF; ids: Record<string, string>; server: Server; hosted: ReturnType<typeof createHostedApp> }

/** Sarah's context: people, projects, every kind of memory, a proposed rule, likely duplicates, an ended item, a shared space. */
export async function seed(cf: CF): Promise<Record<string, string>> {
  addUser(cf, "sarah", "Sarah Chen"); setPassword(cf, "sarah", PASSWORD);
  addUser(cf, "rob", "Rob Diaz"); setPassword(cf, "rob", PASSWORD);
  createSharedSpace(cf, { path: "novapay", owner: "sarah", description: "The company" });
  addMember(cf, "novapay", "rob", "editor");
  const r = await cf.callTool(agent("sarah", ["~", "novapay"]), "remember", {
    entities: [
      { handle: "apollo", type: "project", label: "Apollo", description: "Payments rewrite" },
      { handle: "ana", type: "person", label: "Ana Popescu", description: "My sister" },
      { handle: "dad", type: "person", label: "Mihai", description: "My father" },
      { handle: "kitchen", type: "project", label: "Kitchen renovation" },
      { handle: "aats", type: "organization", label: "AATS" },
      { handle: "liga", type: "organization", label: "Asociatia Artistilor Tineri in Strainatate", distinct: true },
      { handle: "cph", type: "place", label: "Oslo" },
      { handle: "pg", type: "tool", label: "PostgreSQL", aliases: ["Postgres"] },
    ],
    links: [{ from: "ana", type: "sibling_of", to: "me" }, { from: "dad", type: "parent_of", to: "me" }, { from: "apollo", type: "uses", to: "pg" }],
    memories: [
      { handle: "status", kind: "status", text: "Apollo launches in March.", about: ["apollo"] },
      { handle: "go", kind: "preference", text: "Prefers Go for backend services." },
      { handle: "rule", kind: "rule", text: "Always answer in British English." },
      { handle: "veg", kind: "preference", text: "Vegetarian; doesn't eat fish either." },
      { handle: "pg", kind: "decision", text: "Apollo uses PostgreSQL for invoices because they need transactions.", about: ["apollo"] },
      { handle: "ana_job", kind: "fact", text: "Ana works as a pediatric nurse in Gdańsk.", about: ["ana"] },
      { handle: "gift1", kind: "fact", text: "Christmas gift idea for Dad: a fly-fishing reel.", about: ["dad"] },
      { handle: "gift2", kind: "fact", text: "Gift idea for Dad for Christmas: fly-fishing reel", about: ["dad"] },
      { handle: "kitchen_s", kind: "status", text: "Kitchen: cabinets ordered, installation planned for February.", about: ["kitchen"] },
      { handle: "handoff", kind: "handoff", text: "Next: finish the invoice migration, then load-test.", about: ["apollo"] },
      { handle: "cph_f", kind: "fact", text: "Lives in Grünerløkka, Oslo.", about: ["cph"] },
      { handle: "team", kind: "decision", text: "Deploys go out Tuesdays and Thursdays only.", space: "novapay" },
      { handle: "old", kind: "fact", text: "Worked at Northwind Telecom before NovaPay." },
    ],
  });
  const ids: Record<string, string> = {};
  for (const c of (r.structuredContent as { created: { handle?: string; id: string }[] }).created) if (c.handle) ids[c.handle] = c.id;
  await cf.callTool(agent("sarah"), "forget", { ref: ids.old, mode: "end" });
  // Fixed timestamps: one item an hour apart, ending at T0.
  const all = cf.store.memories(cf.store.spaces().map((s) => s.id));
  all.forEach((m, i) => {
    const at = new Date(Date.parse(T0) - (all.length - i) * 3600_000).toISOString();
    cf.store.put("memory", { ...m, created_at: at, updated_at: at, ...(m.valid_to ? { valid_to: T0 } : {}) });
  });
  // One document in the shared space's knowledge library.
  const novapay = cf.store.spaces().find((s) => s.slug === "novapay" && !s.parent)!.id;
  await cf.knowledge.sync(cf.knowledge.uploadSource(novapay, "sarah").id, [{ item_id: "runbooks/deploy.md", title: "Deployment runbook", mime: "text/markdown",
    text: "# Deployment runbook\n\n## Releases\n\nDeploys go out on Tuesdays and Thursdays, once the release checklist is green.\n\n## Rollback\n\nTo roll back, redeploy the previous image tag and tell the on-call channel.\n" }], { by: "sarah" });
  for (const e of cf.store.entities(cf.store.spaces().map((s) => s.id))) cf.store.put("entity", { ...e, created_at: "2026-11-01T09:00:00.000Z", updated_at: "2026-11-01T09:00:00.000Z" });
  return ids;
}

export async function startWorld(opts: Record<string, unknown> = {}): Promise<World> {
  const cf = new CF();
  const ids = await seed(cf);
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const hosted = createHostedApp(cf, { baseUrl: new URL(base), purge: false, appIsAdmin: (u: string) => u === "sarah", ...opts });
  hosted.finish();
  server.on("request", hosted.app);
  // One Claude Code session in the chat library, from a laptop.
  const lib = hosted.library!;
  const dev = lib.deviceForKey(lib.createDevice("sarah", "Work laptop").key)!;
  const s = readClaudeCode(fileURLToPath(new URL("../test/fixtures/library/claude-session.jsonl", import.meta.url)))!;
  lib.sync(dev, { sessions: [{ index: s.index, entries: s.entries, head: s.head }] });
  return { base, cf, ids, server, hosted };
}

/** An AI tool this person connected with `granted`; `read` minutes ago it read their context, if at all. */
export function connect(w: World, user: string, name: string, granted = ["~"], read?: number): string {
  const client_id = `https://${name.toLowerCase().replace(/\W/g, "")}.example/client`;
  w.hosted.provider.approve({ id: `txn-${user}-${name}`, client_id, client_name: name, user, params: { codeChallenge: "x", redirectUri: "http://127.0.0.1:9/cb" } } as never, granted, "~", "http://127.0.0.1:1/");
  const id = w.hosted.provider.listConnections(user).find((c) => c.client_name === name)!.id;
  if (read !== undefined) w.cf.store.db.prepare("UPDATE oauth_connections SET last_read_at = ? WHERE id = ?").run(new Date(Date.now() - read * 60_000).toISOString(), id);
  return id;
}

/** Two more people: Nina, who just signed up, and Omar, who has context of his own and shares nothing. */
export async function others(w: World) {
  addUser(w.cf, "nina", "Nina Berg"); setPassword(w.cf, "nina", PASSWORD);
  addUser(w.cf, "omar", "Omar Haddad"); setPassword(w.cf, "omar", PASSWORD);
  await w.cf.callTool({ ...agent("omar"), trusted_for_rules: true, client: "web" }, "remember", {
    entities: [{ handle: "book", type: "project", label: "Cookbook" }, { handle: "lena", type: "person", label: "Lena" }],
    memories: [{ kind: "rule", text: "Use metric units." }, { kind: "preference", text: "Prefers short answers." }, { kind: "status", text: "Cookbook: the soup chapter is done.", about: ["book"] }] });
  connect(w, "omar", "Claude", ["~"], 5);
}

export async function signIn(page: Page, base: string, user = "sarah") {
  await page.goto(`${base}/`);
  await page.fill("input[name=user]", user);
  await page.fill("input[name=password]", PASSWORD);
  await page.click("button[type=submit]");
  await page.waitForURL(/\/app\/$/);
  await page.getByRole("heading", { name: /^Hello,/ }).waitFor();     // the app has rendered
}

// Not errors: expected 4xx answers, and WebKit's wording for a fetch cancelled by leaving the page.
const IGNORED = /Failed to load resource: the server responded with a status of 4\d\d|Fetch API cannot load .* due to access control checks/;

/** Collects browser errors; tests fail if any happened. */
export const test = base.extend<{ world: World; app: Page; errors: string[] }>({
  world: async ({}, use) => { const w = await startWorld(); await use(w); w.server.close(); },
  errors: async ({ page }, use) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    page.on("console", (m) => { if (m.type() === "error" && !IGNORED.test(m.text())) errors.push(m.text()); });
    await use(errors);
    expect(errors, "browser errors").toEqual([]);
  },
  app: async ({ page, world, errors }, use) => { void errors; await signIn(page, world.base); await use(page); },
});
export { expect };

/** What a browser itself notes when there is no connection; WebKit has its own words for it. */
export const OFFLINE = /ERR_INTERNET_DISCONNECTED|WebKit encountered an internal error/;

/** Lets a test read what was copied. WebKit has no permission for it, so there the page's own copy call is remembered. */
export async function copying(page: Page): Promise<() => Promise<string>> {
  if (page.context().browser()!.browserType().name() === "chromium") {
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    return () => page.evaluate(() => navigator.clipboard.readText());
  }
  await page.addInitScript(() => { Object.defineProperty(navigator, "clipboard", { configurable: true,
    value: { writeText: async (x: string) => { (window as unknown as { copied: string }).copied = x; } } }); });
  return () => page.evaluate(() => (window as unknown as { copied?: string }).copied ?? "");
}

/** What axe calls serious or worse on this page, as it is now. */
export async function seriousProblems(page: Page): Promise<string[]> {
  const r = await new AxeBuilder({ page }).disableRules(["region"]).analyze();
  return r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.help} (${v.nodes.length}× e.g. ${v.nodes[0]?.target})`);
}

/** Fields a phone zooms into, and things too small to tap. */
export function touchProblems(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out: string[] = [];
    const visible = (el: Element) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden"; };
    // iOS zooms into fields under 16px.
    for (const el of document.querySelectorAll("input:not([type=hidden]):not([type=checkbox]):not([type=radio]), select, textarea"))
      if (visible(el) && parseFloat(getComputedStyle(el).fontSize) < 16) out.push(`field under 16px: ${(el as HTMLInputElement).name || el.id || el.outerHTML.slice(0, 60)}`);
    // Tap targets of at least 44×44 (WCAG 2.5.5); inline links in text are exempt.
    for (const el of document.querySelectorAll("button, [role=button], summary, select, a.inline-flex, nav a")) {
      if (!visible(el) || el.closest("[data-canvas]") || el.closest("canvas")) continue;
      const r = el.getBoundingClientRect();
      if (r.height < 43.5 || r.width < 43.5) out.push(`tap target ${Math.round(r.width)}×${Math.round(r.height)}: ${(el.textContent || el.getAttribute("aria-label") || el.tagName).trim().slice(0, 40)}`);
    }
    return out;
  });
}

/** Both, and no sideways scrolling: for a page, sheet or step that isn't in PAGES. */
export async function expectUsable(page: Page, phone: boolean) {
  await page.waitForTimeout(350);                      // a sheet that is still sliding in has no colours to judge
  expect(await seriousProblems(page)).toEqual([]);
  expect(await page.evaluate(() => document.scrollingElement!.scrollWidth - window.innerWidth), "horizontal scroll").toBeLessThanOrEqual(0);
  if (phone) expect(await touchProblems(page)).toEqual([]);
}

/** The app's pages, for visual, accessibility and layout sweeps. */
export const PAGES = [
  { name: "home", path: "/app/", ready: "Hello, Sarah" },
  { name: "context", path: "/app/context", ready: "Prefers Go for backend services." },
  { name: "map", path: "/app/map", ready: null },
  { name: "timeline", path: "/app/timeline", ready: "History" },
  { name: "review", path: "/app/review", ready: "Always answer in British English." },
  { name: "connections", path: "/app/connections", ready: "AI tools" },
  { name: "spaces", path: "/app/spaces", ready: "novapay" },
  { name: "space-overview", path: "/app/spaces/novapay", ready: "What it knows" },
  { name: "share", path: "/app/share", ready: "Who should be in it?" },
  { name: "settings", path: "/app/settings", ready: "Settings" },
  { name: "settings-import", path: "/app/settings/import", ready: "Bring things in" },
  { name: "settings-delete", path: "/app/settings/delete", ready: "Type" },
  { name: "chats", path: "/app/chats", ready: "Fix the login bug in auth.ts" },
  { name: "knowledge", path: "/app/knowledge?space=novapay", ready: "Deployment runbook" },
  { name: "admin", path: "/app/admin", ready: "Admin" },
  { name: "not-found", path: "/app/nope", ready: null },
] as const;
