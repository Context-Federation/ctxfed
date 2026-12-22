// The space overview: reached from Spaces and from Home's space switcher, its getting-started checklist ticked from
// real state, the owner's description edit, the map and timeline limited to the space, and a missing space.
import { expect, test } from "./fixtures";

const agent = (user: string, granted: string[]) => ({ user, granted, default_write_space: granted[0], elicitation: false, trusted_for_rules: false, client: "https://claude.ai/x" });

test("opens from Spaces and shows the space at a glance", async ({ app }) => {
  await app.goto(app.url().replace(/\/app\/.*$/, "/app/spaces"));
  await app.getByRole("link", { name: "Open overview" }).filter({ visible: true }).nth(1).click();
  await expect(app).toHaveURL(/\/app\/spaces\/novapay$/);
  await expect(app.getByRole("heading", { level: 1 })).toHaveText("novapay");
  await expect(app.getByText("The company")).toBeVisible();
  await expect(app.getByRole("heading", { name: "Where things stand" })).toBeVisible();
  await expect(app.locator("#standing").getByText("Deploys go out Tuesdays and Thursdays only.")).toBeVisible();
  const members = app.locator("#people");
  await expect(members.getByText("Sarah Chen (you)")).toBeVisible();
  await expect(members.getByText("Rob Diaz")).toBeVisible();
  await expect(app.locator("#knowledge").getByText("Deployment runbook")).toBeVisible();
});

test("ticks the checklist from what is really there, and keyboard users can describe the space", async ({ app, world }) => {
  const sp = world.cf.store.spaces().find((s) => s.slug === "novapay")!;
  world.cf.store.putSpace({ ...sp, description: "" });
  await app.goto(app.url().replace(/\/app\/.*$/, "/app/spaces/novapay"));
  const step = (id: string) => app.locator(`[data-step=${id}]`);
  await expect(app.getByRole("heading", { name: "Get novapay ready" })).toBeVisible();
  await expect(step("describe")).toHaveAttribute("data-done", "false");
  await expect(step("invite")).toHaveAttribute("data-done", "true");
  await expect(step("knowledge")).toHaveAttribute("data-done", "true");
  await expect(step("review")).toHaveAttribute("data-done", "false");

  // The checklist's button opens the description field; Enter saves it.
  await step("describe").getByRole("button", { name: "Add a description" }).click();
  const field = app.getByLabel("What this space is for");
  await expect(field).toBeFocused();
  await field.fill("Payments: the team, its projects and runbooks");
  await field.press("Enter");
  await expect(app.getByRole("status").filter({ hasText: /^Saved.$/ })).toBeVisible();
  await expect(step("describe")).toHaveAttribute("data-done", "true");
  expect(world.cf.store.spaces().find((s) => s.slug === "novapay")!.description).toBe("Payments: the team, its projects and runbooks");

  // An agent drafts a memory from the runbook; once a person confirms it, the review step is ticked.
  const doc = world.cf.knowledge.documents([sp.id])[0];
  const r = await world.cf.callTool(agent("rob", ["novapay"]), "remember", { space: "novapay", entities: [{ handle: "d", type: "system", label: "Deploy pipeline" }],
    memories: [{ kind: "fact", text: "Rollbacks redeploy the previous image tag.", about: ["d"],
    source: { kind: "document", id: doc.id, chunk: "c2" } }] });
  const id = (r.structuredContent as { created: { id: string }[] }).created?.find((c) => c.id.startsWith("mem_"))?.id;
  expect(id, JSON.stringify(r.structuredContent)).toBeTruthy();
  await app.reload();
  await expect(step("drafting")).toHaveAttribute("data-done", "true");
  await expect(app.locator("#review").getByText("Rollbacks redeploy the previous image tag.")).toBeVisible();
  const { csrf } = await (await app.request.get(`${world.base}/api/v1/me`)).json() as { csrf: string };
  const { proposed } = await (await app.request.get(`${world.base}/api/v1/review`)).json() as { proposed: { id: string; seen: string }[] };
  const seen = proposed.find((p) => p.id === id)!.seen;
  const rr = await app.request.post(`${world.base}/api/v1/review/${id}`, { headers: { "x-csrf-token": csrf }, data: { action: "confirm", seen } });
  expect(rr.ok(), await rr.text()).toBe(true);
  await app.reload();
  await expect(step("review")).toHaveAttribute("data-done", "true");

  // Hidden for this person once dismissed.
  await app.getByRole("button", { name: "Hide the checklist" }).click();
  await expect(app.getByRole("heading", { name: "Get novapay ready" })).toHaveCount(0);
  await app.reload();
  await expect(app.getByRole("heading", { name: "Where things stand" })).toBeVisible();
  await expect(app.getByRole("heading", { name: "Get novapay ready" })).toHaveCount(0);
});

test("shows where projects stand with stale ones flagged, and links to the map and timeline of the space", async ({ app, world }) => {
  await world.cf.callTool(agent("sarah", ["novapay"]), "remember", { entities: [{ handle: "c", type: "project", label: "Checkout" }],
    memories: [{ kind: "status", text: "Checkout is in beta with five merchants.", about: ["c"] }] });
  const m = world.cf.store.memories(world.cf.store.spaces().map((s) => s.id)).find((x) => x.text.startsWith("Checkout"))!;
  const old = new Date(Date.now() - 60 * 86_400_000).toISOString();
  world.cf.store.put("memory", { ...m, created_at: old, updated_at: old });
  await app.goto(app.url().replace(/\/app\/.*$/, "/app/spaces/novapay"));
  const standing = app.locator("#standing");
  await expect(standing.getByText("Checkout: Checkout is in beta with five merchants.")).toBeVisible();
  await expect(standing.getByText("Over 30 days old")).toBeVisible();
  await app.locator("#gaps summary", { hasText: "Statuses older than 30 days" }).click();
  await expect(app.locator("#gaps").getByRole("link", { name: "Checkout" })).toBeVisible();

  await app.getByRole("link", { name: "Open the map of this space" }).click();
  await expect(app).toHaveURL(/\/app\/map\?space=novapay/);
  await expect(app.getByRole("link", { name: "Show everything" })).toBeVisible();
  await app.getByRole("button", { name: "List" }).click();
  await expect(app.getByRole("button", { name: /Checkout/ })).toBeVisible();
  await expect(app.getByRole("button", { name: /Kitchen renovation/ })).toHaveCount(0);

  await app.goto(app.url().replace(/\/app\/.*$/, "/app/spaces/novapay"));
  await app.getByRole("link", { name: "Full timeline" }).click();
  await expect(app).toHaveURL(/\/app\/timeline\?space=novapay/);
  await expect(app.getByLabel("Space")).toHaveValue("novapay");
});

test("Home shows what tools read about one space, and leads to it", async ({ app }) => {
  await app.getByLabel("About:").selectOption("novapay");
  await app.getByRole("link", { name: "Open this space" }).click();
  await expect(app.getByRole("heading", { level: 1 })).toHaveText("novapay");
});

test("a space you can't see shows a not-found page with a way back", async ({ app }) => {
  await app.goto(app.url().replace(/\/app\/.*$/, "/app/spaces/nowhere"));
  await expect(app.getByRole("heading", { level: 1 })).toHaveText("Space not found");
  await app.getByRole("link", { name: "Go to Spaces" }).click();
  await expect(app.getByRole("heading", { level: 1 })).toHaveText("Spaces");
});

test("a reader sees the space but not its sources, and no checklist actions that need an owner", async ({ page, world }) => {
  world.cf.store.setMember(world.cf.store.spaces().find((s) => s.slug === "novapay")!.id, "rob", "reader");
  const { signIn } = await import("./fixtures");
  await signIn(page, world.base, "rob");
  await page.goto(`${world.base}/app/spaces/novapay`);
  await expect(page.getByText("You're a reader")).toBeVisible();
  await expect(page.getByText("Editors and owners see this space's sources")).toBeVisible();
  await expect(page.getByRole("button", { name: "Add a description" })).toHaveCount(0);
});

test("a plan without the knowledge library gets a hint, not an error", async ({ app, world }) => {
  const { CFError } = await import("../dist/types.js");
  world.cf.hooks.beforeKnowledge = (op) => { if (op.action === "read") throw new CFError("unsupported", "The knowledge library is part of the Team plan."); };
  await app.goto(app.url().replace(/\/app\/.*$/, "/app/spaces/novapay"));
  await expect(app.locator("#knowledge").getByText("The knowledge library is part of the Team plan.")).toBeVisible();
  await expect(app.locator("[data-step=knowledge]").getByText("The knowledge library is part of the Team plan.")).toBeVisible();
  await expect(app.locator("[data-step=drafting]").getByText("Needs the knowledge library")).toBeVisible();
  await expect(app.getByRole("alert")).toHaveCount(0);
});
