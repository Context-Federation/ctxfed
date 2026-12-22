// Sharing with other people: one screen for a new space, everything in it made or nothing, then the first steps on the
// space's own page, each with its result left behind.
import { addUser, createSharedSpace, setPassword } from "../dist/hosted/accounts.js";
import { expect, PASSWORD, signIn, startWorld, test, type World } from "./fixtures";

const agent = (user: string, granted: string[]) => ({ user, granted, default_write_space: granted[0], elicitation: false, trusted_for_rules: false, client: "https://claude.ai/x" });
const shared = (world: World) => world.cf.store.spaces().filter((s) => s.kind === "shared").map((s) => s.slug).sort();
const invites = (world: World) => world.cf.store.db.prepare("SELECT email, role FROM space_invites ORDER BY email").all();

test("a name, two addresses and one button: the space is there, and says what to send to whom", async ({ app, world, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await app.goto(`${world.base}/app/spaces`);
  await app.getByRole("link", { name: "New space" }).click();
  await expect(app.getByRole("heading", { level: 1 })).toHaveText("Share context with other people");
  const name = app.getByLabel("Name", { exact: true });
  await expect(name).toBeFocused();
  await app.getByRole("button", { name: "Create the space" }).click();
  await expect(app.getByText("Give it a name first.")).toBeVisible();
  await name.fill("Apollo Labs");
  await expect(app.getByText("Short name: apollo-labs")).toBeVisible();
  await app.getByLabel(/Who should be in it/).fill("tom@example.com\nada@example.com");
  await app.getByRole("button", { name: "Create Apollo Labs and invite 2 people" }).click();

  await expect(app).toHaveURL(/\/app\/spaces\/apollo-labs$/);
  await expect(app.getByRole("heading", { level: 1 })).toHaveText("Apollo Labs");
  await expect(app.getByText("Apollo Labs is ready.")).toBeInViewport();
  await expect(app.getByText("Send this to tom@example.com and ada@example.com")).toBeInViewport();
  await expect(app.getByText("2 invited, none joined yet. We don't send emails.")).toBeVisible();
  await app.getByRole("button", { name: "Copy invitation" }).click();
  expect(await app.evaluate(() => navigator.clipboard.readText())).toBe(`I've shared Apollo Labs with you on Context Federation. Sign in at ${world.base} with the email address I invited and press Join.`);
  await expect(app.getByText("Copied. Now paste it in a message to them.", { exact: true }).first()).toBeVisible();
  await expect(app.getByText("Send this to tom@example.com and ada@example.com")).toBeVisible();      // still says to whom
  expect(shared(world)).toEqual(["apollo-labs", "novapay"]);
  expect(invites(world)).toEqual([{ email: "ada@example.com", role: "editor" }, { email: "tom@example.com", role: "editor" }]);
  // It stays until somebody joins, also on another day.
  await app.goto(`${world.base}/app/spaces/apollo-labs`);
  await expect(app.getByText("2 invited, none joined yet", { exact: true })).toBeVisible();
  await expect(app.getByText("tom@example.com and ada@example.com")).toBeVisible();
});

test("Back after creating goes to where they came from, and an unfinished form is still there", async ({ app, world }) => {
  await app.goto(`${world.base}/app/spaces`);
  await app.getByRole("link", { name: "New space" }).click();
  await app.getByLabel("Name", { exact: true }).fill("Choir");
  await app.getByLabel(/Who should be in it/).fill("tom@example.com");
  await app.reload();
  await expect(app.getByLabel("Name", { exact: true })).toHaveValue("Choir");
  await app.getByRole("button", { name: "Create Choir and invite 1 person" }).click();
  await expect(app.getByText("Choir is ready.")).toBeVisible();
  await app.goBack();
  await expect(app).toHaveURL(/\/app\/spaces$/);
  await app.getByRole("link", { name: "New space" }).click();
  await expect(app.getByLabel("Name", { exact: true })).toHaveValue("");
});

test("addresses pasted from a mail app are read, and only the ones that work are counted", async ({ app, world }) => {
  await app.goto(`${world.base}/app/share`);
  await app.getByLabel("Name", { exact: true }).fill("Choir");
  const who = app.getByLabel(/Who should be in it/);
  await who.fill('"Vega, Ana" <ana@example.com>, Tom <tom@example.com>\nrob@example,com');
  await app.getByRole("button", { name: "Create Choir and invite 2 people" }).click();
  await expect(app.getByText('Check "rob@example,com": an email address looks like name@example.com.')).toBeVisible();
  expect(shared(world)).toEqual(["novapay"]);
  await who.fill('"Vega, Ana" <ana@example.com>, Tom <tom@example.com>');
  await app.getByRole("button", { name: "Create Choir and invite 2 people" }).click();
  await expect(app).toHaveURL(/\/app\/spaces\/choir$/);
  expect(invites(world)).toEqual([{ email: "ana@example.com", role: "editor" }, { email: "tom@example.com", role: "editor" }]);
});

test("a taken name keeps what was typed and offers a free one; nothing is made in between", async ({ app, world }) => {
  await app.goto(`${world.base}/app/setup/company`);                                   // the old address of the company set-up
  await expect(app).toHaveURL(/\/app\/share$/);
  await app.getByLabel("Name", { exact: true }).fill("NovaPay");
  await app.getByLabel(/Who should be in it/).fill("tom@example.com");
  await app.getByRole("button", { name: "Create NovaPay and invite 1 person" }).click();
  const short = app.getByRole("textbox", { name: "Short name" });
  await expect(short).toBeFocused(); await expect(short).toHaveValue("novapay-2");
  await expect(app.getByText("The short name novapay is taken.", { exact: false })).toBeVisible();
  expect(shared(world)).toEqual(["novapay"]); expect(invites(world)).toEqual([]);
  await app.getByRole("button", { name: "Create NovaPay and invite 1 person" }).click();
  await expect(app).toHaveURL(/\/app\/spaces\/novapay-2$/);
  await expect(app.getByRole("heading", { level: 1 })).toHaveText("NovaPay (novapay-2)");             // two with the same name can be told apart
  expect(invites(world)).toEqual([{ email: "tom@example.com", role: "editor" }]);
  // The free one went with the first name: another name makes its own.
  await app.goto(`${world.base}/app/share`);
  await app.getByLabel("Name", { exact: true }).fill("Nova Pay!"); await app.getByLabel("Name", { exact: true }).fill("NovaPay");
  await app.getByRole("button", { name: "Create NovaPay" }).click();
  await expect(short).toHaveValue("novapay-3");
  await app.getByLabel("Name", { exact: true }).fill("Choir");
  await expect(app.getByText("Short name: choir")).toBeVisible();
  await app.getByRole("button", { name: "Create Choir" }).click();
  await expect(app).toHaveURL(/\/app\/spaces\/choir$/);
});

test("a wrong address stops all of it and is named; areas are off until ticked", async ({ app, world }) => {
  await app.goto(`${world.base}/app/share`);
  await app.getByLabel("Name", { exact: true }).fill("Queri");
  const who = app.getByLabel(/Who should be in it/);
  await who.fill("ana@example.com\nnot-an-email");
  await app.getByRole("button", { name: /^Create Queri/ }).click();
  await expect(app.getByText('Check "not-an-email": an email address looks like name@example.com.')).toBeVisible();
  await expect(who).toBeFocused();
  expect(shared(world)).toEqual(["novapay"]);
  await who.fill("ana@example.com");
  await app.getByText("Set up separate areas inside it").click();
  await expect(app.getByRole("checkbox", { checked: true })).toHaveCount(0);
  await app.getByRole("checkbox", { name: /^Engineering/ }).check(); await app.getByRole("checkbox", { name: /^Leadership/ }).check();
  await app.getByRole("button", { name: "Create Queri and invite 1 person" }).click();
  await expect(app).toHaveURL(/\/app\/spaces\/queri$/);
  expect(shared(world)).toEqual(["engineering", "leadership", "novapay", "queri"]);
  expect(world.cf.store.spaces().find((s) => s.slug === "leadership")!.inherit_members).toBe(false);
  await app.getByText("Spaces inside (2)").click();
  await expect(app.getByRole("link", { name: /^Leadership/ })).toBeVisible();
});

test("a server that can't finish it leaves nothing behind and keeps the form", async ({ app, world }) => {
  world.cf.store.db.exec("CREATE TRIGGER no_tom BEFORE INSERT ON space_invites WHEN NEW.email = 'tom@example.com' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  await app.goto(`${world.base}/app/share`);
  await app.getByLabel("Name", { exact: true }).fill("Choir");
  await app.getByLabel(/Who should be in it/).fill("ada@example.com\ntom@example.com");
  await app.getByRole("button", { name: "Create Choir and invite 2 people" }).click();
  await expect(app.getByRole("alert")).toBeVisible();
  await expect(app.getByLabel("Name", { exact: true })).toHaveValue("Choir");
  expect(shared(world)).toEqual(["novapay"]); expect(invites(world)).toEqual([]);
});

test("a plan without room for another space says so before anything is typed", async ({ browser }) => {
  const world = await startWorld({ beforeCreateSpace: () => "Your plan includes 1 shared space and you own 1.", appFeatures: ["plan"] });
  try {
    const page = await (await browser.newContext()).newPage();
    await signIn(page, world.base);
    await page.goto(`${world.base}/app/share`);
    await expect(page.getByText("Your plan includes 1 shared space and you own 1.")).toBeVisible();
    await expect(page.getByRole("textbox")).toHaveCount(0);
    await expect(page.getByRole("link", { name: "See plans" })).toBeVisible();
    await page.getByRole("link", { name: "novapay" }).click();                       // what they can still do: invite to the one they have
    await expect(page.getByLabel("Invite someone by email")).toBeFocused();
    await page.context().close();
  } finally { world.server.close(); }
});

test("a space inside another one can be for a few people only", async ({ app, world }) => {
  await app.goto(`${world.base}/app/spaces/novapay`);
  await app.getByRole("button", { name: "More", exact: true }).click();
  await app.getByRole("link", { name: "New space inside" }).click();
  await expect(app.getByRole("heading", { level: 1 })).toHaveText("New space inside novapay");
  await app.getByLabel("Name", { exact: true }).fill("Board");
  await app.getByLabel("Only the people you add").check();
  await app.getByRole("button", { name: "Create Board" }).click();
  await expect(app).toHaveURL(/\/app\/spaces\/novapay\/board$/);
  await expect(app.getByRole("button", { name: /^People: / })).toContainText("Not everyone in novapay sees it");
  await expect(app.getByRole("button", { name: /^People: / })).not.toContainText("Rob Diaz");
});

test("the first steps: things that look like the space's are offered, never family's, and moving them leaves its result", async ({ app, world }) => {
  await world.cf.callTool(agent("sarah", ["~"]), "remember", { entities: [{ handle: "n", type: "organization", label: "NovaPay" }], links: [{ from: "n", type: "related_to", to: "apollo" }],
    memories: [{ kind: "fact", text: "Ana once applied for a job at NovaPay.", about: [world.ids.ana] }] });
  await app.goto(`${world.base}/app/spaces/novapay`);
  await app.getByRole("button", { name: /^Choose from \d/ }).click();
  const pick = app.getByRole("dialog", { name: "Move things to novapay" });
  await expect(pick.getByRole("checkbox", { checked: true })).toHaveCount(0);
  await expect(pick.getByText(/Ana/)).toHaveCount(0);
  await pick.getByRole("checkbox", { name: /^Apollo Project/ }).check();
  await pick.getByRole("checkbox", { name: /^Apollo launches in March/ }).check();
  await pick.getByRole("button", { name: "Move 2…" }).click();
  const sheet = app.getByRole("dialog", { name: "Move 1 memory and Apollo" });
  await expect(sheet.getByText("Rob Diaz will see them.")).toBeVisible();
  await expect(sheet.getByRole("checkbox", { name: /memories about Apollo too/ })).not.toBeChecked();
  await sheet.getByRole("button", { name: "Move 1 memory and Apollo to novapay" }).click();
  await expect(app.getByRole("status").filter({ hasText: "1 memory and Apollo are now in novapay." })).toBeVisible();
  await expect(app.locator("[data-step=move]")).toHaveAttribute("data-done", "true");
  await expect(app.getByRole("region", { name: "What it knows" }).getByRole("link", { name: /^Apollo/ })).toBeVisible();
  const spaceOf = (x: string) => world.cf.store.spaces().find((s) => s.id === world.cf.store.get(x)!.space)!.slug;
  expect([world.ids.apollo, world.ids.status].map(spaceOf)).toEqual(["novapay", "novapay"]);
  expect(spaceOf(world.ids.handoff)).not.toBe("novapay");
  await app.getByRole("status").getByRole("button", { name: "Undo" }).click();
  await expect(app.getByRole("status").filter({ hasText: "Taken back." })).toBeVisible();
  expect(spaceOf(world.ids.apollo)).not.toBe("novapay");
  await expect(app.locator("[data-step=move]")).toHaveAttribute("data-done", "false");
});

test("someone with no shared space is told what one is for, and gets there in one tap", async ({ page, world }) => {
  addUser(world.cf, "eve", "Eve Stone"); setPassword(world.cf, "eve", PASSWORD);
  await signIn(page, world.base, "eve");
  await page.goto(`${world.base}/app/spaces`);
  await expect(page.getByText("Share part of your context with a family, a team or a company.", { exact: false })).toBeVisible();
  await page.getByRole("link", { name: "New space" }).click();
  await expect(page.getByLabel("Name", { exact: true })).toBeFocused();
});

test("an owner of only an inner space isn't offered the outer one", async ({ page, world }) => {
  createSharedSpace(world.cf, { path: "novapay/engineering", owner: "rob" });
  await signIn(page, world.base, "rob");
  await page.goto(`${world.base}/app/share?in=novapay`);
  await expect(page.getByText("Only owners of novapay can add spaces inside it.")).toBeVisible();
  await expect(page.getByRole("textbox")).toHaveCount(0);
});
