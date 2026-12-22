// "Set up your company": the wizard from the Spaces page (company, spaces, invites) landing on the company's
// overview; health lines on the Spaces list; and moving personal items into a shared space.
import { expect, test } from "./fixtures";

const agent = (user: string, granted: string[]) => ({ user, granted, default_write_space: granted[0], elicitation: false, trusted_for_rules: false, client: "https://claude.ai/x" });
const SHOTS = "/tmp/claude-0/s/131282634985/scratchpad/shots";

test("sets up a company with sub-spaces and invites, then lands on its checklist", async ({ app, world }, info) => {
  await app.goto(`${world.base}/app/spaces`);
  await app.getByRole("link", { name: "Set up your company" }).click();
  await expect(app.getByRole("heading", { level: 1 })).toHaveText("Set up your company");

  // Step 1: the name is required; the space name follows it.
  await app.getByRole("button", { name: "Next: choose spaces" }).click();
  await expect(app.getByText("Enter your company's name.")).toBeVisible();
  await app.getByLabel("Company name").fill("Queri Labs");
  await expect(app.getByLabel("Space name")).toHaveValue("queri-labs");
  await app.getByLabel("Space name").fill("queri");
  await app.getByLabel("Company name").press("Enter");

  // Step 2: suggestions, leadership off and restricted; untick go-to-market, add one, tick leadership.
  await expect(app.getByRole("heading", { name: /Choose its spaces/ })).toBeFocused();
  await expect(app.getByRole("checkbox", { name: "queri/engineering" })).toBeChecked();
  await expect(app.getByRole("checkbox", { name: "queri/leadership" })).not.toBeChecked();
  await app.getByRole("checkbox", { name: "queri/go-to-market" }).uncheck();
  await app.getByRole("checkbox", { name: "queri/leadership" }).check();
  await app.getByRole("button", { name: "Add another space" }).click();
  await app.getByLabel("Name of the new space").fill("Support!");
  await app.getByRole("button", { name: "Next: invite your team" }).click();
  await expect(app.getByText("Use lowercase letters, digits and dashes.")).toBeVisible();
  await app.getByLabel("Name of the new space").fill("support");
  if (info.project.name === "desktop") await app.screenshot({ path: `${SHOTS}/wizard-spaces.png`, fullPage: true }).catch(() => undefined);
  await app.getByRole("button", { name: "Next: invite your team" }).click();

  // Step 3: invites per space, checked on blur.
  await expect(app.getByRole("heading", { name: /Invite your team/ })).toBeFocused();
  const eng = app.locator("[data-invite='queri/engineering']");
  await eng.getByLabel("Emails").fill("ana@example.com, not-an-email");
  await eng.getByLabel("Emails").blur();
  await expect(eng.getByText(/Check not-an-email/)).toBeVisible();
  await eng.getByLabel("Emails").fill("ana@example.com\nrob@example.com");
  await app.locator("[data-invite='queri/leadership']").getByLabel("Emails").fill("cfo@example.com");
  await app.locator("[data-invite='queri/leadership']").getByLabel("As").selectOption("owner");
  if (info.project.name === "desktop") await app.screenshot({ path: `${SHOTS}/wizard-invites.png`, fullPage: true }).catch(() => undefined);
  await app.getByRole("button", { name: "Create 4 spaces" }).click();

  await expect(app).toHaveURL(/\/app\/spaces\/queri$/);
  await expect(app.getByText(/queri is ready with 3 spaces inside it/)).toBeVisible();
  await expect(app.getByRole("heading", { name: "Get queri ready" })).toBeVisible();
  const spaces = world.cf.store.spaces().filter((s) => s.kind === "shared");
  const leadership = spaces.find((s) => s.slug === "leadership")!;
  expect(spaces.map((s) => s.slug).sort()).toEqual(["engineering", "leadership", "novapay", "queri", "support"]);
  expect(leadership.inherit_members).toBe(false);
  expect(spaces.find((s) => s.slug === "queri")!.description).toBe("Queri Labs: the company, its people, policies and how we work");
  const invites = world.cf.store.db.prepare("SELECT email, role FROM space_invites ORDER BY email").all();
  expect(invites).toEqual([{ email: "ana@example.com", role: "editor" }, { email: "cfo@example.com", role: "owner" }, { email: "rob@example.com", role: "editor" }]);
});

test("a taken name sends the person back to the first step with the reason", async ({ app, world }) => {
  await app.goto(`${world.base}/app/setup/company`);
  await app.getByLabel("Company name").fill("NovaPay");
  await app.getByRole("button", { name: "Next: choose spaces" }).click();
  await app.getByRole("button", { name: "Next: invite your team" }).click();
  await app.getByRole("button", { name: /^Create \d spaces$/ }).click();
  await expect(app.getByRole("alert")).toHaveText(/novapay is taken/);
  await expect(app.getByLabel("Space name")).toBeVisible();
  await app.getByLabel("Space name").fill("novapay-2");
  await app.getByRole("button", { name: "Next: choose spaces" }).click();
  await app.getByRole("button", { name: "Next: invite your team" }).click();
  await app.getByRole("button", { name: "Create 3 spaces" }).click();
  await expect(app).toHaveURL(/\/app\/spaces\/novapay-2$/);
});

test("someone with no shared spaces is offered the set-up", async ({ page, world }) => {
  const { signIn } = await import("./fixtures");
  const { addUser, setPassword } = await import("../dist/hosted/accounts.js");
  addUser(world.cf, "eve", "Eve Stone"); setPassword(world.cf, "eve", "correct horse battery staple");
  await signIn(page, world.base, "eve");
  await page.goto(`${world.base}/app/spaces`);
  await expect(page.getByRole("heading", { name: "Bring your company in" })).toBeVisible();
  await page.getByRole("link", { name: "Set up your company" }).click();
  await expect(page.getByLabel("Company name")).toBeFocused();
});

test("each space has a health line that links into its overview", async ({ app, world }) => {
  await app.goto(`${world.base}/app/spaces`);
  const line = app.locator("[data-health=novapay]");
  await expect(line).toBeVisible();
  await expect(line.getByRole("link", { name: "1 document" })).toBeVisible();
  await line.getByRole("link", { name: /gap/ }).click();
  await expect(app).toHaveURL(/\/app\/spaces\/novapay#gaps$/);
  await expect(app.getByRole("heading", { name: "Gaps" })).toBeInViewport();
});

test("offers personal items that look like the company's, never family's, and moves the ticked ones in one go", async ({ app, world }) => {
  await world.cf.callTool(agent("sarah", ["~"]), "remember", { entities: [{ handle: "n", type: "organization", label: "NovaPay" }], links: [{ from: "n", type: "related_to", to: "apollo" }],
    memories: [{ kind: "fact", text: "Ana once applied for a job at NovaPay.", about: [world.ids.ana] }] });
  // Apollo (linked to NovaPay) and what's saved about it are suggested; nothing is ticked, and her sister isn't in it.
  await app.goto(`${world.base}/app/spaces/novapay`);
  const box = app.locator("[data-move-suggestions]");
  await expect(box.getByRole("heading", { name: "Move what you already have" })).toBeVisible();
  await box.getByRole("button", { name: /^Show/ }).click();
  await expect(box.getByRole("checkbox", { checked: true })).toHaveCount(0);
  await expect(box.getByText(/Ana/)).toHaveCount(0);
  await box.getByRole("checkbox", { name: /^Apollo Project/ }).check();
  await box.getByLabel(/^Apollo launches in March/).check();
  await box.getByRole("button", { name: "Move 2…" }).click();
  const sheet = app.getByRole("dialog", { name: "Move 1 memory and Apollo" });
  await expect(sheet.getByText("Rob Diaz will see them.")).toBeVisible();
  // What else is about Apollo is offered, not taken along.
  await expect(sheet.getByRole("checkbox", { name: /memories about Apollo too/ })).not.toBeChecked();
  await sheet.getByRole("button", { name: "Move 1 memory and Apollo to novapay" }).click();
  await expect(app.getByRole("status").filter({ hasText: "1 memory and Apollo are now in novapay." })).toBeVisible();
  const spaceOf = (id: string) => world.cf.store.spaces().find((s) => s.id === world.cf.store.get(id)!.space)!.slug;
  expect([world.ids.apollo, world.ids.status].map(spaceOf)).toEqual(["novapay", "novapay"]);
  expect(spaceOf(world.ids.handoff)).not.toBe("novapay");
  await app.getByRole("status").getByRole("button", { name: "Undo" }).click();
  await expect(app.getByRole("status")).toContainText("Taken back.");
  expect(spaceOf(world.ids.apollo)).not.toBe("novapay");
  await box.getByRole("button", { name: "Hide these suggestions" }).click();
  await expect(box).toHaveCount(0);
});
