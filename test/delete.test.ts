import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { CF } from "../src/cf.js";
import { addMember, addUser, createSharedSpace, deleteUser, setPassword, spacesForUser } from "../src/hosted/accounts.js";
import { createHostedApp } from "../src/hosted/server.js";

const conn = (user: string, granted = ["~"]) => ({ user, granted, default_write_space: "~", elicitation: false, trusted_for_rules: true, client: "t" });
const count = (cf: CF, sql: string, ...a: string[]) => (cf.store.db.prepare(sql).get(...a) as { n: number }).n;

describe("deleting an account", () => {
  it("removes personal context and solo spaces, keeps what others share, refuses while others depend on you", async () => {
    const cf = new CF();
    addUser(cf, "sarah", "Sarah"); addUser(cf, "bob", "Bob");
    createSharedSpace(cf, { path: "novapay", owner: "sarah" });
    addMember(cf, "novapay", "bob", "editor");
    createSharedSpace(cf, { path: "diary", owner: "sarah" });                  // only Sarah
    await cf.callTool(conn("sarah", ["~", "novapay", "diary"]), "remember", { spaces: [{ name: "travel", parent: "~" }],
      memories: [{ kind: "fact", text: "Personal note." }, { kind: "decision", text: "Ship on Tuesdays.", space: "novapay" }, { kind: "fact", text: "Dear diary.", space: "diary" }] });

    expect(() => deleteUser(cf, "sarah")).toThrow(/only owner of novapay/);
    addMember(cf, "novapay", "bob", "owner");
    // Rows that name her outside her context: a sign-in in progress, an invite she sent, activity, a dismissed pair.
    const db = cf.store.db;
    db.prepare("INSERT INTO oauth_txns (id, json, expires) VALUES ('t1', ?, 9999999999)").run(JSON.stringify({ user: "sarah" }));
    db.prepare("INSERT INTO space_invites (email, space, role, invited_by, created_at) VALUES ('x@example.com', ?, 'reader', 'sarah', 'now')").run(cf.store.spaces().find((x) => x.name === "novapay")!.id);
    db.prepare("INSERT OR IGNORE INTO activity_daily (day, user, tool_calls) VALUES ('2026-01-01', 'sarah', 3)").run();
    db.prepare("INSERT INTO merge_dismissed (user, a, b) VALUES ('sarah', 'ent_a', 'ent_b')").run();
    const r = deleteUser(cf, "sarah");
    expect(r.deletedSpaces.sort()).toEqual(["diary", "~", "~/travel"]);
    expect(cf.store.user("sarah")).toBeUndefined();
    expect(count(cf, "SELECT COUNT(*) AS n FROM members WHERE user = ?", "sarah")).toBe(0);
    for (const t of ["oauth_txns", "space_invites", "activity_daily", "merge_dismissed"])
      expect(count(cf, `SELECT COUNT(*) AS n FROM ${t} WHERE ${t === "oauth_txns" ? "json LIKE '%sarah%'" : t === "space_invites" ? "invited_by = 'sarah'" : "user = 'sarah'"}`)).toBe(0);
    const texts = (cf.store.db.prepare("SELECT json FROM records").all() as { json: string }[]).map((x) => JSON.parse(x.json).text).filter(Boolean);
    expect(texts).toEqual(["Ship on Tuesdays."]);                                // the shared decision stays with novapay
    expect(spacesForUser(cf, "bob").map((s) => s.path)).toContain("novapay");
  });

  it("refuses when someone else is inside a space only you own", () => {
    const cf = new CF();
    addUser(cf, "sarah", "Sarah"); addUser(cf, "maya", "Maya");
    createSharedSpace(cf, { path: "acme", owner: "sarah" });
    createSharedSpace(cf, { path: "acme/leadership", owner: "sarah", restricted: true });
    addMember(cf, "acme/leadership", "maya", "reader");
    expect(() => deleteUser(cf, "sarah")).toThrow(/maya|acme/);
    expect(cf.store.user("sarah")).toBeDefined();
  });

  it("works from the Data page with typed confirmation, disconnects tools and calls onDeleteUser", async () => {
    const cf = new CF();
    addUser(cf, "sarah", "Sarah");
    setPassword(cf, "sarah", "correct horse battery staple");
    const deleted: string[] = [];
    const server = createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    server.on("request", createHostedApp(cf, { baseUrl: new URL(base), onDeleteUser: (u) => { deleted.push(u); } }).app);
    cf.store.db.prepare("INSERT INTO oauth_connections (id, json, created_at) VALUES (?, ?, ?)").run("con_1", JSON.stringify({ id: "con_1", user: "sarah" }), "2026-11-20");
    cf.store.db.prepare("INSERT INTO oauth_tokens (hash, kind, connection, client_id, resource, expires) VALUES ('h', 'access', 'con_1', 'c', 'r', 9999999999)").run();

    const cookie = (await fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ user: "sarah", password: "correct horse battery staple", return: "/data" }).toString() })).headers.get("set-cookie")!.split(";")[0];
    const csrf = ((await (await fetch(`${base}/api/v1/me`, { headers: { cookie } })).json()) as { csrf: string }).csrf;
    const del = (confirm: string) => fetch(`${base}/api/v1/account/delete`, { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": csrf, cookie },
      body: JSON.stringify({ confirm }) });

    // What goes, and isn't in the download.
    const uploads = cf.knowledge.uploadSource(cf.store.user("sarah")!.root_space, "sarah");
    await cf.knowledge.sync(uploads.id, [{ item_id: "a.md", title: "A", mime: "text/markdown", text: "# A\n\nOne.\n" }], { by: "sarah" });
    await cf.callTool(conn("sarah"), "remember", { memories: [{ kind: "fact", text: "Likes tea." }] });
    expect(((await (await fetch(`${base}/api/v1/account/deletion`, { headers: { cookie } })).json()) as { lost: unknown }).lost).toEqual({ memories: 1, documents: 1, skills: 0 });
    expect((await del("sara")).status).toBe(400);
    expect(cf.store.user("sarah")).toBeDefined();
    const ok = await del("sarah");
    expect(await ok.text()).toContain("Your account and personal context are gone");
    expect(cf.store.user("sarah")).toBeUndefined();
    expect(deleted).toEqual(["sarah"]);
    expect(count(cf, "SELECT COUNT(*) AS n FROM oauth_tokens")).toBe(0);
    expect(count(cf, "SELECT COUNT(*) AS n FROM web_sessions")).toBe(0);
    expect((await fetch(`${base}/api/v1/me`, { headers: { cookie } })).status).toBe(401);
    server.close();
  });
});
