// The menu got shorter and pages got new names. Every address from before still opens its page: bookmarks, links in
// emails and on the website, what AI tools were told, and the way back from a payment.
import { expect, signIn, startWorld, test } from "./fixtures";

const OLD: [from: string, heading: string | RegExp, at?: RegExp][] = [
  ["/app/", "Hello, Sarah"], ["/app/?focus=space%3Anovapay", "Hello, Sarah", /focus=space%3Anovapay$/],
  ["/app/context", "Context"], ["/app/context?about=ent_gone", "Context"], ["/app/map", "Map"], ["/app/map?space=novapay", "Map"],
  ["/app/timeline", "History"], ["/app/timeline?space=novapay", "History"],
  ["/app/review", "Needs you"], ["/app/skills", "Skills"],
  ["/app/chats", "Chats"], ["/app/knowledge", "Documents"], ["/app/knowledge?space=novapay", "Documents"],
  ["/app/connections", "AI tools"], ["/app/connections#claude-code", "AI tools"], ["/app/connections#claude", "AI tools"], ["/app/connections#add", "AI tools"],
  ["/app/spaces", "Spaces"], ["/app/spaces/novapay", "novapay"], ["/app/spaces/~", "Context", /\/context\?space=(~|%7E)$/], ["/app/setup/company", /Share/, /\/share$/],
  ["/app/settings", "Settings"], ["/app/settings#import", "Bring things in", /\/settings\/import$/], ["/app/settings#files", "Bring things in", /\/settings\/import#files$/],
  ["/app/settings#delete", "Delete account", /\/settings\/delete$/], ["/app/settings#plan", "Plan and people", /\/billing$/],
  ["/app/settings/import#files", "Bring things in"], ["/app/chats#import", "Chats"],
  ["/app/billing", "Plan and people"], ["/app/billing?upgraded=1", "Plan and people"], ["/app/billing#plans", "Plan and people"], ["/app/team", "Plan and people", /\/billing#people$/], ["/app/admin", "Admin"],
  // The server's own addresses, from before there was an app.
  ["/review", "Needs you", /\/app\/review$/], ["/graph", "Map", /\/app\/map$/], ["/spaces", "Spaces", /\/app\/spaces$/], ["/data", "Settings", /\/app\/settings$/],
  ["/claude-code", "AI tools", /\/app\/connections#claude-code$/], ["/claude-code/keys/revoke", "AI tools", /#claude-code$/], ["/account", "AI tools", /\/app\/connections$/], ["/admin", "Admin", /\/app\/admin$/],
];

test("every address from before the new menu opens its page", async ({ page, errors }) => {
  test.setTimeout(90_000);
  void errors;
  // A product's pages too: it adds them with features, and sends its own old addresses into the app.
  const w = await startWorld({ appFeatures: ["plan", "team", "assistant"], movedPages: { "/account": "/app/connections", "/admin": "/app/admin" }, appApi: (r: import("express").Router) => {
    r.get("/assistant/status", (_q, s) => { s.json({ enabled: false }); });
    r.get("/plan/invoices", (_q, s) => { s.json({ invoices: [] }); });
    r.get("/plan", (_q, s) => { s.status(404).json({ error: "The plan isn't available right now." }); });
    r.get("/team", (_q, s) => { s.json({ role: null }); });
  } });
  try {
    await signIn(page, w.base);
    for (const [from, heading, at] of OLD) {
      await page.goto("about:blank"); await page.goto(w.base + from);
      await expect(page.getByRole("heading", { level: 1 }).first(), from).toHaveText(heading);
      if (at) await expect(page, from).toHaveURL(at);
    }
    const chat = await (await page.request.get(`${w.base}/api/v1/sessions`)).json() as { sessions: { id: string }[] };
    await page.goto(`${w.base}/app/sessions/${chat.sessions[0].id}`);
    await expect(page.getByRole("dialog").getByText("Fix the login bug in auth.ts").first()).toBeVisible();
    const doc = w.cf.knowledge.documents(w.cf.store.spaces().map((s) => s.id))[0];
    await page.goto(`${w.base}/app/knowledge/${doc.id}?space=novapay#c2`);
    await expect(page.getByRole("dialog").getByText(/redeploy the previous image tag/)).toBeVisible();
    // What a product adds is one tap from Settings.
    await page.goto(`${w.base}/app/settings`);
    for (const name of ["Plan and people", "Admin"]) await expect(page.getByRole("main").getByRole("link", { name: new RegExp(`^${name}`) })).toBeVisible();
  } finally { w.server.close(); }
});
