// "Plan and people", which a product with plans fills in (here a small pretend one): what a change costs stands there
// before the button, a seat and a space are two choices, and nobody sees parts that aren't for them.
import type { Router } from "express";
import type { Page } from "@playwright/test";
import { expect, expectUsable, signIn, startWorld, test } from "./fixtures";

type Person = { label: string | null; email: string; seat: "yes" | "unpaid" | null; spaces: { path: string; name: string; waiting: boolean }[] };
const AT = "2027-01-05T00:00:00.000Z";
const sub = (seats: number, amount: number, label: string) => ({ label, renews_at: AT, ends_at: null, seats, amount, currency: "usd", tax_included: false });
const plans = (buy: boolean) => [["free", "Free"], ["personal", "Personal"], ["team", "Team"]].map(([id, label]) => ({ id, label, price: "$1", features: ["More room", "No documents"], current: id === "free", purchasable: buy && id !== "free" }));

/** kind: whose page. `free`: seats nobody has. */
async function shop(kind: "team" | "free" | "free-nothing-sold" | "member", seats = 3) {
  const state = { seats, charged: 0, fail: "" as "" | "card" | "price", wait: 0, calls: [] as { what: string; body: any }[],
    people: [{ label: "Rob Diaz", email: "rob@example.com", seat: null, spaces: [{ path: "novapay", name: "NovaPay", waiting: false }] }, { label: null, email: "ana@example.com", seat: "yes", spaces: [] }] as Person[] };
  const used = () => 1 + state.people.filter((p) => p.seat).length;
  const quote = (n: number) => ({ at: 1, now: (n - state.seats) * 467, monthly: n * 1000, currency: "usd", tax_included: false, next: AT, seats: n, plan: "team" });
  const w = await startWorld({ appFeatures: ["plan", "team"], appPlanFor: () => `Team, ${used()} of ${state.seats} seats used`, appApi: (r: Router) => {
    const body = async (q: any) => { let s = ""; for await (const c of q) s += c; return s ? JSON.parse(s) : {}; };
    r.get("/plan/invoices", (_q, s) => { s.json({ invoices: [] }); });
    r.get("/plan/quote", (q, s) => { s.json(quote(Number(q.query.seats))); });
    r.get("/plan", (_q, s) => { s.json({ plan: { id: kind === "team" ? "team" : "free", label: kind === "team" ? "Team" : "Free", commercialUse: true }, status: "active",
      usage: kind === "member" ? [] : [{ label: "Memories, people and projects", used: 950, max: 1000 }, { label: "Shared spaces you own", used: 0, max: 5 }, { label: "AI tools", used: 2, max: null }],
      plans: kind === "member" ? [] : plans(kind === "free"), subscription: kind === "team" ? sub(state.seats, 1000, "Team") : null, billing: { upgrades: [], canManage: kind === "team" }, admin: null, covered_by: kind === "member" ? "Pat Lee" : null }); });
    r.get("/team", (_q, s) => { s.json(kind === "team" ? { role: "owner", seats: state.seats, used: used(), least: 3, seat_price: "$10 a month", seat_gives: "Team limits and documents", people: state.people,
      spaces: [{ path: "novapay", name: "NovaPay", comes_with: null }, { path: "novapay/payments", name: "Payments", comes_with: "novapay" }, { path: "apollo", name: "Apollo", comes_with: null }] } : kind === "member" ? { role: "member", owner: "Pat Lee" } : { role: null }); });
    r.post("/team/people", async (q, s) => { const b = await body(q); state.calls.push({ what: "add", body: b }); if (state.wait) await new Promise((x) => setTimeout(x, state.wait));
      if (state.fail === "card") { s.status(402).json({ error: "invalid_input", message: "The payment didn't go through. Nothing was charged and nothing changed." }); return; }
      if (state.fail === "price") { state.fail = ""; s.status(409).json({ error: "price_changed", message: "The amount has changed since you opened this. Nothing was charged." }); return; }
      if (b.seat && used() >= state.seats) { state.charged += quote(state.seats + 1).now; state.seats++; }
      const p = state.people.find((x) => x.email === b.email) ?? (state.people.push({ label: null, email: b.email, seat: null, spaces: [] }), state.people.at(-1)!);
      if (b.seat) p.seat = "yes"; for (const path of b.spaces) p.spaces.push({ path, name: path === "apollo" ? "Apollo" : "NovaPay", waiting: true });
      s.json({ message: `Added ${b.email}.` }); });
    r.delete("/team/people/:email", (q, s) => { state.calls.push({ what: String(q.query.what), body: q.params.email }); const p = state.people.find((x) => x.email === q.params.email)!;
      if (q.query.what !== "spaces") p.seat = null; if (q.query.what !== "seat") p.spaces = []; state.people = state.people.filter((x) => x.seat || x.spaces.length); s.json({ message: "Done." }); });
    r.put("/team/seats", async (q, s) => { const b = await body(q); state.calls.push({ what: "seats", body: b }); state.charged += b.seen.now; state.seats = b.seats; s.json({ message: `You pay for ${b.seats} seats now.` }); });
    r.post("/plan/checkout", (_q, s) => { state.calls.push({ what: "checkout", body: null }); s.status(409).json({ message: "Couldn't start checkout. Nothing was charged; try again in a minute." }); });
  } });
  return { w, state };
}
const sheet = (p: Page) => p.getByRole("dialog"), row = (p: Page, email: string) => p.locator(`[data-person="${email}"]`), bar = (p: Page) => p.locator("[data-messages]");
const open = async (page: Page, kind: Parameters<typeof shop>[0], seats?: number) => { const s = await shop(kind, seats); await signIn(page, s.w.base); await page.goto(`${s.w.base}/app/billing`); await expect(page.getByRole("heading", { level: 1, name: "Plan and people" })).toBeVisible(); return s; };

test("add someone: a paid seat costs nothing, one more says its price first and pays it once", async ({ page, errors }, info) => {
  void errors;
  const usable = () => expectUsable(page, info.project.name === "phone");
  const { w, state } = await open(page, "team");
  try {
    await expect(page.getByText(/^\$30 a month plus VAT, for 3 seats\. Next payment on /)).toBeVisible();
    await expect(page.getByText("Nearly full")).toBeVisible();
    await expect(page.getByText("AI tools", { exact: true }).and(page.locator("#usage *"))).toHaveCount(0);         // no limit, nothing to say
    await expect(row(page, "rob@example.com")).toContainText("No seat. In NovaPay.");
    await usable();
    // One seat is free: ticked, and nothing to pay. No space is ticked for them.
    await page.getByRole("button", { name: "Add someone" }).click();
    await expect(sheet(page).getByRole("checkbox", { name: /^Uses a seat \(\$10 a month\)/ })).toBeChecked();
    await expect(sheet(page).getByRole("checkbox", { name: "Apollo" })).not.toBeChecked();
    await expect(sheet(page)).toContainText("You pay nothing more.");
    await sheet(page).getByRole("button", { name: "Add", exact: true }).click();
    await expect(sheet(page).getByText("Write their email address first.")).toBeVisible();
    await sheet(page).getByLabel("Their email address").fill("Max <max@example.com>");
    await sheet(page).getByRole("checkbox", { name: "NovaPay" }).check();
    await expect(sheet(page).getByRole("checkbox", { name: /Payments/ })).toBeDisabled();                                // comes with it
    await sheet(page).getByRole("button", { name: "Add", exact: true }).click();
    await expect(bar(page)).toContainText("Added max@example.com.");
    expect(state.calls.at(-1)!.body).toEqual({ email: "max@example.com", seat: true, spaces: ["novapay"] });
    // Nothing was sent, so the next thing to do has the focus.
    await expect(row(page, "max@example.com").getByRole("button", { name: /^Copy invitation/ })).toBeFocused();

    // All seats are used now: off until chosen, then the amount stands above the button and in it.
    await page.getByRole("button", { name: "Add someone" }).click();
    const seat = sheet(page).getByRole("checkbox", { name: /^Uses a seat/ });
    await expect(seat).not.toBeChecked();
    await sheet(page).getByLabel("Their email address").fill("kim@example.com");
    await seat.check();
    await expect(sheet(page)).toContainText("You pay $4.67 now."); await expect(sheet(page)).toContainText(/From .*5.* it is \$40 a month for 4 seats plus VAT\./);
    expect(state.charged).toBe(0); await usable();
    state.wait = 300;
    await sheet(page).getByRole("button", { name: "Pay $4.67 and add them" }).dblclick();
    await expect(bar(page)).toContainText("Added kim@example.com.");
    expect(state.charged).toBe(467); expect(state.calls.filter((c) => c.body?.email === "kim@example.com")).toHaveLength(1);
    expect(state.calls.at(-1)!.body.seen).toMatchObject({ now: 467, seats: 4 });
  } finally { w.server.close(); }
});

test("a payment that fails says nothing was charged and keeps what was typed; a new price is shown before it is paid", async ({ page, errors }) => {
  void errors;
  const { w, state } = await open(page, "team", 2);
  try {
    await page.getByRole("button", { name: "Add someone" }).click();
    await sheet(page).getByLabel("Their email address").fill("kim@example.com"); await sheet(page).getByRole("checkbox", { name: /^Uses a seat/ }).check();
    for (const [fail, says] of [["card", "The payment didn't go through."], ["price", "The amount has changed"]] as const) {
      state.fail = fail;
      await sheet(page).getByRole("button", { name: /^Pay / }).click();
      await expect(sheet(page).getByRole("alert")).toContainText(says);
      await expect(sheet(page).getByLabel("Their email address")).toHaveValue("kim@example.com");
      expect([state.charged, state.people.length]).toEqual([0, 2]);
    }
    await expect(sheet(page)).toContainText("You pay $4.67 now.");
  } finally { w.server.close(); }
});

test("a seat and a space are taken away apart, and fewer seats is one tap further with its price", async ({ page, errors }, info) => {
  void errors;
  const { w, state } = await open(page, "team", 5);
  try {
    await row(page, "rob@example.com").getByRole("button", { name: /^Change/ }).click();
    await page.getByRole("button", { name: "Give a seat or a space" }).click();
    await expect(sheet(page).getByRole("checkbox", { name: /^NovaPay/ })).toBeDisabled();
    await sheet(page).getByRole("checkbox", { name: /^Uses a seat/ }).check(); await sheet(page).getByRole("button", { name: "Add", exact: true }).click();
    await expect(row(page, "rob@example.com")).toContainText("Has a seat. In NovaPay.");
    await row(page, "rob@example.com").getByRole("button", { name: /^Change/ }).click();
    await page.getByRole("button", { name: "Take the seat away…" }).click();
    const ask = page.getByRole("alertdialog");
    await expect(ask).toContainText("It doesn't take them out of NovaPay."); await expect(ask).toContainText("You keep paying for 5 seats until you choose fewer.");
    await expect(ask.getByRole("checkbox")).not.toBeChecked(); await expectUsable(page, info.project.name === "phone");
    await ask.getByRole("button", { name: "Take the seat away" }).click();
    await expect(row(page, "rob@example.com")).toContainText("No seat. In NovaPay.");
    expect(state.calls.at(-1)!.what).toBe("seat");
    await bar(page).getByRole("button", { name: "Pay for fewer seats" }).click();
    await sheet(page).getByRole("button", { name: "One seat fewer" }).click();
    await expect(sheet(page)).toContainText("You pay nothing now."); await expect(sheet(page)).toContainText("$4.67 goes towards your next payments.");
    await expect(sheet(page)).toContainText("$40 a month for 4 seats");
    await sheet(page).getByRole("button", { name: "Change to 4 seats" }).click();
    await expect(page.getByText("2 of 4 seats used")).toBeVisible(); await expect(sheet(page)).toHaveCount(0);      // closing, it hands the focus back
    // Out of the spaces too, when asked for.
    await row(page, "rob@example.com").getByRole("button", { name: /^Change/ }).click();
    await page.getByRole("button", { name: "Take out of your spaces…" }).click(); await ask.getByRole("button", { name: "Take them out" }).click();
    await expect(row(page, "rob@example.com")).toHaveCount(0);
  } finally { w.server.close(); }
});

test("nobody sees parts that aren't for them", async ({ page, errors }, info) => {
  void errors;
  test.setTimeout(60_000);
  const main = page.getByRole("main");
  for (const kind of ["free", "free-nothing-sold", "member"] as const) {
    const { w, state } = await open(page, kind);
    try {
      await expect(main.getByText(/seats used|^People$/)).toHaveCount(0);
      if (kind === "member") { await expect(main.getByText("Team, paid by Pat Lee")).toBeVisible(); await expect(main.getByRole("heading", { level: 2 })).toHaveCount(0); await expect(main.getByRole("button")).toHaveCount(0); }
      if (kind === "free-nothing-sold") { await expect(main.getByText("What you use")).toBeVisible(); await expect(main.getByRole("button")).toHaveCount(0); }
      await expectUsable(page, info.project.name === "phone");
      if (kind === "free") {
        await expect(main.getByText("No documents")).toHaveCount(0);
        await main.getByRole("button", { name: "Get Personal" }).click();
        await expect(bar(page)).toContainText("Nothing was charged"); expect(state.calls).toHaveLength(1);
      }
      await page.goto(`${w.base}/app/team`); await expect(page).toHaveURL(/\/billing#people$/); await page.goto("about:blank");
    } finally { w.server.close(); }
  }
  // A server without plans has no such page and no row.
  const w = await startWorld();
  try { await signIn(page, w.base); await page.goto(`${w.base}/app/settings`); await expect(main.getByRole("link", { name: /Bring things in/ })).toBeVisible(); await expect(main.getByText(/Plan and people|seats/)).toHaveCount(0); } finally { w.server.close(); }
});
